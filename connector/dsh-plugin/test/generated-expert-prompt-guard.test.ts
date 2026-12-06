import assert from 'node:assert/strict';
import test from 'node:test';
import { generatedExpertPromptAllowed } from '../src/lib/generated-expert-prompt-guard.js';

const token = '/dshc-expert-quality-mentor-abcdef123456';
const message = (text: string) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });

test('one exact generated-expert token resolves to our provider before model dispatch', async () => {
  const lookups: string[] = [];
  const allowed = await generatedExpertPromptAllowed([message(`${token} 审阅方案`)], async (name) => {
    lookups.push(name); return { provider: 'dsh-connect-generated-experts' };
  });
  assert.equal(allowed, true);
  assert.deepEqual(lookups, [token.slice(1)]);
  assert.equal(await generatedExpertPromptAllowed([message('ordinary input')], async () => undefined), true);
});

test('missing, shadowed, malformed and ambiguous expert tokens fail closed', async () => {
  assert.equal(await generatedExpertPromptAllowed([message(token)], async () => ({ provider: 'dsh-connect-generated-experts' })), false);
  assert.equal(await generatedExpertPromptAllowed([message('/dshc-expert-invalid 请审阅方案')], async () => ({ provider: 'dsh-connect-generated-experts' })), false);
  assert.equal(await generatedExpertPromptAllowed([message(' /expert {"legacy":true}')], async () => undefined), false);
  assert.equal(await generatedExpertPromptAllowed([message('/expert')], async () => undefined), false);
  assert.equal(await generatedExpertPromptAllowed([message('/expertise is not a command')], async () => undefined), true);
  assert.equal(await generatedExpertPromptAllowed([message(token)], async () => undefined), false);
  assert.equal(await generatedExpertPromptAllowed([message(token)], async () => ({ provider: 'other-provider' })), false);
  assert.equal(await generatedExpertPromptAllowed([message('/dshc-expert-typo')], async () => undefined), false);
  assert.equal(await generatedExpertPromptAllowed([message(`${token} ${token}`)], async () => ({ provider: 'dsh-connect-generated-experts' })), false);
  assert.equal(await generatedExpertPromptAllowed([message(token)], async () => { throw Error('catalog unavailable'); }), false);
});
