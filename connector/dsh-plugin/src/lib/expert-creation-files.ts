import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { protocolError } from './request-cache.js';

const MAX_METADATA = 16 * 1024;
const MAX_AGENT_MD = 64 * 1024;
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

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

  async create(pluginJson: unknown, agentMd: unknown): Promise<CreatedExpert> {
    const value = parseCreatedExpert(pluginJson, agentMd);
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
      // mkdir is the atomic name reservation; never replace someone else's directory.
      try { await mkdir(destination, { mode: 0o700 }); }
      catch (error) {
        if (isExisting(error)) {
          const prior = await this.read(value.name).catch(() => undefined);
          if (prior && metadata(prior) === metadata(value) && prior.agentMd === value.agentMd) return prior;
          throw protocolError('conflict', 'Expert name already exists');
        }
        throw error;
      }
      await rename(join(stage, '.codebuddy-plugin'), join(destination, '.codebuddy-plugin'));
      await rename(join(stage, 'agents'), join(destination, 'agents'));
      await writeFile(join(destination, '.complete'), revision(value), { mode: 0o600, flag: 'wx' });
      this.#changed();
      return value;
    } finally { await rm(stage, { recursive: true, force: true }); }
  }

  /** Read valid entries without hiding incomplete ones: the UI can show a bounded warning. */
  async inventory(): Promise<{ items: readonly Omit<CreatedExpert, 'agentMd'>[]; unavailable: readonly string[] }> {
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
    const items: Omit<CreatedExpert, 'agentMd'>[] = []; const unavailable: string[] = [];
    for (const name of names.sort()) {
      if (name.startsWith('.lock-')) unavailable.push(name.slice(6));
      const backup = /^\.backup-(.+)-[a-f0-9]{64}$/.exec(name);
      if (backup?.[1] && !names.includes(backup[1])) unavailable.push(backup[1]);
      if (!NAME.test(name)) continue;
      try {
        const value = await this.read(name);
        items.push({ name, displayName: value.displayName, description: value.description, profession: value.profession });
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

  async detail(name: string): Promise<{ pluginJson: string; agentMd: string; revision: string }> {
    const value = await this.read(name);
    return { pluginJson: metadata(value), agentMd: value.agentMd, revision: revision(value) };
  }

  /** Replace one complete preview under a stable name; retain the old directory as a recovery backup. */
  async update(name: string, expectedRevision: string, pluginJson: unknown, agentMd: unknown): Promise<{ revision: string }> {
    if (!NAME.test(name) || name.length > 64 || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      throw protocolError('invalid_request', 'Valid expert name and revision required');
    }
    const value = parseCreatedExpert(pluginJson, agentMd);
    if (value.name !== name) throw protocolError('invalid_request', 'Expert identity cannot change');
    const lockPath = join(this.root, `.lock-${name}`);
    const lock = await open(lockPath, 'wx', 0o600).catch((error: unknown) => {
      if (isExisting(error)) throw protocolError('conflict', 'Expert is already being edited');
      throw error;
    });
    let stage: string | undefined;
    try {
      const previous = await this.read(name);
      if (revision(previous) === revision(value)) return { revision: revision(previous) };
      if (revision(previous) !== expectedRevision) throw protocolError('conflict', 'Expert changed since preview');
      stage = await mkdtemp(join(this.root, '.edit-'));
      await mkdir(join(stage, '.codebuddy-plugin'), { mode: 0o700 });
      await mkdir(join(stage, 'agents'), { mode: 0o700 });
      await writeFile(join(stage, '.codebuddy-plugin', 'plugin.json'), metadata(value), { mode: 0o600, flag: 'wx' });
      await writeFile(join(stage, 'agents', 'agent.md'), value.agentMd, { mode: 0o600, flag: 'wx' });
      await writeFile(join(stage, '.complete'), revision(value), { mode: 0o600, flag: 'wx' });
      const original = join(this.root, name);
      const backup = join(this.root, `.backup-${name}-${expectedRevision}`);
      if (await lstat(backup).then(() => true, () => false)) throw protocolError('conflict', 'Recovery backup already exists');
      // A crash between renames leaves an explicit lock and backup for manual recovery, not a silently mixed version.
      await rename(original, backup);
      try { await rename(stage, original); stage = undefined; }
      catch (error) { await rename(backup, original).catch(() => undefined); throw error; }
      this.#changed();
      return { revision: revision(value) };
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true });
      await lock.close();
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

async function readSafeFile(path: string, maximum: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maximum) throw protocolError('invalid_request', 'Expert file is invalid');
    return await file.readFile({ encoding: 'utf8' });
  } finally { await file.close(); }
}

function isExisting(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
