import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareExpertAvatar } from '../src/lib/expert-avatar-codec.js';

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
const MAX_BUILTIN_AVATAR_BYTES = 40 * 1024;

type Theme = typeof THEMES[number];
type Gender = typeof GENDERS[number];

interface ManifestAsset {
  assetId: string;
  theme: Theme;
  genderPresentation: Gender;
  file: string;
}

interface Manifest {
  schemaVersion: 1;
  packId: 'core-professional';
  assets: ManifestAsset[];
}

const assetDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../assets/expert-avatars/v1',
);
const manifest = JSON.parse(
  fs.readFileSync(path.join(assetDirectory, 'manifest.json'), 'utf8'),
) as Manifest;
const expectedAssets: ManifestAsset[] = THEMES.flatMap((theme) => GENDERS.map((gender) => ({
  assetId: `builtin-v1-${theme}-${gender}`,
  theme,
  genderPresentation: gender,
  file: `${theme}-${gender}.png`,
})));

function readAsset(asset: ManifestAsset): Buffer {
  return fs.readFileSync(path.join(assetDirectory, asset.file));
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

test('manifest has exactly 24 assets in theme order with male before female', () => {
  assert.deepEqual(manifest, {
    schemaVersion: 1,
    packId: 'core-professional',
    assets: expectedAssets,
  });
  assert.equal(manifest.assets.length, 24);
  assert.deepEqual(manifest.assets.map((asset) => asset.assetId), expectedAssets.map((asset) => asset.assetId));
});

test('asset directory contains exactly the manifest PNGs, manifest, and contact sheet', () => {
  const entries = fs.readdirSync(assetDirectory, { withFileTypes: true });
  assert.ok(entries.every((entry) => entry.isFile()));
  assert.deepEqual(
    entries.map((entry) => entry.name).sort(),
    [...expectedAssets.map((asset) => asset.file), 'manifest.json', 'contact-sheet.png'].sort(),
  );
  for (const asset of manifest.assets) {
    assert.equal(fs.existsSync(path.join(assetDirectory, asset.file)), true);
  }
});

test('each of the 12 themes has one male and one female asset', () => {
  assert.equal(new Set(manifest.assets.map((asset) => asset.theme)).size, 12);
  for (const theme of THEMES) {
    const themedAssets = manifest.assets.filter((asset) => asset.theme === theme);
    assert.equal(themedAssets.length, 2);
    assert.deepEqual(themedAssets.map((asset) => asset.genderPresentation), ['male', 'female']);
  }
});

test('asset ids and filenames are safe, exact, and unique', () => {
  const assetIds = manifest.assets.map((asset) => asset.assetId);
  const files = manifest.assets.map((asset) => asset.file);
  assert.equal(new Set(assetIds).size, 24);
  assert.equal(new Set(files).size, 24);

  for (const asset of manifest.assets) {
    assert.match(asset.assetId, /^[a-z0-9][a-z0-9-]{0,127}$/);
    assert.doesNotMatch(asset.assetId, /[\\/]|\.\./);
    assert.equal(asset.assetId, `builtin-v1-${asset.theme}-${asset.genderPresentation}`);
    assert.match(asset.file, /^[a-z][a-z0-9-]*-(?:male|female)\.png$/);
    assert.equal(path.basename(asset.file), asset.file);
    assert.equal(path.isAbsolute(asset.file), false);
    assert.doesNotMatch(asset.file, /[\\/]|\.\./);
    assert.equal(asset.file, `${asset.theme}-${asset.genderPresentation}.png`);
  }
});

test('all 24 PNGs pass the existing codec and meet built-in size limits', () => {
  for (const asset of manifest.assets) {
    const data = readAsset(asset);
    assert.ok(data.byteLength > 0, asset.file);
    assert.ok(
      data.byteLength <= MAX_BUILTIN_AVATAR_BYTES,
      `${asset.file} is ${data.byteLength} bytes, over ${MAX_BUILTIN_AVATAR_BYTES}`,
    );
    const prepared = prepareExpertAvatar({
      source: 'builtin',
      assetId: asset.assetId,
      genderPresentation: asset.genderPresentation,
      data,
    });
    assert.equal(prepared.metadata.version, 1);
    assert.equal(prepared.metadata.source, 'builtin');
    assert.equal(prepared.metadata.assetId, asset.assetId);
    assert.equal(prepared.metadata.genderPresentation, asset.genderPresentation);
    assert.equal(prepared.metadata.mediaType, 'image/png');
    assert.equal(prepared.metadata.width, 256);
    assert.equal(prepared.metadata.height, 256);
    assert.equal(prepared.metadata.bytes, data.byteLength);
    assert.equal(prepared.metadata.sha256, sha256(data));
    assert.match(prepared.metadata.revision, /^[0-9a-f]{64}$/);
    assert.deepEqual(prepared.data, data);
  }
});

test('male and female PNG contents differ for every theme and all hashes are unique', () => {
  const hashes = new Set<string>();
  for (const theme of THEMES) {
    const pair = manifest.assets.filter((asset) => asset.theme === theme);
    const male = pair.find((asset) => asset.genderPresentation === 'male');
    const female = pair.find((asset) => asset.genderPresentation === 'female');
    assert.ok(male);
    assert.ok(female);
    const maleHash = sha256(readAsset(male));
    const femaleHash = sha256(readAsset(female));
    assert.notEqual(maleHash, femaleHash, `${theme} avatars have identical contents`);
    hashes.add(maleHash);
    hashes.add(femaleHash);
  }
  assert.equal(hashes.size, 24);
});
