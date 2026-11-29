import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const screens = [
  ['iOS/Android', new URL('../features/session/chat-screen.tsx', import.meta.url)],
  ['Harmony', new URL('../../../mobile-harmony/src/features/session/chat-screen.tsx', import.meta.url)],
] as const;

for (const [platform, path] of screens) {
  test(`${platform} presents compact pending entry instead of a tall in-chat form`, async () => {
    const source = await readFile(path, 'utf8');
    const approval = source.split('<SessionInteractionLayer')[1]?.split('{canPrompt ? (')[0];
    assert.ok(approval, 'pending entry must precede the composer');
    assert.match(approval, /sessionKey=\{playbackScope\}/);
    assert.match(approval, /interactions=\{sessionInteractions\}/);
    assert.match(approval, /feedback=\{feedback\}/);
    assert.match(approval, /busyId=\{busyId\}/);
    assert.match(approval, /onDecision=\{decide\}/);
    assert.doesNotMatch(approval, /<InteractionCard|<ScrollView/);
    assert.doesNotMatch(source, /interactionsViewport: \{/);
  });
}

test('Harmony pending entry preserves Pad sheet width and keyboard behavior', async () => {
  const source = await readFile(screens[1][1], 'utf8');
  const approval = source.split('<SessionInteractionLayer')[1]?.split('{canPrompt ? (')[0];
  assert.match(approval ?? '', /keyboardBehavior="padding"/);
  assert.match(approval ?? '', /expanded=\{layout\.isExpanded\}/);
  assert.match(approval ?? '', /sheetMaxWidth=\{layout\.sheetMaxWidth\}/);
});

test('iOS/Android pending entry uses existing bounded keyboard inset', async () => {
  const source = await readFile(screens[0][1], 'utf8');
  const approval = source.split('<SessionInteractionLayer')[1]?.split('{canPrompt ? (')[0];
  assert.match(approval ?? '', /keyboardInset=\{Platform\.OS === 'ios' \? keyboard\.height : 0\}/);
  assert.match(approval ?? '', /keyboardBehavior=\{Platform\.OS === 'ios' \? undefined : 'height'\}/);
});
