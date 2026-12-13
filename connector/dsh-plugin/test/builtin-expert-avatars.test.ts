import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cp,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { EXPERT_AVATAR_MAX_BYTES } from '../src/lib/expert-avatar-codec.js';
import { BuiltinExpertAvatars } from '../src/lib/builtin-expert-avatars.js';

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
const DATA_URL_PREFIX = 'data:image/png;base64,';
// Tests execute from .test-build/test, so ../.. is the Connector package root.
const SOURCE_ROOT = fileURLToPath(new URL('../../assets/expert-avatars/v1/', import.meta.url));

type Theme = typeof THEMES[number];
type Gender = typeof GENDERS[number];

interface FixtureAsset {
  assetId: string;
  theme: Theme;
  genderPresentation: Gender;
  file: string;
}

interface FixtureManifest {
  schemaVersion: number;
  packId: string;
  assets: FixtureAsset[];
}

function validManifest(): FixtureManifest {
  return {
    schemaVersion: 1,
    packId: 'core-professional',
    assets: THEMES.flatMap((theme) => GENDERS.map((genderPresentation) => ({
      assetId: `builtin-v1-${theme}-${genderPresentation}`,
      theme,
      genderPresentation,
      file: `${theme}-${genderPresentation}.png`,
    }))),
  };
}

function manifestWithAsset(index: number, changes: Record<string, unknown>): unknown {
  const manifest = validManifest();
  return {
    ...manifest,
    assets: manifest.assets.map((asset, assetIndex) => assetIndex === index
      ? { ...asset, ...changes }
      : asset),
  };
}

function png(width = 2, height = 3): Buffer {
  const data = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  data[24] = 8;
  data[25] = 6;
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

async function temporaryDirectory(t: { after(callback: () => Promise<void>): void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsc-builtin-avatars-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function copiedSourcePack(t: { after(callback: () => Promise<void>): void }): Promise<string> {
  const parent = await temporaryDirectory(t);
  const root = join(parent, 'pack');
  await cp(SOURCE_ROOT, root, { recursive: true });
  return root;
}

async function syntheticPack(t: { after(callback: () => Promise<void>): void }): Promise<string> {
  const parent = await temporaryDirectory(t);
  const root = join(parent, 'pack');
  await mkdir(root);
  const manifest = validManifest();
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  for (const [index, asset] of manifest.assets.entries()) {
    await writeFile(join(root, asset.file), png(index + 1, 2));
  }
  return root;
}

async function assertProtocolError(
  operation: () => Promise<unknown>,
  code: 'invalid_request' | 'not_found' = 'invalid_request',
  leakedValues: readonly string[] = [],
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof Error);
    const protocol = error as Error & { code?: unknown; retryable?: unknown };
    assert.equal(protocol.code, code);
    assert.equal(protocol.retryable, false);
    assert.ok(!error.message.includes(SOURCE_ROOT));
    assert.ok(!error.message.includes('/manifest.json'));
    assert.ok(!error.message.includes('.png'));
    for (const value of leakedValues) assert.ok(!error.message.includes(value));
    return true;
  });
}

function decoded(dataUrl: string): Buffer {
  assert.ok(dataUrl.startsWith(DATA_URL_PREFIX));
  return Buffer.from(dataUrl.slice(DATA_URL_PREFIX.length), 'base64');
}

test('the source pack catalogs all 24 assets with complete metadata and a stable content revision', async () => {
  const avatars = new BuiltinExpertAvatars(SOURCE_ROOT);
  const first = await avatars.catalog();
  const second = await new BuiltinExpertAvatars(SOURCE_ROOT).catalog();

  assert.deepEqual(second, first);
  assert.match(first.catalogRevision, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.unavailable, []);
  assert.equal(first.items.length, 24);
  assert.deepEqual(first.items.map((item) => item.assetId), THEMES.flatMap(
    (theme) => GENDERS.map((gender) => `builtin-v1-${theme}-${gender}`),
  ));
  assert.deepEqual(first.items.map((item) => [item.theme, item.genderPresentation]), THEMES.flatMap(
    (theme) => GENDERS.map((gender) => [theme, gender]),
  ));

  for (const item of first.items) {
    assert.deepEqual(Object.keys(item).sort(), [
      'assetId', 'bytes', 'dataUrl', 'genderPresentation', 'height', 'mediaType',
      'revision', 'sha256', 'source', 'theme', 'version', 'width',
    ]);
    assert.equal(item.version, 1);
    assert.equal(item.source, 'builtin');
    assert.equal(item.mediaType, 'image/png');
    assert.match(item.revision, /^[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(item.width) && item.width > 0);
    assert.ok(Number.isSafeInteger(item.height) && item.height > 0);
    const data = decoded(item.dataUrl);
    assert.equal(item.bytes, data.byteLength);
    assert.ok(item.bytes <= EXPERT_AVATAR_MAX_BYTES);
    assert.equal(item.sha256, createHash('sha256').update(data).digest('hex'));
  }
});

test('catalog revision follows actual avatar revisions when valid image content changes', async (t) => {
  const root = await copiedSourcePack(t);
  const avatars = new BuiltinExpertAvatars(root);
  const before = await avatars.catalog();
  const original = before.items.find((item) => item.assetId === 'builtin-v1-engineering-male');
  assert.ok(original);

  await writeFile(join(root, 'engineering-male.png'), png(17, 19));
  const changed = await avatars.catalog();
  const replacement = changed.items.find((item) => item.assetId === original.assetId);
  assert.ok(replacement);
  assert.deepEqual(changed.unavailable, []);
  assert.equal(changed.items.length, 24);
  assert.equal(replacement.width, 17);
  assert.equal(replacement.height, 19);
  assert.notEqual(replacement.revision, original.revision);
  assert.notEqual(changed.catalogRevision, before.catalogRevision);

  const beforeOthers = before.items.filter((item) => item.assetId !== original.assetId);
  const changedOthers = changed.items.filter((item) => item.assetId !== original.assetId);
  assert.deepEqual(changedOthers, beforeOthers);
  assert.deepEqual(await avatars.catalog(), changed);
});

test('one corrupt image degrades only that asset and input rereads the damaged file', async (t) => {
  const root = await copiedSourcePack(t);
  const avatars = new BuiltinExpertAvatars(root);
  const before = await avatars.catalog();
  const assetId = 'builtin-v1-engineering-male';
  const initialInput = await avatars.input(assetId);
  const original = before.items.find((item) => item.assetId === assetId);
  assert.ok(original);
  assert.deepEqual(initialInput.data, decoded(original.dataUrl));

  await writeFile(join(root, 'engineering-male.png'), 'not a PNG');
  const degraded = await avatars.catalog();
  assert.deepEqual(degraded.unavailable, [assetId]);
  assert.equal(degraded.items.length, 23);
  assert.notEqual(degraded.catalogRevision, before.catalogRevision);
  assert.deepEqual(
    degraded.items,
    before.items.filter((item) => item.assetId !== assetId),
  );
  await assertProtocolError(() => avatars.input(assetId), 'invalid_request', [root]);

  await copyFile(join(SOURCE_ROOT, 'engineering-male.png'), join(root, 'engineering-male.png'));
  assert.deepEqual(await avatars.catalog(), before);
  assert.deepEqual(await avatars.input(assetId), initialInput);
});

test('input returns exact builtin bytes and rejects unknown, unsafe, or non-exact identifiers', async () => {
  const avatars = new BuiltinExpertAvatars(SOURCE_ROOT);
  const catalog = await avatars.catalog();
  const selected = catalog.items.find((item) => item.assetId === 'builtin-v1-design-female');
  assert.ok(selected);

  const input = await avatars.input(selected.assetId);
  assert.deepEqual(Object.keys(input).sort(), ['assetId', 'data', 'genderPresentation', 'source']);
  assert.equal(input.source, 'builtin');
  assert.equal(input.assetId, selected.assetId);
  assert.equal(input.genderPresentation, 'female');
  assert.deepEqual(input.data, decoded(selected.dataUrl));
  assert.deepEqual(await readFile(join(SOURCE_ROOT, 'design-female.png')), input.data);

  await assertProtocolError(() => avatars.input('builtin-v1-design-fema'), 'not_found');
  await assertProtocolError(() => avatars.input('unknown-avatar'), 'not_found');
  const unsafe = [
    '',
    '../design-female',
    '/etc/passwd',
    'folder/design-female',
    'folder\\design-female',
    'https://example.com/avatar.png',
    'a'.repeat(129),
    null as unknown as string,
  ];
  for (const assetId of unsafe) {
    await assertProtocolError(() => avatars.input(assetId), 'invalid_request');
  }
});

test('manifest validation rejects non-canonical schemas, incomplete pairs, duplicates and unsafe names', async (t) => {
  const root = await syntheticPack(t);
  const manifestPath = join(root, 'manifest.json');
  const base = validManifest();
  const invalidManifests: unknown[] = [
    null,
    [],
    '{not json',
    { ...base, schemaVersion: 2 },
    { ...base, packId: 'other-pack' },
    { ...base, extra: true },
    { packId: base.packId, assets: base.assets },
    { ...base, assets: base.assets.slice(0, 23) },
    { ...base, assets: {} },
    manifestWithAsset(0, { extra: true }),
    manifestWithAsset(0, { file: undefined }),
    manifestWithAsset(0, { theme: 'unknown' }),
    manifestWithAsset(0, { genderPresentation: 'unspecified' }),
    manifestWithAsset(1, { assetId: base.assets[0]!.assetId }),
    manifestWithAsset(1, { file: base.assets[0]!.file }),
    manifestWithAsset(1, { theme: base.assets[0]!.theme, genderPresentation: 'male' }),
  ];
  for (const assetId of [
    '../avatar', '/tmp/avatar', 'folder/avatar', 'folder\\avatar',
    'https://example.com/avatar', '', '_leading-underscore', 'a'.repeat(129),
  ]) {
    invalidManifests.push(manifestWithAsset(0, { assetId }));
  }
  for (const file of [
    '../engineering-male.png', '/tmp/engineering-male.png', 'folder/engineering-male.png',
    'https://example.com/engineering-male.png', 'engineering-male.jpg', 'product-male.png',
    'engineering-female.png',
  ]) {
    invalidManifests.push(manifestWithAsset(0, { file }));
  }

  const avatars = new BuiltinExpertAvatars(root);
  for (const manifest of invalidManifests) {
    await writeFile(manifestPath, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
    await assertProtocolError(() => avatars.catalog(), 'invalid_request', [root]);
  }
  await assertProtocolError(() => avatars.input(base.assets[0]!.assetId), 'invalid_request', [root]);
});

test('missing roots, non-directory roots, malformed JSON and symlinked manifests fail as a whole pack', async (t) => {
  const parent = await temporaryDirectory(t);
  const missing = join(parent, 'missing-private-pack');
  await assertProtocolError(() => new BuiltinExpertAvatars(missing).catalog(), 'invalid_request', [missing]);

  const regularFile = join(parent, 'regular-file');
  await writeFile(regularFile, 'not a directory');
  await assertProtocolError(() => new BuiltinExpertAvatars(regularFile).catalog(), 'invalid_request', [regularFile]);

  const root = await syntheticPack(t);
  const manifestPath = join(root, 'manifest.json');
  await writeFile(manifestPath, '{bad json');
  await assertProtocolError(() => new BuiltinExpertAvatars(root).catalog(), 'invalid_request', [root]);

  const target = join(parent, 'manifest-target.json');
  await rename(manifestPath, target);
  await writeFile(target, JSON.stringify(validManifest()));
  await symlink(target, manifestPath);
  await assertProtocolError(() => new BuiltinExpertAvatars(root).catalog(), 'invalid_request', [root, target]);
});

test('a symlinked pack root is refused by both catalog and input', async (t) => {
  const root = await copiedSourcePack(t);
  const linked = join(dirname(root), 'linked-pack');
  await symlink(root, linked, 'dir');
  const avatars = new BuiltinExpertAvatars(linked);

  await assertProtocolError(() => avatars.catalog(), 'invalid_request', [root, linked]);
  await assertProtocolError(() => avatars.input('builtin-v1-engineering-male'), 'invalid_request', [root, linked]);
  await assertProtocolError(
    () => new BuiltinExpertAvatars(`${linked}/`).catalog(),
    'invalid_request',
    [root, linked],
  );
  assert.throws(() => new BuiltinExpertAvatars('relative/path'), {
    name: 'TypeError',
    message: 'Built-in expert avatar root must be an absolute path',
  });
});

test('a symlinked image cannot replace its candidate or escape through input', async (t) => {
  const root = await copiedSourcePack(t);
  const avatars = new BuiltinExpertAvatars(root);
  const before = await avatars.catalog();
  const assetId = 'builtin-v1-engineering-male';
  const imagePath = join(root, 'engineering-male.png');
  await rm(imagePath);
  await symlink(join(root, 'product-male.png'), imagePath);

  const degraded = await avatars.catalog();
  assert.deepEqual(degraded.unavailable, [assetId]);
  assert.deepEqual(degraded.items, before.items.filter((item) => item.assetId !== assetId));
  await assertProtocolError(() => avatars.input(assetId), 'invalid_request', [root]);
});

test('an oversized image is unavailable without affecting the other 23 candidates', async (t) => {
  const root = await copiedSourcePack(t);
  const avatars = new BuiltinExpertAvatars(root);
  const before = await avatars.catalog();
  const assetId = 'builtin-v1-quality-female';
  await writeFile(join(root, 'quality-female.png'), Buffer.alloc(EXPERT_AVATAR_MAX_BYTES + 1));

  const degraded = await avatars.catalog();
  assert.deepEqual(degraded.unavailable, [assetId]);
  assert.deepEqual(degraded.items, before.items.filter((item) => item.assetId !== assetId));
  await assertProtocolError(() => avatars.input(assetId), 'invalid_request', [root]);
});
