import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const screens = [
  '../features/session/chat-screen.tsx',
  '../../../mobile-harmony/src/features/session/chat-screen.tsx',
] as const;

test('both chat screens debounce background failures instead of immediately blaming the desktop', () => {
  for (const path of screens) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /recordSessionSyncFailure\(syncStateRef\.current, cause, Date\.now\(\)\)/, path);
    assert.match(source, /setDeviceOnline\(nextSyncState\.connectorLikelyOffline \? false : undefined\)/, path);
    assert.match(source, /if \(mode !== 'silent'(?: \|\| accessRevoked)?\) setError\(describeMobileApiError\(cause\)\)/, path);
    assert.match(source, /syncState\.showBanner/, path);
    assert.doesNotMatch(source, /setDeviceOnline\(cause instanceof MobileApiError/, path);
  }
});

test('both chat screens tie polling and streaming to foreground visibility', () => {
  for (const path of screens) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /AppState\.addEventListener\('change'/, path);
    assert.match(source, /const syncActive = screenFocused && appActive/, path);
    assert.match(source, /shouldOpenSessionStream\(syncActive, Boolean\(session && sessionId && deviceId && workspaceId\)\)/, path);
    assert.match(source, /sessionPollIntervalMs\(\{ syncActive, streamConnected, awaitingReply \}\)/, path);
    assert.match(source, /if \(pollInterval === null\) return/, path);
  }
});
