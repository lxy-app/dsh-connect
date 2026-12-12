import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExpertCreationFiles, parseCreatedExpert } from '../src/lib/expert-creation-files.js';

const metadata = JSON.stringify({ name: 'quality-mentor', expertType: 'agent', displayName: '质量导师',
  description: '帮助审阅质量方案', profession: '质量顾问' });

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
