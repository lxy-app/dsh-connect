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

function controller(catalogFailure: () => unknown = () => undefined, defaultAvailable: () => boolean = () => true): SessionController {
  return { async list() { return { items: [] }; }, async create() { return { sessionId: 'unused' }; },
    async events() { return { cursor: 0, records: [], hasMore: false }; },
    async prompt() { return { accepted: true }; }, async modelCatalog() {
      const failure = catalogFailure();
      if (failure) throw failure;
      return { default: { provider: 'test', model: 'test-model', reasoningEffort: 'high' },
        routableProviders: ['test'], groups: [{ id: 'test', name: 'Test provider', models: [
          ...(defaultAvailable() ? [{ id: 'test-model', name: 'Test model' }] : []),
          { id: 'other-model', name: 'Other model' },
        ] }], failures: [{ id: 'broken', name: 'Broken provider', message: 'secret provider detail' }] };
    }, async projections() { return null; },
    async resolveAgent() { return { error: { code: 'session/not-found', message: 'not found' } }; },
    cancel() { return { accepted: true }; }, async *follow(): AsyncGenerator<SessionFollowFrame, void, unknown> {},
  };
}

async function invoke(route: WebRoute, endpoint: string, payload: unknown, principal: 'owner' | 'remote'): Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string } }> {
  const req = Object.assign(Readable.from([JSON.stringify({ type: 'client-request', rpcId: 'rpc-one', method: endpoint, payload })]),
    { method: 'POST', url: `/dsh-connect/${endpoint}`, headers: { 'content-type': 'application/json' }, aborted: false,
      principal }) as unknown as IncomingMessage;
  let body = '';
  const res = { writeHead() {}, end(value?: string) { body = value ?? ''; } } as unknown as ServerResponse;
  await route.handler(req, res);
  return (JSON.parse(body) as { result: { ok: boolean; value?: unknown; error?: { code: string; message: string } } }).result;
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
  let catalogFailure: unknown;
  let defaultAvailable = true;
  const warnings: string[] = [];
  const selections: { provider: string; model: string; reasoningEffort?: string }[] = [];
  const ctx: HostContext = {
    sessionController: controller(() => catalogFailure, () => defaultAvailable),
    llm: { listProviders: () => [], async listModels() { return []; }, async resolveCallConfig() { return {}; } },
    workspaceRegistry: { list: () => [] },
    connection: { admit(req) { return { peer: { principal: { kind: (req as unknown as { principal: string }).principal } } }; } },
    webServer: { register(value) { route = value; return () => {}; } },
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'test-model', reasoningEffort: 'high' }) };
      if (name !== 'agents') return undefined;
      return { async create(options: { agentOptions: { provider: string; model: string; reasoningEffort?: string };
        setup: (context: { tools: { guard(block: () => string): () => void } }) => void }) {
        selections.push({ provider: options.agentOptions.provider, model: options.agentOptions.model,
          ...(options.agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: options.agentOptions.reasoningEffort }) });
        options.setup({ tools: { guard: () => () => {} } });
        return { agent: { followup() {}, async whenIdle() {}, cancel() {}, session: { snapshotEvents: () => [
          { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `\`\`\`json\n${metadata}\n\`\`\`\n\`\`\`markdown\n# Role\n\`\`\`` }] } } },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ] } }, async dispose() {} };
      } };
    },
    provide() {}, effect() {}, logger: { warn(message) { warnings.push(String(message)); } },
  };
  apply(ctx);
  assert.ok(route);
  const modelCatalog = await invoke(route, 'expert.creation.model', {}, 'owner');
  assert.equal(modelCatalog.ok, true);
  assert.deepEqual(modelCatalog.value, {
    default: { provider: 'test', model: 'test-model', reasoningEffort: 'high' },
    options: [
      { provider: 'test', providerName: 'Test provider', model: 'test-model', modelName: 'Test model', available: true },
      { provider: 'test', providerName: 'Test provider', model: 'other-model', modelName: 'Other model', available: true },
    ],
    unavailableProviders: [{ id: 'broken', name: 'Broken provider' }],
  });
  assert.equal(JSON.stringify(modelCatalog).includes('secret provider detail'), false);
  defaultAvailable = false;
  const fallbackCatalog = await invoke(route, 'expert.creation.model', {}, 'owner');
  assert.deepEqual((fallbackCatalog.value as { options: unknown[] }).options[0], {
    provider: 'test', providerName: 'test', model: 'test-model', modelName: 'test-model', available: false,
  });
  defaultAvailable = true;

  catalogFailure = Object.assign(new Error('model catalog exposed api_key=do-not-forward'), { code: 'invalid_request' });
  const failedCatalog = await invoke(route, 'expert.creation.model', {}, 'owner');
  assert.equal(failedCatalog.ok, false);
  assert.equal(failedCatalog.error?.code, 'model_unavailable');
  const failedStart = await invoke(route, 'expert.creation.start', {
    requestId: 'request-catalog', description: 'Design a quality mentor', provider: 'test', model: 'test-model',
  }, 'owner');
  assert.equal(failedStart.ok, false);
  assert.equal(failedStart.error?.code, 'model_unavailable');
  assert.equal(JSON.stringify([failedCatalog, failedStart, warnings]).includes('do-not-forward'), false);
  catalogFailure = undefined;

  const invalidDescription = await invoke(route, 'expert.creation.start', {
    requestId: 'request-invalid', description: '', provider: 'test', model: 'test-model',
  }, 'owner');
  assert.equal(invalidDescription.ok, false);
  assert.equal(invalidDescription.error?.code, 'invalid_request');
  const unavailable = await invoke(route, 'expert.creation.start', {
    requestId: 'request-123', description: 'Design a quality mentor', provider: 'test', model: 'missing-model',
  }, 'owner');
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error?.code, 'model_unavailable');
  for (const [requestId, provider, model] of [
    ['request-other', 'test', 'other-model'], ['request-default', 'test', 'test-model'],
  ] as const) {
    const started = await invoke(route, 'expert.creation.start', {
      requestId, description: 'Design a quality mentor', provider, model,
    }, 'owner');
    assert.equal(started.ok, true);
    const jobId = (started.value as { jobId: string }).jobId;
    let done = false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const status = await invoke(route, 'expert.creation.status', { jobId }, 'owner');
      if ((status.value as { status: string }).status !== 'running') {
        assert.equal((status.value as { status: string }).status, 'done');
        done = true;
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(done, true, 'generation RPC must settle');
  }
  assert.deepEqual(selections, [{ provider: 'test', model: 'other-model' },
    { provider: 'test', model: 'test-model', reasoningEffort: 'high' }]);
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
