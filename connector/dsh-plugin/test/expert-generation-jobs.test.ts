import assert from 'node:assert/strict';
import test from 'node:test';
import { ExpertGenerationJobs, parseGeneration } from '../src/lib/expert-generation-jobs.js';

const pluginJson = JSON.stringify({ name: 'quality-mentor', expertType: 'agent', displayName: '质量导师',
  description: '帮助审阅质量方案', profession: '质量顾问' });
const output = `\`\`\`json\n${pluginJson}\n\`\`\`\n\n\`\`\`markdown\n# Role\nRespect the owner.\n\`\`\``;

function fixture(answer = output, reason = 'completed') {
  let creates = 0; let disposed = 0; let toolGuard = false;
  const selections: { provider: string; model: string; reasoningEffort?: string }[] = [];
  const jobs = new ExpertGenerationJobs({
    defaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    agents: { async create(options) {
      creates += 1;
      selections.push({ provider: options.agentOptions.provider, model: options.agentOptions.model,
        ...(options.agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: options.agentOptions.reasoningEffort }) });
      options.setup({ tools: { guard: () => { toolGuard = true; return () => {}; } } });
      return { agent: {
        followup(message) {
          assert.equal(message.content[0]?.type, 'text');
          assert.equal(message.content[0]?.text.includes('secret workspace file'), false);
        },
        async whenIdle() {}, cancel() {},
        session: { snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: answer }] } } },
          { type: 'turn/end', data: { reason: { kind: reason } } }] },
      }, async dispose() { disposed += 1; } };
    } },
  });
  return { jobs, selections, get creates() { return creates; }, get disposed() { return disposed; }, get toolGuard() { return toolGuard; } };
}

async function settled(jobs: ExpertGenerationJobs, jobId: string) {
  for (let i = 0; i < 10; i += 1) {
    const result = jobs.status('owner', jobId);
    if (result.status !== 'running') return result;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw Error('fake Agent did not settle');
}

test('AI generation creates one tool-guarded Agent and returns only a reviewed candidate', async () => {
  const f = fixture();
  const { jobId } = f.jobs.start('owner', 'request-123', 'Design a quality mentor');
  assert.deepEqual(f.jobs.start('owner', 'request-123', 'Design a quality mentor'), { jobId });
  const result = await settled(f.jobs, jobId);
  assert.equal(f.creates, 1);
  assert.equal(f.toolGuard, true);
  assert.equal(result.status, 'done');
  assert.equal(result.pluginJson, pluginJson);
  assert.equal(result.agentMd, '# Role\nRespect the owner.');
  assert.equal(f.disposed, 1);
  const selected = { provider: 'different', model: 'other-model', reasoningEffort: 'high' };
  const other = f.jobs.start('owner', 'request-other', 'Description', selected);
  assert.deepEqual(f.jobs.start('owner', 'request-other', 'Description', selected), other);
  assert.equal((await settled(f.jobs, other.jobId)).status, 'done');
  assert.equal(f.creates, 2);
  assert.deepEqual(f.selections, [{ provider: 'test', model: 'test-model' }, selected]);
  assert.throws(() => f.jobs.start('owner', 'request-123', 'Changed instructions'));
  assert.throws(() => f.jobs.status('other-owner', jobId));
});

test('same request after a Host restart never launches another Agent when its Session exists', async () => {
  let creates = 0;
  const jobs = new ExpertGenerationJobs({
    defaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    sessionExists: async () => true,
    agents: { async create() { creates += 1; throw Error('must not launch'); } },
  });
  const { jobId } = jobs.start('owner', 'request-789', 'Description');
  const result = await settled(jobs, jobId);
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'outcome_unknown');
  assert.equal(creates, 0);
});

test('incomplete or failed Agent output never becomes a candidate', async () => {
  for (const [answer, reason] of [[output, 'error'], ['no code fences', 'completed']]) {
    const f = fixture(answer, reason);
    const { jobId } = f.jobs.start('owner', 'request-456', 'Description');
    const result = await settled(f.jobs, jobId);
    assert.equal(result.status, 'failed');
    assert.equal(result.pluginJson, undefined);
  }
  assert.throws(() => parseGeneration(`\`\`\`json\n${pluginJson}\n\`\`\``));
});

test('generation reports safe internal diagnostics without leaking provider error text', async () => {
  const invalid = fixture('no code fences');
  const invalidJob = invalid.jobs.start('owner', 'request-safe', 'Description');
  const invalidResult = await settled(invalid.jobs, invalidJob.jobId);
  assert.equal(invalidResult.errorCode, 'invalid_response');
  assert.equal(invalidResult.errorMessage, 'Expert generation is incomplete');

  const invalidDraft = fixture(output.replace('quality-mentor', 'INVALID'));
  const invalidDraftJob = invalidDraft.jobs.start('owner', 'request-draft', 'Description');
  const invalidDraftResult = await settled(invalidDraft.jobs, invalidDraftJob.jobId);
  assert.equal(invalidDraftResult.errorCode, 'invalid_draft');
  assert.match(invalidDraftResult.errorMessage ?? '', /safe single-agent name/);

  const jobs = new ExpertGenerationJobs({
    defaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    agents: { async create() { throw Object.assign(new Error('provider rejected api_key=do-not-forward'), { code: 'invalid_request' }); } },
  });
  const failed = jobs.start('owner', 'request-secret', 'Description');
  const result = await settled(jobs, failed.jobId);
  assert.equal(result.errorCode, 'invalid_request');
  assert.equal(result.errorMessage, undefined);
  assert.equal(JSON.stringify(result).includes('do-not-forward'), false);

  const unavailable = new ExpertGenerationJobs({
    defaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    agents: { async create() { throw Object.assign(new Error('socket ended with api_key=do-not-forward'), { code: 'ECONNRESET' }); } },
  });
  const unavailableJob = unavailable.start('owner', 'request-service', 'Description');
  const unavailableResult = await settled(unavailable, unavailableJob.jobId);
  assert.equal(unavailableResult.errorCode, 'generation_failed');
  assert.equal(unavailableResult.errorMessage, undefined);
  assert.equal(JSON.stringify(unavailableResult).includes('do-not-forward'), false);
});

test('generation timeout cancels and disposes the selected model Agent', async () => {
  let cancelled = 0; let disposed = 0;
  const jobs = new ExpertGenerationJobs({
    defaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    agents: { async create() {
      return { agent: {
        followup() {}, whenIdle: () => new Promise<void>(() => {}), cancel() { cancelled += 1; },
        session: { snapshotEvents: () => [] },
      }, async dispose() { disposed += 1; } };
    } },
  }, 5);
  const { jobId } = jobs.start('owner', 'request-timeout', 'Description');
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  const result = jobs.status('owner', jobId);
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'timeout');
  assert.equal(result.errorMessage, 'Expert generation stopped before completion');
  assert.equal(cancelled, 1);
  assert.equal(disposed, 1);
});
