import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { newSessionPromptScrollOffset } from './new-session-keyboard-scroll';

const defaults = {
  promptTop: 600,
  promptHeight: 180,
  viewportHeight: 300,
  contentHeight: 1000,
  offsetY: 100,
};

test('a fully visible prompt does not move the new-session page', () => {
  assert.equal(newSessionPromptScrollOffset({ ...defaults, promptTop: 140, promptHeight: 100 }), null);
});

test('a prompt below the keyboard-reduced viewport scrolls the minimum distance to reveal its bottom', () => {
  assert.equal(newSessionPromptScrollOffset(defaults), 488);
});

test('a prompt above the viewport scrolls back to its top with breathing room', () => {
  assert.equal(newSessionPromptScrollOffset({
    ...defaults,
    promptTop: 80,
    promptHeight: 100,
    offsetY: 300,
  }), 72);
});

test('a prompt taller than the viewport keeps a stable filled viewport and reveals the growing bottom', () => {
  const tall = { ...defaults, promptTop: 200, promptHeight: 400 };
  assert.equal(newSessionPromptScrollOffset({ ...tall, offsetY: 220 }), null);
  assert.equal(newSessionPromptScrollOffset({ ...tall, offsetY: 0 }), 308);
  assert.equal(newSessionPromptScrollOffset({ ...tall, promptHeight: 460, offsetY: 308 }), null);
  assert.equal(newSessionPromptScrollOffset({ ...tall, promptHeight: 460, offsetY: 308, preferBottom: true }), 368);
});

test('scroll targets stay inside the available content and tolerate bounce offsets', () => {
  assert.equal(newSessionPromptScrollOffset({
    ...defaults,
    promptTop: 850,
    offsetY: 600,
  }), 700);
  assert.equal(newSessionPromptScrollOffset({
    ...defaults,
    promptTop: 20,
    promptHeight: 80,
    offsetY: -20,
  }), null);
});

test('incomplete or invalid native measurements never request a scroll', () => {
  for (const override of [
    { promptTop: Number.NaN },
    { promptHeight: 0 },
    { viewportHeight: 0 },
    { contentHeight: 0 },
  ]) {
    assert.equal(newSessionPromptScrollOffset({ ...defaults, ...override }), null);
  }
});

test('the new-session screen wires keyboard, focus and layout changes to the bounded scroll calculation', () => {
  const source = readFileSync(new URL('../features/session/new-session-screen.tsx', import.meta.url), 'utf8');
  assert.match(source, /Platform\.OS !== 'ios' \|\| !promptFocusedRef\.current \|\| !Keyboard\.isVisible\(\)/);
  assert.match(source, /Keyboard\.addListener\('keyboardDidShow', \(\) => revealPrompt\(\)\)/);
  assert.match(source, /<ScrollView[\s\S]*?ref=\{scrollRef\}/);
  assert.match(source, /onContentSizeChange=\{[\s\S]*?revealPrompt\(true\)/);
  assert.match(source, /onLayout=\{\(event\) => \{[\s\S]*?viewportHeight = event\.nativeEvent\.layout\.height[\s\S]*?revealPrompt\(\)/);
  assert.match(source, /onBlur=\{\(\) => \{[\s\S]*?promptFocusedRef\.current = false/);
  assert.match(source, /onFocus=\{\(\) => \{[\s\S]*?promptFocusedRef\.current = true[\s\S]*?revealPrompt\(\)/);
  assert.doesNotMatch(source, /automaticallyAdjustKeyboardInsets/);
});
