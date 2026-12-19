import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExpertCreationFiles, parseCreatedExpert, type ExpertAvatarInput } from '../src/lib/expert-creation-files.js';

const metadata = JSON.stringify({ name: 'quality-mentor', expertType: 'agent', displayName: '质量导师',
  description: '帮助审阅质量方案', profession: '质量顾问' });
const png = (width = 1): Buffer => {
  const data = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data);
  data.writeUInt32BE(13, 8); data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(width, 16); data.writeUInt32BE(1, 20);
  data[24] = 8; data[25] = 6;
  return data;
};
const avatar = (assetId: string, data = png()): ExpertAvatarInput => ({
  source: 'builtin', assetId, genderPresentation: 'unspecified', data,
});

async function directory(t: { after(callback: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsc-expert-creation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('AI creation preview rejects untrusted extra fields, teams, traversal and empty role', () => {
  assert.equal(parseCreatedExpert(metadata, '# Role').name, 'quality-mentor');
  for (const change of [
    { name: '../secret' }, { name: 'Bad_Name' }, { expertType: 'team' }, { requiredMcp: ['secret'] },
    { pluginJson: 'unexpected' },
  ]) {
    assert.throws(() => parseCreatedExpert(JSON.stringify({ ...JSON.parse(metadata) as object, ...change }), '# Role'));
  }
  assert.throws(() => parseCreatedExpert(metadata, '   '));
  assert.throws(() => parseCreatedExpert(metadata, 'x'.repeat(65 * 1024)));
});

test('Owner-confirmed creation writes isolated JSON and Markdown without overwriting', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  assert.deepEqual(await files.list(), []);
  const saved = await files.create(metadata, '# Role\nRespect the owner.');
  assert.equal(saved.displayName, '质量导师');
  const expert = join(root, 'new-experts', 'quality-mentor');
  assert.equal(JSON.parse(await readFile(join(expert, '.codebuddy-plugin', 'plugin.json'), 'utf8')).expertType, 'agent');
  assert.equal(await readFile(join(expert, 'agents', 'agent.md'), 'utf8'), '# Role\nRespect the owner.');
  assert.deepEqual(await files.list(), [{ name: 'quality-mentor', displayName: '质量导师',
    description: '帮助审阅质量方案', profession: '质量顾问' }]);
  assert.deepEqual(await files.create(metadata, '# Role\nRespect the owner.'), saved);
  const detail = await files.detail('quality-mentor');
  assert.deepEqual(await files.inventory(), {
    items: [{ name: 'quality-mentor', displayName: '质量导师', description: '帮助审阅质量方案',
      profession: '质量顾问', revision: detail.revision }],
    unavailable: [],
  });
  await assert.rejects(() => files.create(metadata, '# changed'));
  assert.equal(await readFile(join(expert, 'agents', 'agent.md'), 'utf8'), '# Role\nRespect the owner.');
});

test('display metadata lookup never needs to read the expert role body', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Private role body');
  const detail = await files.detail('quality-mentor');
  assert.deepEqual(await files.presentation('quality-mentor'), {
    displayName: '质量导师', revision: detail.revision,
  });
  const rolePath = join(root, 'new-experts', 'quality-mentor', 'agents', 'agent.md');
  await chmod(rolePath, 0);
  assert.deepEqual(await files.presentation('quality-mentor'), {
    displayName: '质量导师', revision: detail.revision,
  });
  await chmod(rolePath, 0o600);
  await rm(rolePath);
  await assert.rejects(() => files.presentation('quality-mentor'));
  await assert.rejects(() => files.read('quality-mentor'));
});

test('corrupt content marker fails closed instead of listing a mixed expert', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Original');
  const rolePath = join(root, 'new-experts', 'quality-mentor', 'agents', 'agent.md');
  await writeFile(rolePath, '# Tampered');
  await assert.rejects(() => files.read('quality-mentor'));
  await assert.rejects(() => files.list());
  const inventory = await files.inventory();
  assert.deepEqual(inventory.items, []);
  assert.deepEqual(inventory.unavailable, ['quality-mentor']);
});

test('concurrent creation reserves one expert name without overwriting', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  const outcomes = await Promise.allSettled([files.create(metadata, '# First'), files.create(metadata, '# Second')]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1);
  const saved = await files.detail('quality-mentor');
  assert.ok(saved.agentMd === '# First' || saved.agentMd === '# Second');
});

test('editing requires a matching revision and retains the old directory as recovery backup', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Original');
  const initial = await files.detail('quality-mentor');
  const changed = await files.update('quality-mentor', initial.revision, metadata, '# Revised');
  assert.notEqual(changed.revision, initial.revision);
  assert.equal((await files.detail('quality-mentor')).agentMd, '# Revised');
  await assert.rejects(() => files.update('quality-mentor', initial.revision, metadata, '# Other'));
  assert.deepEqual(await files.update('quality-mentor', initial.revision, metadata, '# Revised'), changed);
  assert.equal(await readFile(join(root, 'new-experts', `.backup-quality-mentor-${initial.revision}`, 'agents', 'agent.md'), 'utf8'), '# Original');
});

test('Creation refuses symlinked root and never follows an existing expert directory', async (t) => {
  const root = await directory(t);
  const other = join(root, 'other');
  const inside = new ExpertCreationFiles(other);
  await inside.create(metadata, '# Role');
  const linked = join(root, 'linked');
  await symlink(other, linked);
  await assert.rejects(() => new ExpertCreationFiles(linked).create(JSON.stringify({ ...JSON.parse(metadata) as object, name: 'second' }), '# Role'));
  await assert.rejects(() => new ExpertCreationFiles(linked).list());
});

test('experts without stored avatars get a stable default without migration', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Private role');
  const before = await files.detail('quality-mentor');
  const first = await files.avatar('quality-mentor');
  assert.equal(first.status, 'default');
  assert.equal(first.avatar.text, '质');
  assert.equal(first.avatar.source, 'default');
  assert.deepEqual(await files.avatar('quality-mentor'), first);
  assert.equal((await files.detail('quality-mentor')).revision, before.revision);
  assert.deepEqual((await files.inventory()).unavailable, []);
});

test('avatar create, replace and remove never change the expert invocation revision', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Original role', avatar('quality-v1'));
  const before = await files.detail('quality-mentor');
  const created = await files.avatar('quality-mentor');
  assert.equal(created.status, 'ready');
  if (created.status !== 'ready') return;
  assert.equal(created.avatar.assetId, 'quality-v1');
  assert.match(created.avatar.revision, /^[a-f0-9]{64}$/);
  assert.match(created.avatar.dataUrl, /^data:image\/png;base64,/);
  assert.equal(JSON.parse(await readFile(join(root, 'new-experts', 'quality-mentor', '.codebuddy-plugin', 'plugin.json'), 'utf8')).avatar, undefined);
  assert.equal((await files.create(metadata, '# Original role', avatar('quality-v1'))).agentMd, '# Original role');

  const replaced = await files.updateAvatar('quality-mentor', before.revision, created.avatar.revision,
    avatar('quality-v2', png(2)));
  assert.ok(replaced.revision && replaced.revision !== created.avatar.revision);
  assert.equal((await files.detail('quality-mentor')).revision, before.revision);
  assert.equal((await files.detail('quality-mentor')).agentMd, '# Original role');
  await assert.rejects(() => files.updateAvatar('quality-mentor', 'b'.repeat(64), replaced.revision,
    avatar('stale-content', png(3))), /Expert changed/);
  await assert.rejects(() => files.updateAvatar('quality-mentor', before.revision, created.avatar.revision,
    avatar('stale-avatar', png(3))), /Avatar changed/);
  assert.equal((await files.avatar('quality-mentor')).status, 'ready');

  assert.deepEqual(await files.updateAvatar('quality-mentor', before.revision, replaced.revision, null), { revision: null });
  assert.equal((await files.avatar('quality-mentor')).status, 'default');
  assert.equal((await files.detail('quality-mentor')).revision, before.revision);
  assert.equal((await files.create(metadata, '# Original role')).agentMd, '# Original role');
});

test('content editing preserves the exact avatar while advancing only the content revision', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Original', avatar('quality-stable'));
  const before = await files.detail('quality-mentor');
  const avatarBefore = await files.avatar('quality-mentor');
  const changed = await files.update('quality-mentor', before.revision, metadata, '# Revised');
  assert.notEqual(changed.revision, before.revision);
  assert.deepEqual(await files.avatar('quality-mentor'), avatarBefore);
  const backupAvatar = await readFile(join(root, 'new-experts', `.backup-quality-mentor-${before.revision}`, 'avatar', 'avatar.json'), 'utf8');
  const currentAvatar = await readFile(join(root, 'new-experts', 'quality-mentor', 'avatar', 'avatar.json'), 'utf8');
  assert.equal(currentAvatar, backupAvatar);
});

test('missing, corrupt and oversized avatar resources fall back without hiding the expert', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Role', avatar('quality-corrupt'));
  const before = await files.detail('quality-mentor');
  const avatarDirectory = join(root, 'new-experts', 'quality-mentor', 'avatar');
  const metadataPath = join(avatarDirectory, 'avatar.json');
  const original = await readFile(metadataPath, 'utf8');
  await writeFile(metadataPath, JSON.stringify({ ...JSON.parse(original) as object, unexpected: true }));
  assert.equal((await files.avatar('quality-mentor')).status, 'fallback');
  assert.equal((await files.detail('quality-mentor')).revision, before.revision);
  assert.equal((await files.list()).length, 1);
  assert.deepEqual((await files.inventory()).unavailable, []);

  await writeFile(metadataPath, original);
  await writeFile(join(avatarDirectory, 'image.png'), Buffer.alloc(256 * 1024 + 1));
  assert.equal((await files.avatar('quality-mentor')).status, 'fallback');
  await rm(join(avatarDirectory, 'image.png'));
  assert.equal((await files.avatar('quality-mentor')).status, 'fallback');
  const outside = join(root, 'outside.png');
  await writeFile(outside, png());
  await symlink(outside, join(avatarDirectory, 'image.png'));
  assert.equal((await files.avatar('quality-mentor')).status, 'fallback');
  assert.deepEqual(await files.updateAvatar('quality-mentor', before.revision, null, null), { revision: null });
  assert.equal((await files.avatar('quality-mentor')).status, 'default');
  await assert.rejects(() => readFile(join(avatarDirectory, 'avatar.json'), 'utf8'));
  assert.deepEqual(await readFile(outside), png());
  assert.equal((await files.detail('quality-mentor')).agentMd, '# Role');
});

test('content editing never repairs an invalid avatar by dropping unexpected entries', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Original', avatar('quality-extra-file'));
  const before = await files.detail('quality-mentor');
  const avatarDirectory = join(root, 'new-experts', 'quality-mentor', 'avatar');
  await writeFile(join(avatarDirectory, 'unexpected.txt'), 'not an avatar');
  assert.equal((await files.avatar('quality-mentor')).status, 'fallback');
  const changed = await files.update('quality-mentor', before.revision, metadata, '# Revised');
  assert.notEqual(changed.revision, before.revision);
  assert.notEqual((await files.avatar('quality-mentor')).status, 'ready');
  assert.equal((await files.detail('quality-mentor')).agentMd, '# Revised');
  assert.equal(await readFile(join(root, 'new-experts', `.backup-quality-mentor-${before.revision}`,
    'avatar', 'unexpected.txt'), 'utf8'), 'not an avatar');
});

test('unified update preserves, replaces and resets avatars with complete recovery backups', async (t) => {
  const root = await directory(t);
  const storage = join(root, 'new-experts');
  const files = new ExpertCreationFiles(storage);
  await files.create(metadata, '# Original', avatar('quality-a'));
  const initial = await files.detail('quality-mentor');
  assert.equal(initial.avatar.status, 'ready');
  if (initial.avatar.status !== 'ready') return;
  assert.equal(initial.avatar.avatar.assetId, 'quality-a');
  assert.equal(initial.defaultAvatar.source, 'default');
  const avatarA = initial.avatar.avatar.revision;

  const preserved = await files.update('quality-mentor', initial.revision, metadata, '# Preserved');
  assert.notEqual(preserved.revision, initial.revision);
  assert.equal(preserved.avatarRevision, avatarA);
  assert.deepEqual((await files.detail('quality-mentor')).avatar, initial.avatar);
  assert.equal(JSON.parse(await readFile(join(storage, `.backup-quality-mentor-${initial.revision}`,
    'avatar', 'avatar.json'), 'utf8')).assetId, 'quality-a');

  const avatarOnly = await files.update('quality-mentor', preserved.revision, metadata, '# Preserved', {
    avatar: avatar('quality-b', png(2)), expectedAvatarRevision: avatarA,
  });
  assert.equal(avatarOnly.revision, preserved.revision);
  assert.ok(avatarOnly.avatarRevision && avatarOnly.avatarRevision !== avatarA);
  const afterAvatarOnly = await files.detail('quality-mentor');
  assert.equal(afterAvatarOnly.agentMd, '# Preserved');
  assert.equal(afterAvatarOnly.avatar.status, 'ready');
  assert.equal(JSON.parse(await readFile(join(storage, `.backup-quality-mentor-${preserved.revision}`,
    'avatar', 'avatar.json'), 'utf8')).assetId, 'quality-a');

  const reset = await files.update('quality-mentor', preserved.revision, metadata, '# Preserved', {
    avatar: null, expectedAvatarRevision: avatarOnly.avatarRevision,
  });
  assert.deepEqual(reset, { revision: preserved.revision, avatarRevision: null });
  const afterReset = await files.detail('quality-mentor');
  assert.equal(afterReset.avatar.status, 'default');
  assert.deepEqual(afterReset.avatar.avatar, afterReset.defaultAvatar);

  const combined = await files.update('quality-mentor', preserved.revision, metadata, '# Combined', {
    avatar: avatar('quality-c', png(3)), expectedAvatarRevision: null,
  });
  assert.notEqual(combined.revision, preserved.revision);
  assert.ok(combined.avatarRevision);
  const afterCombined = await files.detail('quality-mentor');
  assert.equal(afterCombined.agentMd, '# Combined');
  assert.equal(afterCombined.avatar.status, 'ready');
  if (afterCombined.avatar.status === 'ready') assert.equal(afterCombined.avatar.avatar.assetId, 'quality-c');

  // Repeated avatar edits share a content revision, but every old directory still has its own backup.
  const backups = (await readdir(storage)).filter((name) => name.startsWith(`.backup-quality-mentor-${preserved.revision}`));
  assert.equal(backups.length, 3);
  const backupAssets = await Promise.all(backups.map(async (name) => {
    try {
      return JSON.parse(await readFile(join(storage, name, 'avatar', 'avatar.json'), 'utf8')).assetId as string;
    } catch { return null; }
  }));
  assert.deepEqual(backupAssets.sort(), [null, 'quality-a', 'quality-b'].sort());

  // Same-content/same-avatar idempotency cannot bypass either stale CAS token.
  await assert.rejects(() => files.update('quality-mentor', initial.revision, metadata, '# Combined', {
    avatar: avatar('quality-c', png(3)), expectedAvatarRevision: combined.avatarRevision,
  }), /Expert changed since preview/);
  await assert.rejects(() => files.update('quality-mentor', combined.revision, metadata, '# Combined', {
    avatar: avatar('quality-c', png(3)), expectedAvatarRevision: avatarOnly.avatarRevision,
  }), /Avatar changed since preview/);
  assert.deepEqual(await files.update('quality-mentor', combined.revision, metadata, '# Combined', {
    avatar: avatar('quality-c', png(3)), expectedAvatarRevision: combined.avatarRevision,
  }), combined);
  await assert.rejects(() => files.update('quality-mentor', combined.revision, metadata, '# Combined', {
    avatar: avatar('quality-missing-cas'),
  }), /provided together/);
  await assert.rejects(() => files.update('quality-mentor', combined.revision, metadata, '# Combined', {
    expectedAvatarRevision: combined.avatarRevision,
  }), /provided together/);
});

test('an avatar-only edit does not block the next content-only edit with its recovery backup', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Original', avatar('quality-first'));
  const initial = await files.detail('quality-mentor');
  assert.equal(initial.avatar.status, 'ready');
  if (initial.avatar.status !== 'ready') return;

  const avatarOnly = await files.update('quality-mentor', initial.revision, metadata, '# Original', {
    avatar: avatar('quality-second', png(2)), expectedAvatarRevision: initial.avatar.avatar.revision,
  });
  assert.equal(avatarOnly.revision, initial.revision);
  const contentOnly = await files.update('quality-mentor', initial.revision, metadata, '# Revised after avatar');
  assert.notEqual(contentOnly.revision, initial.revision);
  assert.equal(contentOnly.avatarRevision, avatarOnly.avatarRevision);
  assert.equal((await files.detail('quality-mentor')).agentMd, '# Revised after avatar');
  const backups = (await readdir(join(root, 'new-experts')))
    .filter((name) => name.startsWith(`.backup-quality-mentor-${initial.revision}`));
  assert.equal(backups.length, 2);
  assert.equal(new Set(backups).size, 2);
});

test('unified update treats a corrupt stored avatar as null without damaging detail or read', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Role', avatar('quality-before-corruption'));
  const before = await files.detail('quality-mentor');
  const avatarMetadata = join(root, 'new-experts', 'quality-mentor', 'avatar', 'avatar.json');
  await writeFile(avatarMetadata, JSON.stringify({ ...JSON.parse(await readFile(avatarMetadata, 'utf8')) as object, extra: true }));
  const degraded = await files.detail('quality-mentor');
  assert.equal(degraded.avatar.status, 'fallback');
  assert.deepEqual(degraded.avatar.avatar, degraded.defaultAvatar);
  assert.equal(degraded.agentMd, '# Role');
  assert.equal((await files.read('quality-mentor')).agentMd, '# Role');

  const repaired = await files.update('quality-mentor', before.revision, metadata, '# Role', {
    avatar: avatar('quality-after-corruption', png(2)), expectedAvatarRevision: null,
  });
  assert.equal(repaired.revision, before.revision);
  assert.ok(repaired.avatarRevision);
  const after = await files.detail('quality-mentor');
  assert.equal(after.avatar.status, 'ready');
  if (after.avatar.status === 'ready') assert.equal(after.avatar.avatar.assetId, 'quality-after-corruption');
});

test('avatar-only concurrent updates serialize through the shared edit lock', async (t) => {
  const root = await directory(t);
  const files = new ExpertCreationFiles(join(root, 'new-experts'));
  await files.create(metadata, '# Role');
  const before = await files.detail('quality-mentor');
  const outcomes = await Promise.allSettled([
    files.updateAvatar('quality-mentor', before.revision, null, avatar('quality-a')),
    files.updateAvatar('quality-mentor', before.revision, null, avatar('quality-b', png(2))),
  ]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1);
  assert.equal((await files.detail('quality-mentor')).revision, before.revision);
  assert.equal((await files.avatar('quality-mentor')).status, 'ready');
});
