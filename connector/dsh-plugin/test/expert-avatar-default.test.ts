import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultExpertAvatar } from '../src/lib/expert-avatar-default.js';

function linearChannel(color: string, start: number): number {
  const channel = Number.parseInt(color.slice(start, start + 2), 16) / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: string): number {
  return 0.2126 * linearChannel(color, 1)
    + 0.7152 * linearChannel(color, 3)
    + 0.0722 * linearChannel(color, 5);
}

function contrastRatio(backgroundColor: string, foregroundColor: string): number {
  const background = relativeLuminance(backgroundColor);
  const foreground = relativeLuminance(foregroundColor);
  return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
}

test('Chinese display names use their first Unicode letter with default metadata', () => {
  const avatar = defaultExpertAvatar('expert-chinese', '小深助手');
  assert.equal(avatar.text, '小');
  assert.equal(avatar.source, 'default');
  assert.equal(avatar.genderPresentation, 'unspecified');
  assert.match(avatar.revision, /^default-1-[0-9a-f]{8,}$/);
});

test('English lowercase display names are uppercased', () => {
  assert.equal(defaultExpertAvatar('expert-english', 'alice').text, 'A');
  assert.equal(defaultExpertAvatar('expert-english', 'bob the builder').text, 'B');
});

test('leading punctuation, symbols and whitespace are skipped', () => {
  assert.equal(defaultExpertAvatar('expert-punctuation', ' \t\n…—“alice”').text, 'A');
  assert.equal(defaultExpertAvatar('expert-number', '  🚀… 42nd').text, '4');
  assert.equal(defaultExpertAvatar('expert-combining-mark', '\u0301éclair').text, 'É');
});

test('emoji-only, punctuation-only and blank display names use geometric fallback text', () => {
  for (const displayName of ['🚀✨', ' \t—…! ', '', '   ', '💡…']) {
    const avatar = defaultExpertAvatar('expert-fallback', displayName);
    assert.equal(avatar.text, '●');
    assert.doesNotMatch(avatar.text, /\p{Emoji}/u);
  }
});

test('identical inputs are stable and revisions are deterministic lowercase hex', () => {
  const first = defaultExpertAvatar('expert-stable', 'alice');
  for (let index = 0; index < 20; index += 1) {
    assert.deepEqual(defaultExpertAvatar('expert-stable', 'alice'), first);
  }
  assert.match(first.revision, /^default-1-[0-9a-f]{8,}$/);
});

test('name alone selects stable colors across display name changes', () => {
  const original = defaultExpertAvatar('expert-fixed-name', 'Alice');
  for (const displayName of ['Bob', '小深', '🚀', 'Alice']) {
    const avatar = defaultExpertAvatar('expert-fixed-name', displayName);
    assert.equal(avatar.backgroundColor, original.backgroundColor);
    assert.equal(avatar.foregroundColor, original.foregroundColor);
  }
});

test('display name changes revision even when avatar text and colors stay unchanged', () => {
  const alice = defaultExpertAvatar('expert-revision', 'alice');
  const alicia = defaultExpertAvatar('expert-revision', 'alicia');
  assert.equal(alicia.text, alice.text);
  assert.equal(alicia.backgroundColor, alice.backgroundColor);
  assert.equal(alicia.foregroundColor, alice.foregroundColor);
  assert.notEqual(alicia.revision, alice.revision);
});

test('different names have reasonable variation and every observed palette pair is high contrast', () => {
  const avatars = Array.from({ length: 64 }, (_, index) => defaultExpertAvatar(`expert-${index}`, 'Alice'));
  const colorPairs = new Map<string, { backgroundColor: string; foregroundColor: string }>();
  for (const avatar of avatars) {
    colorPairs.set(`${avatar.backgroundColor}/${avatar.foregroundColor}`, avatar);
  }

  assert.ok(colorPairs.size >= 8, `expected at least 8 palette pairs, received ${colorPairs.size}`);
  assert.equal(new Set(avatars.map((avatar) => avatar.revision)).size, avatars.length);
  for (const colors of colorPairs.values()) {
    assert.ok(relativeLuminance(colors.backgroundColor) > relativeLuminance(colors.foregroundColor));
    assert.ok(contrastRatio(colors.backgroundColor, colors.foregroundColor) >= 4.5,
      `insufficient contrast for ${colors.backgroundColor}/${colors.foregroundColor}`);
  }
});
