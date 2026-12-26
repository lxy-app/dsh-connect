import assert from 'node:assert/strict';
import test from 'node:test';
import { listLocalAssets } from '../src/lib/asset-inventory.js';
import { fixtureWorkspace, fixtureWorkspaceRegistry } from './workspace-fixture.js';

function context(services: Record<string, unknown> = {}) {
  return {
    workspaceRegistry: fixtureWorkspaceRegistry([
      fixtureWorkspace({ id: 'ws-1', title: 'One', path: '/test/workspace' }),
    ]),
    get: (name: string): unknown => services[name],
  };
}

test('Owner inventory is passive, bounded and never exports paths or MCP errors', async () => {
  let skillCwd = '';
  const inventory = await listLocalAssets(context({
    skills: { async snapshot({ cwd }: { cwd: string }) {
      skillCwd = cwd;
      return { complete: true, skills: [{ name: 'my-skill', source: 'project-dsh', provider: 'filesystem', path: '/private/SKILL.md' }] };
    } },
    mcpManager: { list() { return [{ name: 'my-mcp', configured: true,
      status: { state: 'reconnecting', lastError: 'secret token' }, endpoint: 'https://secret' }]; } },
  }), 'ws-1', new AbortController().signal);
  assert.equal(skillCwd, '/test/workspace');
  assert.deepEqual(inventory.discovery, { skills: 'complete-global-only', mcp: 'global-only' });
  assert.deepEqual(inventory.items.map((item) => item.kind), ['skill', 'mcp']);
  assert.equal(inventory.items[0]?.state, 'discovered');
  assert.equal(inventory.items[1]?.state, 'reconnecting');
  assert.doesNotMatch(JSON.stringify(inventory), /\/private\/SKILL|secret token|https:\/\/secret/);
});

test('Inventory caps its Owner response and never reports an incomplete registry as empty installation', async () => {
  const inventory = await listLocalAssets(context({
    skills: { async snapshot() { return { complete: false,
      skills: Array.from({ length: 205 }, (_, index) => ({ name: `skill-${index}`, source: 'user-dsh', provider: 'filesystem' })) }; } },
    mcpManager: { list() { return []; } },
  }), 'ws-1', new AbortController().signal);
  assert.equal(inventory.items.length, 200);
  assert.equal(inventory.truncated, true);
  assert.equal(inventory.discovery.skills, 'incomplete-global-only');
});

test('Inventory rejects unknown workspaces and reports unavailable sources without inventing ready status', async () => {
  await assert.rejects(() => listLocalAssets(context(), 'unknown', new AbortController().signal));
  const inventory = await listLocalAssets(context({ skills: { async snapshot() { throw Error('private data'); } } }),
    'ws-1', new AbortController().signal);
  assert.deepEqual(inventory.items, []);
  assert.deepEqual(inventory.discovery, { skills: 'unavailable', mcp: 'unavailable' });
});
