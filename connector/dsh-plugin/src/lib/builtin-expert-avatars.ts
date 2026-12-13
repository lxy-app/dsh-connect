import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  EXPERT_AVATAR_MAX_BYTES,
  avatarDataUrl,
  prepareExpertAvatar,
  type ExpertAvatarInput,
  type PreparedExpertAvatar,
  type StoredExpertAvatarMetadata,
} from './expert-avatar-codec.js';
import { protocolError } from './request-cache.js';

const PACK_ID = 'core-professional';
const MANIFEST_FILE = 'manifest.json';
const MANIFEST_MAX_BYTES = 64 * 1024;
const ASSET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const THEMES = [
  'engineering',
  'product',
  'design',
  'data',
  'architecture',
  'quality',
  'research',
  'operations',
  'security',
  'writing',
  'support',
  'leadership',
] as const;
const GENDERS = ['male', 'female'] as const;
const MANIFEST_KEYS = ['assets', 'packId', 'schemaVersion'] as const;
const ASSET_KEYS = ['assetId', 'file', 'genderPresentation', 'theme'] as const;

type BuiltinGender = typeof GENDERS[number];

interface ManifestAsset {
  readonly assetId: string;
  readonly theme: string;
  readonly genderPresentation: BuiltinGender;
  readonly file: string;
}

interface AvatarManifest {
  readonly packId: typeof PACK_ID;
  readonly assets: readonly ManifestAsset[];
}

export type BuiltinExpertAvatarCatalogItem = StoredExpertAvatarMetadata & {
  readonly theme: string;
  readonly dataUrl: string;
};

export interface BuiltinExpertAvatarCatalog {
  readonly catalogRevision: string;
  readonly items: readonly BuiltinExpertAvatarCatalogItem[];
  readonly unavailable: readonly string[];
}

/** Reads the versioned, local-only built-in avatar pack without retaining stale file data. */
export class BuiltinExpertAvatars {
  readonly #root: string;

  constructor(root: string) {
    if (typeof root !== 'string' || !isAbsolute(root)) {
      throw new TypeError('Built-in expert avatar root must be an absolute path');
    }
    this.#root = resolve(root);
  }

  async catalog(): Promise<BuiltinExpertAvatarCatalog> {
    const manifest = await this.#readManifest();
    const items: BuiltinExpertAvatarCatalogItem[] = [];
    const unavailable: string[] = [];
    const revisions = new Map<string, string>();

    for (const asset of manifest.assets) {
      try {
        const prepared = await readPreparedAvatar(this.#root, asset);
        revisions.set(asset.assetId, prepared.metadata.revision);
        items.push({
          ...prepared.metadata,
          theme: asset.theme,
          dataUrl: avatarDataUrl(prepared),
        });
      } catch {
        // A damaged resource disables only its own candidate, not the entire pack.
        unavailable.push(asset.assetId);
      }
    }

    const catalogRevision = createHash('sha256')
      .update(JSON.stringify({
        packId: manifest.packId,
        assets: manifest.assets.map((asset) => [asset.assetId, revisions.get(asset.assetId) ?? null]),
        unavailable,
      }), 'utf8')
      .digest('hex');

    return { catalogRevision, items, unavailable };
  }

  /** Resolve and validate afresh so a later save cannot reuse a stale or damaged built-in resource. */
  async input(assetId: string): Promise<ExpertAvatarInput> {
    if (typeof assetId !== 'string' || !ASSET_ID_PATTERN.test(assetId)) {
      throw protocolError('invalid_request', 'Invalid built-in expert avatar asset');
    }
    const manifest = await this.#readManifest();
    const asset = manifest.assets.find((candidate) => candidate.assetId === assetId);
    if (!asset) throw protocolError('not_found', 'Built-in expert avatar asset not found');

    const prepared = await readPreparedAvatar(this.#root, asset);
    return {
      source: 'builtin',
      assetId: prepared.metadata.assetId,
      genderPresentation: prepared.metadata.genderPresentation,
      data: prepared.data,
    };
  }

  async #readManifest(): Promise<AvatarManifest> {
    try {
      const rootStat = await lstat(this.#root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Invalid catalog root');
      const text = (await readBounded(join(this.#root, MANIFEST_FILE), MANIFEST_MAX_BYTES)).toString('utf8');
      return parseManifest(text);
    } catch {
      throw protocolError('invalid_request', 'Built-in expert avatar catalog is invalid');
    }
  }
}

async function readPreparedAvatar(root: string, asset: ManifestAsset): Promise<PreparedExpertAvatar> {
  try {
    const data = await readBounded(join(root, asset.file), EXPERT_AVATAR_MAX_BYTES);
    return prepareExpertAvatar({
      source: 'builtin',
      assetId: asset.assetId,
      genderPresentation: asset.genderPresentation,
      data,
    });
  } catch {
    // Never expose host paths, filesystem errors, or parser details to remote callers.
    throw protocolError('invalid_request', 'Built-in expert avatar asset is unavailable');
  }
}

/** Open without following a final symlink and read at most maximum + 1 bytes. */
async function readBounded(path: string, maximum: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maximum) throw new Error('Invalid file');

    const buffer = Buffer.alloc(maximum + 1);
    let bytes = 0;
    while (bytes <= maximum) {
      const { bytesRead } = await file.read(buffer, bytes, maximum + 1 - bytes, null);
      if (bytesRead === 0) break;
      bytes += bytesRead;
    }
    if (bytes > maximum) throw new Error('File is too large');
    return Buffer.from(buffer.subarray(0, bytes));
  } finally {
    await file.close();
  }
}

function parseManifest(text: string): AvatarManifest {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Invalid manifest JSON');
  }
  if (!isExactRecord(value, MANIFEST_KEYS)
    || value.schemaVersion !== 1
    || value.packId !== PACK_ID
    || !Array.isArray(value.assets)
    || value.assets.length !== THEMES.length * GENDERS.length) {
    throw new Error('Invalid manifest schema');
  }

  const ids = new Set<string>();
  const files = new Set<string>();
  const combinations = new Set<string>();
  const assets: ManifestAsset[] = [];
  for (const candidate of value.assets as unknown[]) {
    if (!isExactRecord(candidate, ASSET_KEYS)) throw new Error('Invalid asset schema');
    const { assetId, theme, genderPresentation, file } = candidate;
    if (typeof assetId !== 'string' || !ASSET_ID_PATTERN.test(assetId)
      || typeof theme !== 'string' || !THEMES.includes(theme as typeof THEMES[number])
      || typeof genderPresentation !== 'string'
      || !GENDERS.includes(genderPresentation as BuiltinGender)
      || typeof file !== 'string' || file !== `${theme}-${genderPresentation}.png`) {
      throw new Error('Invalid asset');
    }

    const combination = `${theme}\0${genderPresentation}`;
    if (ids.has(assetId) || files.has(file) || combinations.has(combination)) {
      throw new Error('Duplicate or incomplete asset set');
    }
    ids.add(assetId);
    files.add(file);
    combinations.add(combination);
    assets.push({ assetId, theme, genderPresentation: genderPresentation as BuiltinGender, file });
  }

  if (combinations.size !== THEMES.length * GENDERS.length) throw new Error('Incomplete asset set');
  return { packId: PACK_ID, assets };
}

function isExactRecord<const Keys extends readonly string[]>(
  value: unknown,
  keys: Keys,
): value is Record<Keys[number], unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}
