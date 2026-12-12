import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GeneratedExpertPresentation,
  leadingGeneratedExpertToken,
} from '../src/lib/generated-expert-presentation.js';

const command = `/dshc-expert-quality-mentor-${'a'.repeat(12)}`;

test('generated expert display rule matches only one complete leading token', () => {
  assert.deepEqual(leadingGeneratedExpertToken(`${command} 请审阅`), {
    command, name: 'quality-mentor', revision: 'a'.repeat(12),
  });
  for (const text of [
    `正文 ${command}`,
    ` ${command} 正文`,
    '/dshc-expert-invalid 正文',
    `${command}x 正文`,
    `/dshc-expert-quality-mentor-${'a'.repeat(11)} 正文`,
    `/dshc-expert-${'a'.repeat(65)}-${'a'.repeat(12)} 正文`,
  ]) assert.equal(leadingGeneratedExpertToken(text), undefined, text);
});

test('presentation cache deduplicates reads, marks old revisions and invalidates edits', async () => {
  let revision = 'a'.repeat(64);
  let reads = 0;
  let changed = () => {};
  const presentation = new GeneratedExpertPresentation({
    async presentation(name) {
      reads += 1;
      assert.equal(name, 'quality-mentor');
      return { displayName: '质量导师', revision };
    },
    subscribe(listener) { changed = listener; return () => { changed = () => {}; }; },
  });

  assert.deepEqual(await Promise.all([
    presentation.display('quality-mentor', 'a'.repeat(12)),
    presentation.display('quality-mentor', 'a'.repeat(12)),
  ]), [
    { status: 'ready', displayName: '质量导师' },
    { status: 'ready', displayName: '质量导师' },
  ]);
  assert.equal(reads, 1);

  revision = 'b'.repeat(64);
  changed();
  assert.deepEqual(await presentation.display('quality-mentor', 'a'.repeat(12)),
    { status: 'updated', displayName: '质量导师' });
  assert.equal(reads, 2);
  assert.deepEqual(await presentation.project(`${command} 原文`), {
    command, status: 'updated', displayName: '质量导师',
  });
  assert.equal(reads, 2);
  presentation.dispose();
});

test('deleted or unreadable experts fail to an unavailable display without altering text', async () => {
  let reads = 0;
  const presentation = new GeneratedExpertPresentation({
    async presentation() { reads += 1; throw new Error('missing'); },
    subscribe() { return () => {}; },
  });
  const text = `${command} 原文`;
  assert.deepEqual(await presentation.project(text), { command, status: 'unavailable' });
  assert.deepEqual(await presentation.project(text), { command, status: 'unavailable' });
  assert.equal(text, `${command} 原文`);
  assert.equal(reads, 1);
  assert.equal(await presentation.project(`正文 ${command}`), undefined);
  assert.equal(reads, 1);
  presentation.dispose();
});
