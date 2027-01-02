import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const shells = [
  ['mobile', (file: string) => new URL(`../features/home/${file}`, import.meta.url)],
  ['mobile-harmony', (file: string) => new URL(`../../../mobile-harmony/src/features/home/${file}`, import.meta.url)],
] as const;

function readHome(shell: (file: string) => URL, file: string): string {
  return readFileSync(shell(file), 'utf8');
}

test('both shells restore once per account and render only the intended tab destination', () => {
  for (const [name, shell] of shells) {
    const home = readHome(shell, 'home-screen.tsx');
    assert.ok(home.includes('const initialRestoreScopes = new Set<string>();'), name);
    const start = home.indexOf('const changeTab');
    const end = home.indexOf('const load =', start);
    const changeTab = home.slice(start, end);
    assert.match(changeTab, /setManualSessionBrowsing\(true\)/, name);
    assert.doesNotMatch(changeTab, /setManualSessionBrowsing\(false\)/, name);
    assert.match(home, /restorePending/, name);
    assert.match(home, /hasExplicitTab: params.tab !== undefined/, name);
  }
});

test('both shells use paged requests and virtualized cards instead of eager full-list rendering', () => {
  for (const [name, shell] of shells) {
    const home = readHome(shell, 'home-screen.tsx');
    assert.match(home, /limit: 50/, name);
    assert.match(home, /loadingMoreRef\.current \|\| fullLoadInFlightRef\.current/, name);
    assert.match(home, /loadAdditionalSessions/, name);
    assert.match(home, /30_000/, name);
    assert.match(home, /lastFullRefreshRef\.current > 0/, name);
    assert.match(home, /const requireAllSessions = useCallback/, name);
    assert.match(home, /sessionQuery|sessionStatusFilter/, name);
    if (name === 'mobile') assert.match(home, /!workspaceFilter && cacheScope && shouldPersistMobileHomeSnapshot/, name);
    if (name === 'mobile') assert.match(home, /!freshSessionLoad/, name);
    if (name === 'mobile') assert.match(home, /loadCompleteHomeSnapshot/, name);
    const sessions = readHome(shell, 'sessions-tab.tsx');
    assert.match(sessions, /FlatList/, name);
    assert.match(sessions, /initialNumToRender=\{12\}/, name);
    assert.match(sessions, /onRequireAll/, name);
    assert.doesNotMatch(sessions, /visible\.map\(/, name);
  }
});
