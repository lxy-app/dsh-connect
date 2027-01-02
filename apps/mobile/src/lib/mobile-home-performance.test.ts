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

test('tab switches keep the live chat or new-session tree and pause hidden synchronization', () => {
  for (const [name, shell] of shells) {
    const home = readHome(shell, 'home-screen.tsx');
    assert.match(home, /other \? \{ display: 'none' \} : styles.page\}>\{children\}/, name);
    assert.match(home, /router\.setParams\(\{ tab: next \}\)/, name);
    assert.doesNotMatch(home, /sessions\[0\]|restorePending|initialRestoreScopes/, name);
    const entry = readHome(shell, '../../app/index.tsx');
    assert.match(entry, /restoreSessionSelection/, name);
    assert.match(entry, /else router\.replace\(\{ pathname: '\/new-session'/, name);
    const chat = readHome(shell, '../session/chat-screen.tsx');
    assert.match(chat, /setScreenFocused\(tabActive\)/, name);
    assert.match(chat, /presetState=\{presetState\}/, name);
    assert.doesNotMatch(chat, /AgentPresetBadge/, name);
    const options = readHome(shell, '../session/more-options-sheet.tsx');
    assert.match(options, /会话模式<\/Text>[\s\S]*<AgentPresetBadge/, name);
    const create = readHome(shell, '../session/new-session-screen.tsx');
    for (const feature of ['NewSessionHeader', 'NewSessionIntro', 'NewSessionTarget', 'SessionDrawer', 'FirstPromptButton', 'TabBar']) {
      assert.ok(create.includes('<' + feature), name + ' ' + feature);
    }
    assert.doesNotMatch(create, /router\.back\(\)/, name);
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
    assert.match(home, /filtersPending=\{sessionListRequestKey !== sessionRequestKey\}/, name);
    if (name === 'mobile') assert.match(home, /browsing && generation === fullLoadGenerationRef\.current && !workspaceFilter && !sessionQuery\.trim\(\) && sessionStatusFilter === 'all' && cacheScope && shouldPersistMobileHomeSnapshot/, name);
    assert.match(home, /browsing \? authorized.*getMobileSessions/, name);
    if (name === 'mobile') assert.match(home, /loadCompleteHomeSnapshot/, name);
    const sessions = readHome(shell, 'sessions-tab.tsx');
    assert.match(sessions, /FlatList/, name);
    assert.match(sessions, /initialNumToRender=\{12\}/, name);
    assert.match(sessions, /onRequireAll/, name);
    assert.doesNotMatch(sessions, /visible\.map\(/, name);
  }
});
