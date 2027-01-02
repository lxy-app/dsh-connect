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

test('only explicit device browsing opens search and honors device scope', () => {
  for (const [name, shell] of shells) {
    const home = readHome(shell, 'home-screen.tsx');
    assert.match(home, /onOpenSessions=\{\(deviceId\) => \{/, name);
    assert.match(home, /setWorkspaceFilter\(\{\s+deviceId,/, name);
    assert.match(home, /onClearFilter=.*[\s\S]*setWorkspaceFilter\(null\)/, name);
    assert.match(home, /browsing && tab === 'devices'/, name);
    assert.doesNotMatch(home, /setTab\('sessions'\)/, name);
    const sessions = readHome(shell, 'sessions-tab.tsx');
    assert.match(sessions, /matchesMobileSessionFilter\(session, workspaceFilter\)/, name);
  }
});

test('both shells expose guarded new-session actions and owned/shared empty states', () => {
  for (const [name, shell] of shells) {
    const home = readHome(shell, 'home-screen.tsx');
    assert.match(home, /router\.replace\(\{ pathname: '\/new-session', params: target \}\)/, name);
    const sessions = readHome(shell, 'sessions-tab.tsx');
    assert.equal((sessions.match(/label="新建会话"/g) ?? []).length, 2, name);
    assert.match(sessions, /actionLabel="新建会话"/, name);
    assert.match(sessions, /actionDisabled=\{!newSessionAction\.enabled\}/, name);
    assert.match(sessions, /newSessionAction\.disabledReason/, name);
    const devices = readHome(shell, 'devices-tab.tsx');
    assert.match(devices, /我的设备/, name);
    assert.match(devices, /共享设备/, name);
    assert.match(devices, /disabled=\{!hasVisibleWorkspaces\}/, name);
    assert.match(devices, /Web 端恢复至少一个空间的可见性/, name);
    assert.match(devices, /无需联系管理员/, name);
  }
});
