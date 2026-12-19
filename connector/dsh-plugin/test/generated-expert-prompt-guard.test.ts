import assert from 'node:assert/strict';
import test from 'node:test';
import { generatedExpertBodyProblem, generatedExpertPromptVerdict } from '../src/lib/generated-expert-prompt-guard.js';

const token = '/dshc-expert-quality-mentor-abcdef123456';
const name = token.slice(1);
const user = (text: string, attachments: readonly { readonly type: string }[] = []) => ({
  role: 'user', source: { kind: 'user' }, content: [...attachments, { type: 'text', text }],
});
const injected = (skill: string) => ({
  role: 'user', source: { kind: 'skill-invocation', name: skill }, content: [{ type: 'text', text: '<skill_content />' }],
});
const ours = async () => ({ provider: 'dsh-connect-generated-experts' });
const image = { type: 'image' } as const;
const file = { type: 'file' } as const;

test('one exact generated-expert token with its injection resolves to our provider before model dispatch', async () => {
  const lookups: string[] = [];
  const verdict = await generatedExpertPromptVerdict([user(`${token} 审阅方案`), injected(name)], async (skill) => {
    lookups.push(skill); return { provider: 'dsh-connect-generated-experts' };
  });
  assert.deepEqual(verdict, { allowed: true, invoked: name });
  assert.deepEqual(lookups, [name]);
  assert.deepEqual(await generatedExpertPromptVerdict([user('ordinary input')], async () => undefined), { allowed: true });
});

test('a resolved expert that this step did not inject is refused instead of running as the ordinary assistant', async () => {
  assert.deepEqual(await generatedExpertPromptVerdict([user(`${token} 审阅方案`)], ours), { allowed: false, reason: 'not-injected' });
  assert.deepEqual(await generatedExpertPromptVerdict([user(`${token} 审阅方案`), injected('another-skill')], ours),
    { allowed: false, reason: 'not-injected' });
});

test('an attachment-only draft may carry the bare gesture beside its attachment parts', async () => {
  assert.deepEqual(await generatedExpertPromptVerdict([user(token, [image]), injected(name)], ours), { allowed: true, invoked: name });
  assert.deepEqual(await generatedExpertPromptVerdict([user(token, [file, image]), injected(name)], ours), { allowed: true, invoked: name });
  // Only durable attachment parts count; any other part leaves a bare gesture malformed.
  assert.deepEqual(await generatedExpertPromptVerdict([user(token, [{ type: 'tool-result' }]), injected(name)], ours),
    { allowed: false, reason: 'malformed' });
  // The attachment must ride the same message as the gesture.
  assert.deepEqual(await generatedExpertPromptVerdict([user(token), user('看这张图', [image]), injected(name)], ours),
    { allowed: false, reason: 'malformed' });
});

test('missing, shadowed, malformed and ambiguous expert tokens fail closed', async () => {
  assert.deepEqual(await generatedExpertPromptVerdict([user(token), injected(name)], ours), { allowed: false, reason: 'malformed' });
  assert.deepEqual(await generatedExpertPromptVerdict([user('/dshc-expert-invalid 请审阅方案'), injected(name)], ours),
    { allowed: false, reason: 'malformed' });
  assert.deepEqual(await generatedExpertPromptVerdict([user('/dshc-expert-invalid', [image]), injected(name)], ours),
    { allowed: false, reason: 'malformed' });
  assert.deepEqual(await generatedExpertPromptVerdict([user(' /expert {"legacy":true}')], async () => undefined),
    { allowed: false, reason: 'legacy' });
  assert.deepEqual(await generatedExpertPromptVerdict([user('/expert')], async () => undefined), { allowed: false, reason: 'legacy' });
  assert.deepEqual(await generatedExpertPromptVerdict([user('/expertise is not a command')], async () => undefined), { allowed: true });
  assert.deepEqual(await generatedExpertPromptVerdict([user(`${token} 审阅`), injected(name)], async () => undefined),
    { allowed: false, reason: 'unavailable' });
  assert.deepEqual(await generatedExpertPromptVerdict([user(`${token} 审阅`), injected(name)], async () => ({ provider: 'other-provider' })),
    { allowed: false, reason: 'unavailable' });
  assert.deepEqual(await generatedExpertPromptVerdict([user('/dshc-expert-typo'), injected(name)], async () => undefined),
    { allowed: false, reason: 'malformed' });
  assert.deepEqual(await generatedExpertPromptVerdict([user(`${token} 审阅 ${token} 再审阅`), injected(name)], ours),
    { allowed: false, reason: 'ambiguous' });
  assert.deepEqual(await generatedExpertPromptVerdict([user(`${token} ${token}`), injected(name)], ours),
    { allowed: false, reason: 'malformed' }, 'a second bare gesture is malformed before the ambiguity is reached');
  assert.deepEqual(await generatedExpertPromptVerdict([user(`${token} 审阅`), injected(name)], async () => { throw Error('catalog unavailable'); }),
    { allowed: false, reason: 'unavailable' });
});

test('only direct user messages are scanned; injected or plugin text cannot forge or break a gesture', async () => {
  const plugin = { role: 'user', source: { kind: 'plugin' }, content: [{ type: 'text', text: `${token} 审阅方案` }] };
  assert.deepEqual(await generatedExpertPromptVerdict([plugin], async () => undefined), { allowed: true });
  const skillBody = { role: 'user', source: { kind: 'skill-invocation', name: 'other' },
    content: [{ type: 'text', text: `使用 ${token} 时请先核对 /expert` }] };
  assert.deepEqual(await generatedExpertPromptVerdict([user(`${token} 审阅方案`), skillBody, injected(name)], ours),
    { allowed: true, invoked: name });
});

test('pre-admission body scan rejects another command or embedded expert token before prefixing', () => {
  assert.equal(generatedExpertBodyProblem(['请审查这段代码']), null);
  assert.equal(generatedExpertBodyProblem(['   ']), null);
  assert.equal(generatedExpertBodyProblem(['/other command']), 'command');
  assert.equal(generatedExpertBodyProblem(['请检查 /dshc-expert-other-abcdef123456']), 'expert-token');
  assert.equal(generatedExpertBodyProblem(['请审查', '/expert legacy']), 'retired-expert');
});
