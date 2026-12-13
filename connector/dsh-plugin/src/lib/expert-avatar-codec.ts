import { createHash } from 'node:crypto';
import { protocolError } from './request-cache.js';

export const EXPERT_AVATAR_MAX_BYTES = 256 * 1024;
export const EXPERT_AVATAR_MAX_DIMENSION = 4096;

const EXPERT_AVATAR_MAX_PIXELS = 16_777_216;
const PNG_HEADER_BYTES = 33;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const ASSET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const METADATA_KEYS = [
  'assetId',
  'bytes',
  'genderPresentation',
  'height',
  'mediaType',
  'revision',
  'sha256',
  'source',
  'version',
  'width',
] as const;

export type ExpertAvatarSource = 'builtin' | 'ai' | 'upload';
export type ExpertAvatarGender = 'male' | 'female' | 'unspecified';

export interface ExpertAvatarInput {
  source: ExpertAvatarSource;
  assetId: string;
  genderPresentation: ExpertAvatarGender;
  data: Uint8Array;
}

export interface StoredExpertAvatarMetadata {
  version: 1;
  source: ExpertAvatarSource;
  assetId: string;
  revision: string;
  genderPresentation: ExpertAvatarGender;
  mediaType: 'image/png';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

export interface PreparedExpertAvatar {
  metadata: StoredExpertAvatarMetadata;
  data: Buffer;
}

type CanonicalExpertAvatarMetadata = Omit<StoredExpertAvatarMetadata, 'revision'>;

/**
 * Validate PNG framing and resource boundaries, not image decodability.
 * A complete IHDR chunk is sufficient; IDAT/IEND and pixel data are not decoded.
 */
export function prepareExpertAvatar(input: ExpertAvatarInput): PreparedExpertAvatar {
  if (typeof input !== 'object' || input === null) throw invalidAvatar();
  const { source, assetId, genderPresentation, data } = input;
  if (!isSource(source) || !isAssetId(assetId) || !isGender(genderPresentation)) {
    throw invalidAvatar();
  }

  const { width, height } = readPngHeader(data);
  const image = Buffer.from(data);
  const sha256 = digest(image);
  const canonical: CanonicalExpertAvatarMetadata = {
    version: 1,
    source,
    assetId,
    genderPresentation,
    mediaType: 'image/png',
    width,
    height,
    bytes: image.byteLength,
    sha256,
  };
  const revision = revisionFor(canonical, image);

  return {
    metadata: { ...canonical, revision },
    data: image,
  };
}

export function parseStoredExpertAvatar(metadataText: string, data: Uint8Array): PreparedExpertAvatar {
  if (typeof metadataText !== 'string') throw invalidAvatar();
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadataText) as unknown;
  } catch {
    throw invalidAvatar();
  }
  if (!isExactMetadataRecord(parsed)) throw invalidAvatar();

  const {
    version, source, assetId, revision, genderPresentation, mediaType,
    width, height, bytes, sha256,
  } = parsed;
  if (
    version !== 1
    || !isSource(source)
    || !isAssetId(assetId)
    || typeof revision !== 'string'
    || !SHA256_PATTERN.test(revision)
    || !isGender(genderPresentation)
    || mediaType !== 'image/png'
    || !isPositiveInteger(width)
    || !isPositiveInteger(height)
    || !isPositiveInteger(bytes)
    || typeof sha256 !== 'string'
    || !SHA256_PATTERN.test(sha256)
  ) {
    throw invalidAvatar();
  }
  validateSize(width, height, bytes);

  const actual = readPngHeader(data);
  if (
    actual.width !== width
    || actual.height !== height
    || data.byteLength !== bytes
    || digest(data) !== sha256
  ) {
    throw invalidAvatar();
  }

  const canonical: CanonicalExpertAvatarMetadata = {
    version: 1,
    source,
    assetId,
    genderPresentation,
    mediaType: 'image/png',
    width,
    height,
    bytes,
    sha256,
  };
  if (revisionFor(canonical, data) !== revision) throw invalidAvatar();

  return {
    metadata: { ...canonical, revision },
    data: Buffer.from(data),
  };
}

export function avatarDataUrl(avatar: PreparedExpertAvatar): string {
  return `data:image/png;base64,${avatar.data.toString('base64')}`;
}

function readPngHeader(data: Uint8Array): { width: number; height: number } {
  if (!(data instanceof Uint8Array)) throw invalidAvatar();
  if (data.byteLength > EXPERT_AVATAR_MAX_BYTES) throw avatarTooLarge();
  if (data.byteLength < PNG_HEADER_BYTES) throw invalidAvatar();

  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (data[index] !== PNG_SIGNATURE[index]) throw invalidAvatar();
  }
  if (
    readUint32BE(data, 8) !== 13
    || data[12] !== 0x49
    || data[13] !== 0x48
    || data[14] !== 0x44
    || data[15] !== 0x52
  ) {
    throw invalidAvatar();
  }

  const width = readUint32BE(data, 16);
  const height = readUint32BE(data, 20);
  validateSize(width, height, data.byteLength);
  return { width, height };
}

function validateSize(width: number, height: number, bytes: number): void {
  if (!isPositiveInteger(width) || !isPositiveInteger(height) || !isPositiveInteger(bytes)) {
    throw invalidAvatar();
  }
  if (
    width > EXPERT_AVATAR_MAX_DIMENSION
    || height > EXPERT_AVATAR_MAX_DIMENSION
    || width * height > EXPERT_AVATAR_MAX_PIXELS
    || bytes > EXPERT_AVATAR_MAX_BYTES
  ) {
    throw avatarTooLarge();
  }
}

function revisionFor(metadata: CanonicalExpertAvatarMetadata, data: Uint8Array): string {
  return createHash('sha256')
    .update(JSON.stringify(metadata), 'utf8')
    .update('\0', 'utf8')
    .update(data)
    .digest('hex');
}

function digest(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function isExactMetadataRecord(value: unknown): value is Record<keyof StoredExpertAvatarMetadata, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  return keys.length === METADATA_KEYS.length
    && keys.every((key, index) => key === METADATA_KEYS[index]);
}

function isSource(value: unknown): value is ExpertAvatarSource {
  return value === 'builtin' || value === 'ai' || value === 'upload';
}

function isGender(value: unknown): value is ExpertAvatarGender {
  return value === 'male' || value === 'female' || value === 'unspecified';
}

function isAssetId(value: unknown): value is string {
  return typeof value === 'string' && ASSET_ID_PATTERN.test(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function readUint32BE(data: Uint8Array, offset: number): number {
  return data[offset]! * 0x1000000
    + data[offset + 1]! * 0x10000
    + data[offset + 2]! * 0x100
    + data[offset + 3]!;
}

function invalidAvatar(): ReturnType<typeof protocolError> {
  return protocolError('invalid_request', 'Invalid expert avatar');
}

function avatarTooLarge(): ReturnType<typeof protocolError> {
  return protocolError('payload_too_large', 'Expert avatar is too large');
}
