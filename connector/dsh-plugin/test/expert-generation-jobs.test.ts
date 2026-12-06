import assert from 'node:assert/strict';
import test from 'node:test';
import { ExpertGenerationJobs, parseGeneration } from '../src/lib/expert-generation-jobs.js';

const pluginJson = JSON.stringify({ name: 'quality-mentor', expertType: 'agent', displayName: '质量导师',
  description: '帮助审阅质量方案', profession: '质量顾问' });
const output = `\`\`\`json\n${pluginJson}\n\`\`\`\n\n\`\`\`markdown\n# Role\nRespect the owner.\n\`\`\``;

function fixture(answer = output, reason = 'completed') {
  let creates = 0; let disposed = 0; let toolGuard = false;
  const jobs = new ExpertGenerationJobs({
    defaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    agents: { async create(options) {
      creates += 1;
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
  return { jobs, get creates() { return creates; }, get disposed() { return disposed; }, get toolGuard() { return toolGuard; } };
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
  assert.throws(() => f.jobs.start('owner', 'request-other', 'Description', { provider: 'different', model: 'test-model' }));
  assert.equal(f.creates, 1);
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
