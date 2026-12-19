import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { protocolError } from './request-cache.js';
import { defaultExpertAvatar, type DefaultExpertAvatar } from './expert-avatar-default.js';
import {
  avatarDataUrl,
  EXPERT_AVATAR_MAX_BYTES,
  parseStoredExpertAvatar,
  prepareExpertAvatar,
  type ExpertAvatarInput,
  type PreparedExpertAvatar,
  type StoredExpertAvatarMetadata,
} from './expert-avatar-codec.js';

const MAX_METADATA = 16 * 1024;
const MAX_AGENT_MD = 64 * 1024;
const MAX_AVATAR_METADATA = 16 * 1024;
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const AVATAR_DIRECTORY = 'avatar';
const AVATAR_METADATA = 'avatar.json';
const AVATAR_IMAGE = 'image.png';

export type { ExpertAvatarInput } from './expert-avatar-codec.js';
export type ExpertAvatarView =
  | { readonly status: 'default' | 'fallback'; readonly avatar: DefaultExpertAvatar }
  | { readonly status: 'ready'; readonly avatar: StoredExpertAvatarMetadata & { readonly dataUrl: string } };

export interface CreatedExpert {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly profession: string;
  readonly agentMd: string;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw protocolError('invalid_request', 'Expert metadata must be an object');
  return value as Record<string, unknown>;
}
function nonempty(value: unknown, key: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum || Buffer.byteLength(value, 'utf8') > maximum
    || !value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw protocolError('invalid_request', `Invalid ${key}`);
  }
  return value.trim();
}

function parseCreatedExpertMetadata(pluginJson: unknown): Omit<CreatedExpert, 'agentMd'> {
  if (typeof pluginJson !== 'string' || Buffer.byteLength(pluginJson, 'utf8') > MAX_METADATA) {
    throw protocolError('payload_too_large', 'Expert metadata exceeds 16 KiB');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(pluginJson); }
  catch { throw protocolError('invalid_request', 'Expert metadata is not JSON'); }
  const meta = object(parsed);
  const keys = Object.keys(meta).sort();
  if (keys.join(',') !== 'description,displayName,expertType,name,profession') {
    throw protocolError('invalid_request', 'Expert metadata has unsupported fields');
  }
  if (meta.expertType !== 'agent' || typeof meta.name !== 'string' || meta.name.length > 64 || !NAME.test(meta.name)) {
    throw protocolError('invalid_request', 'Expert must have a safe single-agent name');
  }
  return {
    name: meta.name,
    displayName: nonempty(meta.displayName, 'displayName', 128),
    description: nonempty(meta.description, 'description', 4096),
    profession: nonempty(meta.profession, 'profession', 128),
  };
}

/** Validate an untrusted AI candidate or an Owner-edited preview; never trust its extra fields. */
export function parseCreatedExpert(pluginJson: unknown, agentMd: unknown): CreatedExpert {
  const value = parseCreatedExpertMetadata(pluginJson);
  if (typeof agentMd !== 'string' || Buffer.byteLength(agentMd, 'utf8') > MAX_AGENT_MD) {
    throw protocolError('payload_too_large', 'Expert role text exceeds 64 KiB');
  }
  const role = nonempty(agentMd, 'agentMd', MAX_AGENT_MD);
  return { ...value, agentMd: role };
}

function metadata(value: CreatedExpert): string {
  return JSON.stringify({ name: value.name, expertType: 'agent', displayName: value.displayName,
    description: value.description, profession: value.profession }, null, 2);
}

function revision(value: CreatedExpert): string {
  return createHash('sha256').update(metadata(value)).update('\0').update(value.agentMd).digest('hex');
}

/** Owns a private, non-executable creation directory; never writes the legacy Expert domain. */
export class ExpertCreationFiles {
  readonly #listeners = new Set<() => void>();
  constructor(private readonly root: string) {
    if (!isAbsolute(root)) throw protocolError('invalid_request', 'Expert root must be absolute');
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #changed(): void {
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* A committed file write cannot be undone by a cache observer. */ }
    }
  }

  async create(pluginJson: unknown, agentMd: unknown, avatar?: ExpertAvatarInput | null): Promise<CreatedExpert> {
    const value = parseCreatedExpert(pluginJson, agentMd);
    const preparedAvatar = avatar ? prepareExpertAvatar(avatar) : undefined;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw protocolError('invalid_request', 'Expert root must be a real directory');
    const destination = join(this.root, value.name);
    const stage = await mkdtemp(join(this.root, '.creation-'));
    try {
      await mkdir(join(stage, '.codebuddy-plugin'), { mode: 0o700 });
      await mkdir(join(stage, 'agents'), { mode: 0o700 });
      await writeFile(join(stage, '.codebuddy-plugin', 'plugin.json'), metadata(value), { mode: 0o600, flag: 'wx' });
      await writeFile(join(stage, 'agents', 'agent.md'), value.agentMd, { mode: 0o600, flag: 'wx' });
      if (preparedAvatar) await writePreparedAvatar(join(stage, AVATAR_DIRECTORY), preparedAvatar);
      // mkdir is the atomic name reservation; never replace someone else's directory.
      try { await mkdir(destination, { mode: 0o700 }); }
      catch (error) {
        if (isExisting(error)) {
          const prior = await this.read(value.name).catch(() => undefined);
          const currentAvatarRevision = await this.#currentAvatarRevision(value.name);
          const desiredAvatarRevision = preparedAvatar?.metadata.revision ?? null;
          if (prior && metadata(prior) === metadata(value) && prior.agentMd === value.agentMd
            && currentAvatarRevision === desiredAvatarRevision) return prior;
          throw protocolError('conflict', 'Expert name already exists');
        }
        throw error;
      }
      await rename(join(stage, '.codebuddy-plugin'), join(destination, '.codebuddy-plugin'));
      await rename(join(stage, 'agents'), join(destination, 'agents'));
      if (preparedAvatar) await rename(join(stage, AVATAR_DIRECTORY), join(destination, AVATAR_DIRECTORY));
      await writeFile(join(destination, '.complete'), revision(value), { mode: 0o600, flag: 'wx' });
      this.#changed();
      return value;
    } finally { await rm(stage, { recursive: true, force: true }); }
  }

  /** Read valid entries without hiding incomplete ones: the UI can show a bounded warning. */
  async inventory(): Promise<{
    items: readonly (Omit<CreatedExpert, 'agentMd'> & { readonly revision: string })[];
    unavailable: readonly string[];
  }> {
    let names: string[];
    try {
      const stat = await lstat(this.root);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw protocolError('invalid_request', 'Expert root must be a real directory');
      names = await readdir(this.root);
    } catch (error) {
      if (isMissing(error)) return { items: [], unavailable: [] };
      throw error;
    }
    if (names.length > 200) throw protocolError('payload_too_large', 'Too many local expert entries');
    const items: (Omit<CreatedExpert, 'agentMd'> & { readonly revision: string })[] = []; const unavailable: string[] = [];
    for (const name of names.sort()) {
      if (name.startsWith('.lock-')) unavailable.push(name.slice(6));
      const backup = /^\.backup-(.+)-[a-f0-9]{64}$/.exec(name);
      if (backup?.[1] && !names.includes(backup[1])) unavailable.push(backup[1]);
      if (!NAME.test(name)) continue;
      try {
        const value = await this.read(name);
        items.push({
          name, displayName: value.displayName, description: value.description, profession: value.profession,
          revision: revision(value),
        });
      } catch { unavailable.push(name); }
    }
    return { items, unavailable: [...new Set(unavailable)] };
  }

  async list(): Promise<readonly Omit<CreatedExpert, 'agentMd'>[]> {
    let names: string[];
    try {
      const stat = await lstat(this.root);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw protocolError('invalid_request', 'Expert root must be a real directory');
      names = await readdir(this.root);
      if (names.length > 200) throw protocolError('payload_too_large', 'Too many local expert entries');
    }
    catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const result: Omit<CreatedExpert, 'agentMd'>[] = [];
    for (const name of names.sort()) {
      if (!NAME.test(name)) continue;
      const parsed = await this.read(name);
      result.push({ name, displayName: parsed.displayName, description: parsed.description, profession: parsed.profession });
    }
    return result;
  }

  /** Display-only metadata lookup: role text is deliberately never read. */
  async presentation(name: string): Promise<{ displayName: string; revision: string }> {
    if (!NAME.test(name) || name.length > 64) throw protocolError('invalid_request', 'Invalid expert name');
    const rootStat = await lstat(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw protocolError('invalid_request', 'Expert root must be a real directory');
    const directory = join(this.root, name);
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw protocolError('invalid_request', 'Expert directory is invalid');
    const markerPath = join(directory, '.complete');
    const metaDir = join(directory, '.codebuddy-plugin');
    const roleDir = join(directory, 'agents');
    const rolePath = join(roleDir, 'agent.md');
    const [marker, metaDirStat, roleDirStat, roleStat] = await Promise.all([
      lstat(markerPath), lstat(metaDir), lstat(roleDir), lstat(rolePath),
    ]);
    if (!marker.isFile() || marker.isSymbolicLink() || !metaDirStat.isDirectory() || metaDirStat.isSymbolicLink()
      || !roleDirStat.isDirectory() || roleDirStat.isSymbolicLink() || !roleStat.isFile() || roleStat.isSymbolicLink()) {
      throw protocolError('invalid_request', 'Expert presentation is incomplete');
    }
    const [meta, storedRevision] = await Promise.all([
      readSafeFile(join(metaDir, 'plugin.json'), MAX_METADATA),
      readSafeFile(markerPath, 64),
    ]);
    const parsed = parseCreatedExpertMetadata(meta);
    if (parsed.name !== name || !/^[a-f0-9]{64}$/.test(storedRevision)) {
      throw protocolError('invalid_request', 'Expert presentation identity mismatch');
    }
    return { displayName: parsed.displayName, revision: storedRevision };
  }

  /** Avatar failures are display-only; a complete expert never becomes unavailable because of them. */
  async avatar(name: string): Promise<ExpertAvatarView> {
    const presentation = await this.presentation(name);
    return this.#avatarView(name, presentation.displayName);
  }

  async #avatarView(name: string, displayName: string): Promise<ExpertAvatarView> {
    const fallback = defaultExpertAvatar(name, displayName);
    try {
      const prepared = await readAvatarDirectory(join(this.root, name, AVATAR_DIRECTORY));
      if (!prepared) return { status: 'default', avatar: fallback };
      return { status: 'ready', avatar: { ...prepared.metadata, dataUrl: avatarDataUrl(prepared) } };
    } catch {
      return { status: 'fallback', avatar: fallback };
    }
  }

  async #currentAvatarRevision(name: string): Promise<string | null> {
    try { return (await readAvatarDirectory(join(this.root, name, AVATAR_DIRECTORY)))?.metadata.revision ?? null; }
    catch { return null; }
  }

  async detail(name: string): Promise<{ pluginJson: string; agentMd: string; revision: string;
    avatar: ExpertAvatarView; defaultAvatar: DefaultExpertAvatar }> {
    const value = await this.read(name);
    // Read the avatar directly after the authoritative content read. A damaged avatar is only a view fallback.
    const avatar = await this.#avatarView(name, value.displayName);
    return { pluginJson: metadata(value), agentMd: value.agentMd, revision: revision(value),
      avatar, defaultAvatar: defaultExpertAvatar(name, value.displayName) };
  }

  /** Replace one complete preview under a stable name; retain the old directory as a recovery backup. */
  async update(name: string, expectedRevision: string, pluginJson: unknown, agentMd: unknown,
    options?: { avatar?: ExpertAvatarInput | null; expectedAvatarRevision?: string | null }):
    Promise<{ revision: string; avatarRevision: string | null }> {
    if (!NAME.test(name) || name.length > 64 || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      throw protocolError('invalid_request', 'Valid expert name and revision required');
    }
    const avatarInput = options?.avatar;
    const avatarProvided = avatarInput !== undefined;
    const expectedAvatarRevision = options?.expectedAvatarRevision;
    if (avatarProvided !== (expectedAvatarRevision !== undefined)
      || (avatarProvided && expectedAvatarRevision !== null
        && (typeof expectedAvatarRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedAvatarRevision)))) {
      throw protocolError('invalid_request', 'Avatar and its expected revision must be provided together');
    }
    const value = parseCreatedExpert(pluginJson, agentMd);
    if (value.name !== name) throw protocolError('invalid_request', 'Expert identity cannot change');
    const preparedAvatar = avatarProvided && avatarInput !== null ? prepareExpertAvatar(avatarInput) : undefined;
    const lockPath = join(this.root, `.lock-${name}`);
    const lock = await open(lockPath, 'wx', 0o600).catch((error: unknown) => {
      if (isExisting(error)) throw protocolError('conflict', 'Expert is already being edited');
      throw error;
    });
    let stage: string | undefined;
    try {
      const previous = await this.read(name);
      const previousRevision = revision(previous);
      const nextRevision = revision(value);
      const currentAvatarRevision = await this.#currentAvatarRevision(name);
      if (avatarProvided) {
        // An avatar-bearing no-op is still a CAS operation: stale previews must never be silently accepted.
        if (previousRevision !== expectedRevision) throw protocolError('conflict', 'Expert changed since preview');
        if (currentAvatarRevision !== expectedAvatarRevision) throw protocolError('conflict', 'Avatar changed since preview');
        const nextAvatarRevision = preparedAvatar?.metadata.revision ?? null;
        if (previousRevision === nextRevision && currentAvatarRevision === nextAvatarRevision) {
          return { revision: previousRevision, avatarRevision: currentAvatarRevision };
        }
      } else {
        // Preserve the legacy four-argument idempotency, including retries with their original content token.
        if (previousRevision === nextRevision) {
          return { revision: previousRevision, avatarRevision: currentAvatarRevision };
        }
        if (previousRevision !== expectedRevision) throw protocolError('conflict', 'Expert changed since preview');
      }
      const nextAvatarRevision = avatarProvided ? preparedAvatar?.metadata.revision ?? null : currentAvatarRevision;
      stage = await mkdtemp(join(this.root, '.edit-'));
      const original = join(this.root, name);
      await mkdir(join(stage, '.codebuddy-plugin'), { mode: 0o700 });
      await mkdir(join(stage, 'agents'), { mode: 0o700 });
      await writeFile(join(stage, '.codebuddy-plugin', 'plugin.json'), metadata(value), { mode: 0o600, flag: 'wx' });
      await writeFile(join(stage, 'agents', 'agent.md'), value.agentMd, { mode: 0o600, flag: 'wx' });
      if (avatarProvided) {
        if (preparedAvatar) await writePreparedAvatar(join(stage, AVATAR_DIRECTORY), preparedAvatar);
      } else {
        // Avatar revisions are independent. Preserve exact resource files across a content edit;
        // unreadable avatar data stays a display fallback and must not block the role update.
        await copyAvatarForContentEdit(join(original, AVATAR_DIRECTORY), join(stage, AVATAR_DIRECTORY));
      }
      await writeFile(join(stage, '.complete'), nextRevision, { mode: 0o600, flag: 'wx' });
      const backupBase = join(this.root, `.backup-${name}-${expectedRevision}`);
      let backup = backupBase;
      if (await lstat(backup).then(() => true, () => false)) {
        // Avatar-only edits retain the content revision. Every later write needs its own recovery
        // path, including a subsequent content-only edit that must not inherit the avatar backup.
        backup = `${backupBase}-${basename(stage)}`;
        if (await lstat(backup).then(() => true, () => false)) {
          throw protocolError('conflict', 'Recovery backup already exists');
        }
      }
      // A crash between renames leaves an explicit lock and backup for manual recovery, not a silently mixed version.
      await rename(original, backup);
      try { await rename(stage, original); stage = undefined; }
      catch (error) { await rename(backup, original).catch(() => undefined); throw error; }
      this.#changed();
      return { revision: nextRevision, avatarRevision: nextAvatarRevision };
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true });
      await lock.close();
      await unlink(lockPath).catch(() => undefined);
    }
  }

  /** Replace or remove only the visual asset; the invocation revision and role files stay untouched. */
  async updateAvatar(name: string, expectedRevision: string, expectedAvatarRevision: string | null,
    avatar: ExpertAvatarInput | null): Promise<{ revision: string | null }> {
    if (!NAME.test(name) || name.length > 64 || !/^[a-f0-9]{64}$/.test(expectedRevision)
      || (expectedAvatarRevision !== null && !/^[a-f0-9]{64}$/.test(expectedAvatarRevision))) {
      throw protocolError('invalid_request', 'Valid expert and avatar revisions required');
    }
    const prepared = avatar ? prepareExpertAvatar(avatar) : undefined;
    const lockPath = join(this.root, `.lock-${name}`);
    const lock = await open(lockPath, 'wx', 0o600).catch((error: unknown) => {
      if (isExisting(error)) throw protocolError('conflict', 'Expert is already being edited');
      throw error;
    });
    let stage: string | undefined;
    let previousDirectory: string | undefined;
    let previousMoved = false;
    let nextMoved = false;
    let committed = false;
    let preserveStage = false;
    const currentDirectory = join(this.root, name, AVATAR_DIRECTORY);
    try {
      const previous = await this.read(name);
      if (revision(previous) !== expectedRevision) throw protocolError('conflict', 'Expert changed since preview');
      const currentRevision = await this.#currentAvatarRevision(name);
      if (currentRevision !== expectedAvatarRevision) throw protocolError('conflict', 'Avatar changed since preview');
      const nextRevision = prepared?.metadata.revision ?? null;
      if (currentRevision === nextRevision) {
        if (nextRevision !== null) return { revision: currentRevision };
        try { await lstat(currentDirectory); }
        catch (error) {
          if (isMissing(error)) return { revision: null };
          throw error;
        }
        // A corrupt avatar already reads as the default, but an explicit reset still removes its residue.
      }

      stage = await mkdtemp(join(this.root, '.avatar-edit-'));
      previousDirectory = join(stage, 'previous');
      if (prepared) await writePreparedAvatar(join(stage, 'next'), prepared);
      try {
        await rename(currentDirectory, previousDirectory);
        previousMoved = true;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      if (prepared) {
        await rename(join(stage, 'next'), currentDirectory);
        nextMoved = true;
      }
      committed = true;
      this.#changed();
      return { revision: nextRevision };
    } catch (error) {
      if (stage && previousDirectory && previousMoved && !committed) {
        try {
          if (nextMoved) await rename(currentDirectory, join(stage, 'failed'));
          await rename(previousDirectory, currentDirectory);
        } catch {
          // Keep the hidden stage for manual recovery rather than deleting the only old avatar.
          preserveStage = true;
        }
      }
      throw error;
    } finally {
      // Cleanup must not skip the lock release or turn an already committed avatar into a reported failure.
      if (stage && !preserveStage) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
      await lock.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
    }
  }

  async read(name: string): Promise<CreatedExpert> {
    if (!NAME.test(name) || name.length > 64) throw protocolError('invalid_request', 'Invalid expert name');
    const rootStat = await lstat(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw protocolError('invalid_request', 'Expert root must be a real directory');
    const directory = join(this.root, name);
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw protocolError('invalid_request', 'Expert directory is invalid');
    const markerPath = join(directory, '.complete');
    const marker = await lstat(markerPath);
    if (!marker.isFile() || marker.isSymbolicLink()) throw protocolError('invalid_request', 'Expert creation is incomplete');
    const metaDir = join(directory, '.codebuddy-plugin'); const roleDir = join(directory, 'agents');
    const [metaDirStat, roleDirStat] = await Promise.all([lstat(metaDir), lstat(roleDir)]);
    if (!metaDirStat.isDirectory() || metaDirStat.isSymbolicLink()
      || !roleDirStat.isDirectory() || roleDirStat.isSymbolicLink()) {
      throw protocolError('invalid_request', 'Expert directories are invalid');
    }
    const metaPath = join(metaDir, 'plugin.json'); const rolePath = join(roleDir, 'agent.md');
    const [meta, role] = await Promise.all([readSafeFile(metaPath, MAX_METADATA), readSafeFile(rolePath, MAX_AGENT_MD)]);
    const parsed = parseCreatedExpert(meta, role);
    if (parsed.name !== name) throw protocolError('invalid_request', 'Expert identity mismatch');
    const storedRevision = await readSafeFile(markerPath, 64);
    if (storedRevision !== revision(parsed)) throw protocolError('invalid_request', 'Expert content revision mismatch');
    return parsed;
  }
}

async function writePreparedAvatar(directory: string, prepared: PreparedExpertAvatar): Promise<void> {
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, AVATAR_METADATA), JSON.stringify(prepared.metadata, null, 2), { mode: 0o600, flag: 'wx' });
  await writeFile(join(directory, AVATAR_IMAGE), prepared.data, { mode: 0o600, flag: 'wx' });
}

async function readAvatarDirectory(directory: string): Promise<PreparedExpertAvatar | undefined> {
  let stat;
  try { stat = await lstat(directory); }
  catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw protocolError('invalid_request', 'Expert avatar is invalid');
  const entries = await readdir(directory);
  if (entries.sort().join(',') !== [AVATAR_METADATA, AVATAR_IMAGE].sort().join(',')) {
    throw protocolError('invalid_request', 'Expert avatar is incomplete');
  }
  const [metadataText, data] = await Promise.all([
    readSafeFile(join(directory, AVATAR_METADATA), MAX_AVATAR_METADATA),
    readSafeBinary(join(directory, AVATAR_IMAGE), EXPERT_AVATAR_MAX_BYTES),
  ]);
  return parseStoredExpertAvatar(metadataText, data);
}

/** Best-effort exact copy for a content edit; the old directory also remains in the recovery backup. */
async function copyAvatarForContentEdit(source: string, destination: string): Promise<void> {
  try {
    const stat = await lstat(source);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    const entries = await readdir(source);
    // Do not accidentally "repair" an invalid directory by dropping unexpected entries during a role edit.
    if (entries.some((name) => name !== AVATAR_METADATA && name !== AVATAR_IMAGE)) return;
  } catch { return; }
  let created = false;
  for (const [name, maximum] of [[AVATAR_METADATA, MAX_AVATAR_METADATA], [AVATAR_IMAGE, EXPERT_AVATAR_MAX_BYTES]] as const) {
    let data: Buffer;
    try { data = await readSafeBinary(join(source, name), maximum); }
    catch { continue; }
    if (!created) {
      await mkdir(destination, { mode: 0o700 });
      created = true;
    }
    await writeFile(join(destination, name), data, { mode: 0o600, flag: 'wx' });
  }
}

async function readSafeBinary(path: string, maximum: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maximum) throw protocolError('invalid_request', 'Expert file is invalid');
    return await file.readFile();
  } finally { await file.close(); }
}

async function readSafeFile(path: string, maximum: number): Promise<string> {
  return (await readSafeBinary(path, maximum)).toString('utf8');
}

function isExisting(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
