import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  EXPERT_AVATAR_MAX_BYTES,
  EXPERT_AVATAR_MAX_DIMENSION,
  avatarDataUrl,
  parseStoredExpertAvatar,
  prepareExpertAvatar,
  type ExpertAvatarInput,
} from '../src/lib/expert-avatar-codec.js';

// These fixtures have a real signature and a complete IHDR chunk (including CRC),
// but deliberately omit IDAT/IEND. The codec tests boundary and integrity checks
// only; neither the fixtures nor the codec claim full PNG decoding/displayability.
function png(width = 2, height = 3): Buffer {
  const data = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  data[24] = 8;
  data[25] = 6;
  data[26] = 0;
  data[27] = 0;
  data[28] = 0;
  data.writeUInt32BE(crc32(data.subarray(12, 29)), 29);
  return data;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function input(overrides: Partial<ExpertAvatarInput> = {}): ExpertAvatarInput {
  return {
    source: 'ai',
    assetId: 'expert.avatar_1-test',
    genderPresentation: 'unspecified',
    data: png(),
    ...overrides,
  };
}

function assertCodecError(operation: () => void, code: 'invalid_request' | 'payload_too_large' = 'invalid_request'): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof Error);
    const codecError = error as Error & { code?: unknown; retryable?: unknown };
    assert.equal(codecError.code, code);
    assert.equal(codecError.retryable, false);
    assert.equal(codecError.message, code === 'payload_too_large'
      ? 'Expert avatar is too large'
      : 'Invalid expert avatar');
    return true;
  });
}

test('prepare derives PNG facts and a stable revision, and parse accepts reordered metadata', () => {
  const image = png(7, 5);
  const avatar = prepareExpertAvatar(input({ data: image }));

  assert.equal(EXPERT_AVATAR_MAX_BYTES, 256 * 1024);
  assert.equal(EXPERT_AVATAR_MAX_DIMENSION, 4096);
  assert.deepEqual(avatar.metadata, {
    version: 1,
    source: 'ai',
    assetId: 'expert.avatar_1-test',
    genderPresentation: 'unspecified',
    mediaType: 'image/png',
    width: 7,
    height: 5,
    bytes: image.byteLength,
    sha256: createHash('sha256').update(image).digest('hex'),
    revision: avatar.metadata.revision,
  });
  assert.match(avatar.metadata.sha256, /^[0-9a-f]{64}$/);
  assert.match(avatar.metadata.revision, /^[0-9a-f]{64}$/);
  assert.ok(Buffer.isBuffer(avatar.data));
  assert.notEqual(avatar.data, image);
  assert.deepEqual(avatar.data, image);

  const canonical = {
    version: 1,
    source: 'ai',
    assetId: 'expert.avatar_1-test',
    genderPresentation: 'unspecified',
    mediaType: 'image/png',
    width: 7,
    height: 5,
    bytes: image.byteLength,
    sha256: avatar.metadata.sha256,
  } as const;
  const expectedRevision = createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .update('\0', 'utf8')
    .update(image)
    .digest('hex');
  assert.equal(avatar.metadata.revision, expectedRevision);
  assert.equal(prepareExpertAvatar(input({ data: image })).metadata.revision, expectedRevision);

  const reorderedText = JSON.stringify(Object.fromEntries(Object.entries(avatar.metadata).reverse()));
  assert.deepEqual(parseStoredExpertAvatar(reorderedText, image), avatar);
});

test('all source and gender enum values are supported', () => {
  for (const source of ['builtin', 'ai', 'upload'] as const) {
    for (const genderPresentation of ['male', 'female', 'unspecified'] as const) {
      const avatar = prepareExpertAvatar(input({ source, genderPresentation }));
      assert.equal(avatar.metadata.source, source);
      assert.equal(avatar.metadata.genderPresentation, genderPresentation);
    }
  }
});

test('parse rejects forged dimensions, byte counts, and changed image bytes', () => {
  const avatar = prepareExpertAvatar(input());
  assertCodecError(() => parseStoredExpertAvatar(JSON.stringify({
    ...avatar.metadata,
    width: avatar.metadata.width + 1,
  }), avatar.data));
  assertCodecError(() => parseStoredExpertAvatar(JSON.stringify({
    ...avatar.metadata,
    bytes: avatar.metadata.bytes + 1,
  }), avatar.data));

  const changedImage = Buffer.from(avatar.data);
  changedImage[28] = 1;
  assertCodecError(() => parseStoredExpertAvatar(JSON.stringify(avatar.metadata), changedImage));
});

test('parse rejects sha256 and revision tampering', () => {
  const avatar = prepareExpertAvatar(input());
  const sha256 = `${avatar.metadata.sha256[0] === '0' ? '1' : '0'}${avatar.metadata.sha256.slice(1)}`;
  const revision = `${avatar.metadata.revision[0] === '0' ? '1' : '0'}${avatar.metadata.revision.slice(1)}`;

  assertCodecError(() => parseStoredExpertAvatar(JSON.stringify({ ...avatar.metadata, sha256 }), avatar.data));
  assertCodecError(() => parseStoredExpertAvatar(JSON.stringify({ ...avatar.metadata, revision }), avatar.data));
});

test('stored metadata requires exactly the strict schema fields and values', () => {
  const avatar = prepareExpertAvatar(input());
  const missingBytes: Record<string, unknown> = { ...avatar.metadata };
  delete missingBytes.bytes;
  const invalidMetadata: unknown[] = [
    null,
    [],
    missingBytes,
    { ...avatar.metadata, extra: true },
    { ...avatar.metadata, version: 2 },
    { ...avatar.metadata, source: 'remote' },
    { ...avatar.metadata, genderPresentation: 'unknown' },
    { ...avatar.metadata, mediaType: 'image/jpeg' },
    { ...avatar.metadata, width: 1.5 },
    { ...avatar.metadata, sha256: avatar.metadata.sha256.toUpperCase() },
    { ...avatar.metadata, revision: 'not-a-revision' },
  ];

  for (const metadata of invalidMetadata) {
    assertCodecError(() => parseStoredExpertAvatar(JSON.stringify(metadata), avatar.data));
  }
  assertCodecError(() => parseStoredExpertAvatar('{not json', avatar.data));
});

test('asset ids are bounded local identifiers and never URLs or paths', () => {
  const unsafeIds = [
    'https://example.com/avatar.png',
    '../avatar',
    '/tmp/avatar',
    'folder/avatar',
    'folder\\avatar',
    '',
    '_leading-underscore',
    'a'.repeat(129),
  ];
  for (const assetId of unsafeIds) {
    assertCodecError(() => prepareExpertAvatar(input({ assetId })));
  }
  assert.equal(prepareExpertAvatar(input({ assetId: 'a'.repeat(128) })).metadata.assetId, 'a'.repeat(128));
});

test('invalid source and gender values fail closed with generic errors', () => {
  assertCodecError(() => prepareExpertAvatar(input({ source: 'remote' as ExpertAvatarInput['source'] })));
  assertCodecError(() => prepareExpertAvatar(input({
    genderPresentation: 'unknown' as ExpertAvatarInput['genderPresentation'],
  })));
});

test('non-PNG data and malformed signature/IHDR framing are rejected', () => {
  const notPng = Buffer.alloc(33, 0xff);
  const truncated = png().subarray(0, 32);
  const wrongChunk = Buffer.from(png());
  wrongChunk.write('IDAT', 12, 'ascii');
  const wrongIhdrLength = Buffer.from(png());
  wrongIhdrLength.writeUInt32BE(12, 8);

  for (const data of [Buffer.alloc(0), notPng, truncated, wrongChunk, wrongIhdrLength]) {
    assertCodecError(() => prepareExpertAvatar(input({ data })));
  }
});

test('byte, dimension, and pixel boundaries are enforced with payload_too_large', () => {
  const maximumBytes = Buffer.concat([png(), Buffer.alloc(EXPERT_AVATAR_MAX_BYTES - 33)]);
  assert.equal(prepareExpertAvatar(input({ data: maximumBytes })).metadata.bytes, EXPERT_AVATAR_MAX_BYTES);
  assertCodecError(
    () => prepareExpertAvatar(input({ data: Buffer.concat([maximumBytes, Buffer.from([0])]) })),
    'payload_too_large',
  );

  const maximumDimensions = png(EXPERT_AVATAR_MAX_DIMENSION, EXPERT_AVATAR_MAX_DIMENSION);
  const maximum = prepareExpertAvatar(input({ data: maximumDimensions }));
  assert.equal(maximum.metadata.width * maximum.metadata.height, 16_777_216);
  assertCodecError(
    () => prepareExpertAvatar(input({ data: png(EXPERT_AVATAR_MAX_DIMENSION + 1, 1) })),
    'payload_too_large',
  );
  assertCodecError(() => prepareExpertAvatar(input({ data: png(0, 1) })));
});

test('avatarDataUrl emits the original bytes as base64 PNG data', () => {
  const avatar = prepareExpertAvatar(input());
  const url = avatarDataUrl(avatar);
  assert.ok(url.startsWith('data:image/png;base64,'));
  assert.deepEqual(Buffer.from(url.slice('data:image/png;base64,'.length), 'base64'), avatar.data);
  assert.equal(url, `data:image/png;base64,${avatar.data.toString('base64')}`);
});
