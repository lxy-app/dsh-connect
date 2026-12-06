import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { apply } from '../src/index.js';
import type { HostContext, SessionController, SessionFollowFrame, WebRoute } from '../src/host-api.js';

const metadata = JSON.stringify({ name: 'quality-mentor', expertType: 'agent', displayName: '质量导师',
  description: '审阅方案', profession: '质量顾问' });

function controller(): SessionController {
  return { async list() { return { items: [] }; }, async create() { return { sessionId: 'unused' }; },
    async events() { return { cursor: 0, records: [], hasMore: false }; },
    async prompt() { return { accepted: true }; }, async modelCatalog() { return { default: { provider: 'test', model: 'test' },
      routableProviders: [], groups: [], failures: [] }; }, async projections() { return null; },
    async resolveAgent() { return { error: { code: 'session/not-found', message: 'not found' } }; },
    cancel() { return { accepted: true }; }, async *follow(): AsyncGenerator<SessionFollowFrame, void, unknown> {},
  };
}

async function invoke(route: WebRoute, endpoint: string, payload: unknown, principal: 'owner' | 'remote'): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }> {
  const req = Object.assign(Readable.from([JSON.stringify({ type: 'client-request', rpcId: 'rpc-one', method: endpoint, payload })]),
    { method: 'POST', url: `/dsh-connect/${endpoint}`, headers: { 'content-type': 'application/json' }, aborted: false,
      principal }) as unknown as IncomingMessage;
  let body = '';
  const res = { writeHead() {}, end(value?: string) { body = value ?? ''; } } as unknown as ServerResponse;
  await route.handler(req, res);
  return (JSON.parse(body) as { result: { ok: boolean; value?: unknown; error?: { code: string } } }).result;
}

test('new AI expert RPC is Owner-only, strict and isolated from legacy installation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsc-creation-rpc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previousHome = process.env.DSH_HOME;
  const previousState = process.env.DSH_CONNECT_STATE_FILE;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousState === undefined) delete process.env.DSH_CONNECT_STATE_FILE;
    else process.env.DSH_CONNECT_STATE_FILE = previousState;
  });
  process.env.DSH_HOME = root;
  process.env.DSH_CONNECT_STATE_FILE = join(root, 'connector.json');
  let route: WebRoute | undefined;
  const ctx: HostContext = {
    sessionController: controller(),
    llm: { listProviders: () => [], async listModels() { return []; }, async resolveCallConfig() { return {}; } },
    workspaceRegistry: { list: () => [] },
    connection: { admit(req) { return { peer: { principal: { kind: (req as unknown as { principal: string }).principal } } }; } },
    webServer: { register(value) { route = value; return () => {}; } },
    provide() {}, effect() {}, logger: { warn() {} },
  };
  apply(ctx);
  assert.ok(route);
  const payload = { pluginJson: metadata, agentMd: '# Role' };
  const rejected = await invoke(route, 'expert.creation.save', payload, 'remote');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error?.code, 'remote-access/denied');
  const invalid = await invoke(route, 'expert.creation.save', { ...payload, install: true }, 'owner');
  assert.equal(invalid.ok, false);
  const saved = await invoke(route, 'expert.creation.save', payload, 'owner');
  assert.equal(saved.ok, true);
  assert.equal((saved.value as { name: string }).name, 'quality-mentor');
  const listed = await invoke(route, 'expert.creation.list', {}, 'owner');
  assert.equal((listed.value as { items: unknown[] }).items.length, 1);
  const role = await readFile(join(root, 'dsh-connect', 'generated-experts', 'quality-mentor', 'agents', 'agent.md'), 'utf8');
  assert.equal(role, '# Role');
  const large = await invoke(route, 'expert.creation.save', {
    pluginJson: metadata.replace('quality-mentor', 'long-mentor'),
    agentMd: '# ' + 'a'.repeat(64 * 1024 - 2),
  }, 'owner');
  assert.equal(large.ok, true, 'a valid 64 KiB role must fit its Owner RPC envelope');
  for (const endpoint of ['expert.draft.upsert', 'expert.personal.save', 'expert.draft.prepare',
    'expert.submission.submit', 'expert.catalog.list', 'expert.catalog.install', 'expert.local.list',
    'expert.session.prompt'] as const) {
    const result = await invoke(route, endpoint, {}, 'owner');
    assert.equal(result.ok, false, `${endpoint} must not reach legacy storage or Server`);
    assert.equal(result.error?.code, 'method_not_supported');
    const unauthorized = await invoke(route, endpoint, {}, 'remote');
    assert.equal(unauthorized.error?.code, 'remote-access/denied');
  }
  const detail = await invoke(route, 'expert.creation.get', { name: 'quality-mentor' }, 'owner');
  assert.equal((detail.value as { agentMd: string }).agentMd, '# Role');
});
