import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

test('home hydrates before revalidation and persists only complete snapshots', () => {
  const home = source('../features/home/home-screen.tsx');
  assert.match(home, /mobileCache\.readHome\(cacheScope\)/);
  assert.match(home, /if \(cacheReady\) void load\('silent'\)/);
  assert.match(home, /result\.overview\.status === 'fulfilled' && result\.ownedDevices\.status === 'fulfilled' && result\.sessions\.status === 'fulfilled'/);
  assert.match(home, /mobileCache\.writeHome\(cacheScope/);
});

test('chat renders cached messages first and clears revoked transcript data', () => {
  const chat = source('../features/session/chat-screen.tsx');
  assert.match(chat, /mobileCache\.readTranscript\(cacheScope/);
  assert.match(chat, /const syncActive = screenFocused && appActive && cacheReady/);
  assert.match(chat, /mobileCache\.writeTranscript\(cacheScope, \{ \.\.\.next, messages: incomingMessages \}, nextSyncCursor, \{/);
  assert.match(chat, /readSessionSyncLatest\(/);
  assert.match(chat, /parseMobileSessionSyncCursor\(syncCursorRef\.current\)/);
  assert.match(chat, /syncUnsupportedRef\.current = true/);
  assert.match(chat, /mobileCache\.clearTranscript\(cacheScope/);
  assert.match(chat, /transcriptRef\.current = historyTranscript/);
  assert.match(chat, /accountGeneration: cacheGeneration/);
  assert.match(chat, /replace: resetProjection/);
});

test('credential lifecycle clears only the matching account cache', () => {
  const provider = source('../providers/mobile-session-provider.tsx');
  assert.match(provider, /mobileCache\.clearAccount\(mobileAccountScope\(session\), generation\)/);
  assert.match(provider, /bestEffortClearLocalData\(previous, generation\)/);
  assert.match(provider, /bestEffortClearLocalData\(invalidated, generation\)/);
});

test('Harmony keeps the storage adapter boundary without importing the native cache', () => {
  const chat = source('../../../mobile-harmony/src/features/session/chat-screen.tsx');
  assert.doesNotMatch(chat, /@\/lib\/mobile-cache|expo-sqlite/);
});
