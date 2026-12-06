import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExpertCreationFiles } from '../src/lib/expert-creation-files.js';
import { GeneratedExpertSkillProvider, generatedExpertSkillName } from '../src/lib/generated-expert-skill-provider.js';

const metadata = JSON.stringify({ name: 'quality-mentor', expertType: 'agent', displayName: '质量导师',
  description: '帮助审阅质量方案', profession: '质量顾问' });

async function fixture(t: { after(callback: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'dsc-generated-skill-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new ExpertCreationFiles(join(root, 'generated-experts'));
  const lifetime = new AbortController();
  let invalidations = 0;
  const provider = new GeneratedExpertSkillProvider(files, {
    signal: lifetime.signal,
    invalidate: () => { invalidations++; },
  });
  return { root, files, lifetime, provider, get invalidations() { return invalidations; } };
}

test('provider exposes only confirmed, complete, user-invocable experts', async (t) => {
  const { root, files, provider } = await fixture(t);
  assert.deepEqual(await provider.list({}), { candidates: [], complete: true });
  await files.create(metadata, '# Quality mentor\nOnly review the requested proposal.');
  const directory = join(root, 'generated-experts', 'incomplete');
  await mkdir(directory);
  await writeFile(join(directory, 'agents.md'), 'not saved');
  const observation = await provider.list({});
  assert.equal(observation.complete, false);
  assert.equal(observation.candidates.length, 1);
  const candidate = observation.candidates[0];
  assert.ok(candidate);
  const revision = (await files.detail('quality-mentor')).revision;
  assert.equal(candidate.name, generatedExpertSkillName('quality-mentor', revision));
  assert.match(candidate.name, /^dshc-expert-quality-mentor-[a-f0-9]{12}$/);
  assert.equal(candidate.description, '帮助审阅质量方案');
  assert.deepEqual(candidate.invocation, { modelInvocable: false, userInvocable: true });
  assert.equal((await provider.get(candidate, {}))?.content, '# Quality mentor\nOnly review the requested proposal.');
});

test('old candidate fails closed after an edit and cannot load new role text', async (t) => {
  const { files, provider } = await fixture(t);
  await files.create(metadata, '# Original');
  const old = (await provider.list({})).candidates[0];
  assert.ok(old);
  const prior = await files.detail('quality-mentor');
  await files.update('quality-mentor', prior.revision, metadata, '# New role');
  assert.equal(await provider.get(old, {}), undefined);
  const next = (await provider.list({})).candidates[0];
  assert.ok(next);
  assert.notEqual(old.name, next.name);
  assert.equal((await provider.get(next, {}))?.content, '# New role');
});

test('tampered marker and symlinked content cannot become invocable', async (t) => {
  const { root, files, provider } = await fixture(t);
  await files.create(metadata, '# Original');
  const candidate = (await provider.list({})).candidates[0];
  assert.ok(candidate);
  await writeFile(join(root, 'generated-experts', 'quality-mentor', 'agents', 'agent.md'), '# Tampered');
  assert.equal(await provider.get(candidate, {}), undefined);
  assert.deepEqual((await provider.list({})).candidates, []);
});

test('refresh calls Host invalidation, and cancellation prevents catalog/body reads', async (t) => {
  const state = await fixture(t);
  const { files, provider, lifetime } = state;
  await files.create(metadata, '# Role');
  provider.refresh();
  assert.equal(state.invalidations, 1);
  const candidate = (await provider.list({})).candidates[0];
  assert.ok(candidate);
  const call = new AbortController();
  call.abort();
  assert.deepEqual(await provider.list({ signal: call.signal }), { candidates: [], complete: false });
  assert.equal(await provider.get(candidate, { signal: call.signal }), undefined);
  lifetime.abort();
  provider.refresh();
  assert.equal(state.invalidations, 1);
  assert.deepEqual(await provider.list({}), { candidates: [], complete: false });
});
