import assert from 'node:assert/strict';
import test from 'node:test';

import * as mainApi from './mobile-api';
import * as harmonyApi from '../../../mobile-harmony/src/lib/mobile-api';
import {
  fixedApprovalActionLabels,
  fixedApprovalAnswer,
  fixedApprovalSelectionValid,
  readInteractionApproval,
} from '@shared/lib/interaction-approval';
import {
  interactionApprovalInvalid,
  interactionCanSubmit,
  interactionHasFixedApproval,
  interactionQuestionSelectionReady,
  isFixedApprovalQuestion,
} from '@shared/lib/session-interaction-presentation';
import type { MobileInteraction, MobileInteractionQuestion } from '@shared/types/mobile';

const APPROVE = 'Allow for this session';
const REJECT = 'Deny';
const REMEMBER_APPROVE = 'Always allow';
const REMEMBER_REJECT = 'Always deny';

const approval2 = { approve: APPROVE, reject: REJECT };
const approval4 = {
  approve: APPROVE,
  reject: REJECT,
  remember: { approve: REMEMBER_APPROVE, reject: REMEMBER_REJECT },
};
const options2 = [{ label: APPROVE }, { label: REJECT, description: 'Refuse this access' }];
const options4 = [
  { label: APPROVE },
  { label: REJECT },
  { label: REMEMBER_APPROVE },
  { label: REMEMBER_REJECT },
];

function fixedQuestion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'cua-app-access',
    question: 'Allow computer use to control Chrome?',
    detail: 'Scope detail',
    options: options2,
    approval: approval2,
    ...overrides,
  };
}

type InteractionApi = Pick<typeof mainApi, 'getMobileInteractions'>;
const apis: readonly [string, InteractionApi][] = [
  ['Mobile', mainApi],
  ['Harmony', harmonyApi],
];

async function fetchInteractions(
  api: InteractionApi,
  questions: unknown,
  overrides: Record<string, unknown> = {},
): Promise<MobileInteraction[]> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    assert.ok(String(input).endsWith('/v1/mobile/interactions'), String(input));
    return new Response(JSON.stringify({
      interactions: [{
        interactionId: 'int-approval-1',
        kind: 'question',
        deviceId: 'dev-1',
        deviceName: 'Desktop',
        workspaceId: 'ws-1',
        workspaceName: 'Workspace',
        sessionId: 'sess-1',
        title: 'Allow computer use to control Chrome?',
        questions,
        createdAt: new Date(Date.now() - 10_000).toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        ...overrides,
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    return await api.getMobileInteractions('https://connect.example.com', 'token');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function expectInvalidResponse(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
    assert.equal((error as Error & { code?: string }).code, 'invalid_response');
    return true;
  });
}

for (const [shell, api] of apis) {
  test(`${shell} parseInteractionQuestion preserves valid 2-action and 4-action fixed approvals`, async () => {
    const two = await fetchInteractions(api, [fixedQuestion({
      options: [options2[1], options2[0]],
    })]);
    assert.equal(two.length, 1);
    assert.equal(two[0]?.kind, 'question');
    const q2 = two[0]?.questions?.[0];
    assert.ok(q2);
    assert.deepEqual(q2.approval, approval2);
    assert.equal(q2.options?.length, 2);
    assert.equal(q2.options?.[0]?.label, REJECT);
    assert.equal(q2.options?.[1]?.label, APPROVE);
    assert.equal(q2.multiSelect, undefined);
    assert.equal(isFixedApprovalQuestion(q2), true);

    const four = await fetchInteractions(api, [fixedQuestion({
      detail: 'd'.repeat(4_096),
      approval: approval4,
      options: [options4[3], options4[1], options4[2], options4[0]],
    })]);
    const q4 = four[0]?.questions?.[0];
    assert.ok(q4);
    assert.deepEqual(q4.approval, approval4);
    assert.equal(q4.options?.length, 4);
    assert.deepEqual(fixedApprovalActionLabels(q4.approval!), [
      APPROVE, REJECT, REMEMBER_APPROVE, REMEMBER_REJECT,
    ]);
    assert.equal(isFixedApprovalQuestion(q4), true);
  });

  test(`${shell} parseInteractionQuestion counts Unicode code points for 3000-emoji detail and 300-emoji labels`, async () => {
    const emojiApprove = '🔐'.repeat(300);
    const emojiReject = '🚫'.repeat(300);
    const emojiDetail = '😀'.repeat(3_000);
    assert.equal(emojiApprove.length, 600); // 600 UTF-16 units, 300 code points
    assert.equal(emojiDetail.length, 6_000); // 6000 UTF-16 units, 3000 code points

    const parsed = await fetchInteractions(api, [fixedQuestion({
      detail: emojiDetail,
      approval: { approve: emojiApprove, reject: emojiReject },
      options: [{ label: emojiReject }, { label: emojiApprove }],
    })]);
    const interaction = parsed[0]!;
    const q = interaction.questions?.[0];
    assert.ok(q);
    assert.equal(q.detail, emojiDetail);
    assert.deepEqual(q.approval, { approve: emojiApprove, reject: emojiReject });
    assert.deepEqual(q.options?.map((option) => option.label), [emojiReject, emojiApprove]);
    assert.equal(isFixedApprovalQuestion(q), true);
    assert.equal(interactionCanSubmit(interaction, undefined, null, Date.now()), true);
    assert.equal(interactionQuestionSelectionReady(interaction, { [q.id]: [emojiApprove] }), true);
    assert.deepEqual(fixedApprovalAnswer(q, [emojiReject]), { id: q.id, selected: [emojiReject] });
  });

  test(`${shell} parseInteractionQuestion leaves ordinary questions and top-level approvals unchanged`, async () => {
    const ordinary = await fetchInteractions(api, [{
      id: 'q1',
      question: 'Pick a color',
      options: [{ label: 'Red' }, { label: 'Blue' }],
      multiSelect: true,
    }]);
    const question = ordinary[0]?.questions?.[0];
    assert.ok(question);
    assert.equal('approval' in question, false);
    assert.equal(question.multiSelect, true);
    assert.deepEqual(question.options, [{ label: 'Red' }, { label: 'Blue' }]);
    assert.equal(interactionHasFixedApproval(ordinary[0]!), false);
    assert.equal(interactionApprovalInvalid(ordinary[0]!), false);

    const topLevel = await fetchInteractions(api, [], { kind: 'approval' });
    assert.equal(topLevel[0]?.kind, 'approval');
    assert.equal(interactionCanSubmit(topLevel[0]!, undefined, null, Date.now()), true);
  });

  const malformedQuestions: { name: string; questions: unknown }[] = [
    { name: 'null approval', questions: [fixedQuestion({ approval: null })] },
    { name: 'string approval', questions: [fixedQuestion({ approval: 'approval' })] },
    { name: 'boolean approval', questions: [fixedQuestion({ approval: true })] },
    { name: 'array approval', questions: [fixedQuestion({ approval: [] })] },
    { name: 'empty approval object', questions: [fixedQuestion({ approval: {} })] },
    { name: 'missing reject', questions: [fixedQuestion({ approval: { approve: APPROVE } })] },
    { name: 'empty approve label', questions: [fixedQuestion({ approval: { approve: '', reject: REJECT } })] },
    { name: 'blank reject label', questions: [fixedQuestion({ approval: { approve: APPROVE, reject: '   ' } })] },
    { name: 'non-string approve', questions: [fixedQuestion({ approval: { approve: 1, reject: REJECT } })] },
    { name: 'overlong approve label', questions: [fixedQuestion({
      approval: { approve: 'a'.repeat(513), reject: REJECT },
      options: [{ label: 'a'.repeat(513) }, { label: REJECT }],
    })] },
    { name: 'unknown approval field', questions: [fixedQuestion({ approval: { ...approval2, extra: true } })] },
    { name: 'approve equals reject', questions: [fixedQuestion({
      approval: { approve: APPROVE, reject: APPROVE },
      options: [{ label: APPROVE }, { label: APPROVE }],
    })] },
    { name: 'null remember', questions: [fixedQuestion({ approval: { ...approval2, remember: null } })] },
    { name: 'string remember', questions: [fixedQuestion({ approval: { ...approval2, remember: 'yes' } })] },
    { name: 'remember missing reject', questions: [fixedQuestion({
      approval: { ...approval2, remember: { approve: REMEMBER_APPROVE } },
      options: options4,
    })] },
    { name: 'remember empty approve', questions: [fixedQuestion({
      approval: { ...approval2, remember: { approve: '', reject: REMEMBER_REJECT } },
      options: options4,
    })] },
    { name: 'remember approve collides with approve', questions: [fixedQuestion({
      approval: { ...approval2, remember: { approve: APPROVE, reject: REMEMBER_REJECT } },
      options: options4,
    })] },
    { name: 'remember reject collides with reject', questions: [fixedQuestion({
      approval: { ...approval2, remember: { approve: REMEMBER_APPROVE, reject: REJECT } },
      options: options4,
    })] },
    { name: 'remember labels identical to each other', questions: [fixedQuestion({
      approval: { ...approval2, remember: { approve: REMEMBER_APPROVE, reject: REMEMBER_APPROVE } },
      options: options4,
    })] },
    { name: '2 labels with only 1 option', questions: [fixedQuestion({ options: [{ label: APPROVE }] })] },
    { name: '2 labels with 4 options', questions: [fixedQuestion({ options: options4 })] },
    { name: '2 labels with 3 options (extra action)', questions: [fixedQuestion({
      options: [...options2, { label: REMEMBER_APPROVE }],
    })] },
    { name: 'option label not in actions', questions: [fixedQuestion({
      options: [{ label: APPROVE }, { label: 'Always allow' }],
    })] },
    { name: 'duplicate option labels', questions: [fixedQuestion({
      options: [{ label: APPROVE }, { label: APPROVE }],
    })] },
    { name: 'malformed option element must not be dropped', questions: [fixedQuestion({
      options: [{ label: APPROVE }, null],
    })] },
    { name: 'empty option label must not be dropped', questions: [fixedQuestion({
      options: [{ label: APPROVE }, { label: '' }],
    })] },
    { name: 'non-string option description', questions: [fixedQuestion({
      options: [{ label: APPROVE }, { label: REJECT, description: 42 }],
    })] },
    { name: 'missing options array', questions: [fixedQuestion({ options: undefined })] },
    { name: 'non-array options', questions: [fixedQuestion({ options: APPROVE })] },
    { name: '4 labels with only 2 base options', questions: [fixedQuestion({ approval: approval4, options: options2 })] },
    { name: '4 labels with wrong 4th option', questions: [fixedQuestion({
      approval: approval4,
      options: [...options2, { label: REMEMBER_APPROVE }, { label: 'Unexpected' }],
    })] },
    { name: '4 labels with duplicate option label', questions: [fixedQuestion({
      approval: approval4,
      options: [options4[0], options4[1], options4[2], options4[2]],
    })] },
    { name: 'multiSelect true rejected', questions: [fixedQuestion({ multiSelect: true })] },
    { name: 'multiSelect string rejected', questions: [fixedQuestion({ multiSelect: 'true' })] },
    { name: 'missing detail rejected', questions: [fixedQuestion({ detail: undefined })] },
    { name: 'empty detail rejected', questions: [fixedQuestion({ detail: '' })] },
    { name: 'blank detail rejected', questions: [fixedQuestion({ detail: '   ' })] },
    { name: 'non-string detail rejected', questions: [fixedQuestion({ detail: 42 })] },
    { name: 'detail over 4096 chars rejected', questions: [fixedQuestion({ detail: 'd'.repeat(4_097) })] },
    { name: 'detail over 4096 emoji code points rejected', questions: [fixedQuestion({ detail: '😀'.repeat(4_097) })] },
    { name: 'approve label over 512 emoji code points rejected', questions: [fixedQuestion({
      approval: { approve: '🔐'.repeat(513), reject: REJECT },
      options: [{ label: '🔐'.repeat(513) }, { label: REJECT }],
    })] },
    { name: 'remember label over 512 emoji code points rejected', questions: [fixedQuestion({
      approval: { ...approval2, remember: { approve: '🔑'.repeat(513), reject: REMEMBER_REJECT } },
      options: [
        { label: APPROVE }, { label: REJECT },
        { label: '🔑'.repeat(513) }, { label: REMEMBER_REJECT },
      ],
    })] },
    { name: 'approval mixed into multi-question batch', questions: [
      fixedQuestion(),
      { id: 'q2', question: 'Another question?' },
    ] },
    { name: 'two approval questions in one batch', questions: [fixedQuestion(), fixedQuestion({ id: 'q2' })] },
  ];

  test(`${shell} parseInteractionQuestion fails closed on malformed approval metadata instead of degrading`, async () => {
    for (const item of malformedQuestions) {
      await expectInvalidResponse(fetchInteractions(api, item.questions));
    }
  });
}

test('shared approval helpers validate metadata, exact options and single-choice answers', () => {
  assert.deepEqual(readInteractionApproval(approval2), approval2);
  assert.deepEqual(readInteractionApproval(approval4), approval4);
  assert.deepEqual(readInteractionApproval({ ...approval2, remember: undefined }), approval2);
  assert.equal(readInteractionApproval(null), null);

  const q2: MobileInteractionQuestion = {
    id: 'q1', question: 'Allow?', detail: 'Scope detail', options: options2, approval: approval2,
  };
  const q4: MobileInteractionQuestion = {
    id: 'q4', question: 'Allow?', detail: 'Scope detail', options: options4, approval: approval4,
  };
  const ordinary: MobileInteractionQuestion = { id: 'plain', question: 'Pick?', options: options2 };

  assert.equal(isFixedApprovalQuestion(q2), true);
  assert.equal(isFixedApprovalQuestion(q4), true);
  assert.equal(isFixedApprovalQuestion(ordinary), false);
  assert.equal(isFixedApprovalQuestion({ ...q2, multiSelect: true }), false);
  assert.equal(isFixedApprovalQuestion({ ...q2, options: [options2[0]!] }), false);
  assert.equal(isFixedApprovalQuestion({ ...q2, approval: { approve: APPROVE, reject: APPROVE } }), false);
  assert.equal(isFixedApprovalQuestion({ ...q2, detail: undefined }), false);
  assert.equal(isFixedApprovalQuestion({ ...q2, detail: '   ' }), false);
  assert.equal(isFixedApprovalQuestion({ ...q2, detail: 'd'.repeat(4_097) }), false);
  assert.equal(fixedApprovalAnswer({ ...q2, detail: '' }, [APPROVE]), null);

  for (const label of [APPROVE, REJECT]) {
    assert.equal(fixedApprovalSelectionValid(q2, [label]), true);
    const answer = fixedApprovalAnswer(q2, [label]);
    assert.deepEqual(answer, { id: 'q1', selected: [label] });
    assert.equal(answer !== null && 'custom' in answer, false);
  }
  for (const label of [APPROVE, REJECT, REMEMBER_APPROVE, REMEMBER_REJECT]) {
    assert.equal(fixedApprovalSelectionValid(q4, [label]), true);
  }
  assert.equal(fixedApprovalSelectionValid(q2, []), false);
  assert.equal(fixedApprovalSelectionValid(q2, [APPROVE, REJECT]), false);
  assert.equal(fixedApprovalSelectionValid(q2, ['Something else']), false);
  assert.equal(fixedApprovalSelectionValid(q2, undefined), false);
  assert.equal(fixedApprovalAnswer(q2, []), null);
  assert.equal(fixedApprovalAnswer(q2, [APPROVE, REJECT]), null);
  assert.equal(fixedApprovalAnswer(q2, ['Other']), null);
  assert.equal(fixedApprovalAnswer({ ...q2, multiSelect: true }, [APPROVE]), null);
});

test('shared presentation blocks invalid approvals and requires one choice only for fixed approvals', () => {
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const base = {
    interactionId: 'int-1',
    kind: 'question',
    expiresAt,
    title: 'Allow computer use?',
  } as MobileInteraction;
  const validQuestion: MobileInteractionQuestion = {
    id: 'q1', question: 'Allow?', detail: 'Scope detail', options: options2, approval: approval2,
  };
  const validFixed = { ...base, questions: [validQuestion] };

  assert.equal(interactionHasFixedApproval(validFixed), true);
  assert.equal(interactionApprovalInvalid(validFixed), false);
  assert.equal(interactionCanSubmit(validFixed, undefined, null, Date.now()), true);
  assert.equal(interactionQuestionSelectionReady(validFixed, {}), false);
  assert.equal(interactionQuestionSelectionReady(validFixed, { q1: [] }), false);
  assert.equal(interactionQuestionSelectionReady(validFixed, { q1: [APPROVE, REJECT] }), false);
  assert.equal(interactionQuestionSelectionReady(validFixed, { q1: ['Not an option'] }), false);
  assert.equal(interactionQuestionSelectionReady(validFixed, { q1: [REJECT] }), true);

  const malformedFixed = [
    { ...base, questions: [{ ...validQuestion, options: options4 }] },
    { ...base, questions: [{ ...validQuestion, multiSelect: true }] },
    { ...base, questions: [{ ...validQuestion, approval: { approve: APPROVE, reject: '' } }] },
    { ...base, questions: [{ ...validQuestion, detail: undefined }] },
    { ...base, questions: [{ ...validQuestion, detail: '  ' }] },
    { ...base, questions: [{ ...validQuestion, detail: 'd'.repeat(4_097) }] },
    { ...base, questions: [{ ...validQuestion, detail: '😀'.repeat(4_097) }] },
    { ...base, questions: [{
      ...validQuestion,
      approval: { approve: '🔐'.repeat(513), reject: REJECT },
      options: [{ label: '🔐'.repeat(513) }, { label: REJECT }],
    }] },
    { ...base, questions: [validQuestion, { id: 'q2', question: 'Also?' }] },
  ];
  for (const item of malformedFixed) {
    assert.equal(interactionHasFixedApproval(item), true);
    assert.equal(interactionApprovalInvalid(item), true);
    assert.equal(interactionCanSubmit(item, undefined, null, Date.now()), false);
    assert.equal(interactionQuestionSelectionReady(item, { q1: [APPROVE] }), false);
  }

  // Ordinary questions and top-level approvals keep existing readiness behavior.
  const ordinary = { ...base, questions: [{ id: 'q1', question: 'Open-ended?' }] };
  assert.equal(interactionQuestionSelectionReady(ordinary, {}), true);
  assert.equal(interactionQuestionSelectionReady(ordinary, { q1: [] }), true);
  assert.equal(interactionCanSubmit(ordinary, undefined, null, Date.now()), true);

  const topApproval = { ...base, kind: 'approval' };
  assert.equal(interactionHasFixedApproval(topApproval), false);
  assert.equal(interactionApprovalInvalid(topApproval), false);
  assert.equal(interactionQuestionSelectionReady(topApproval, {}), true);
  assert.equal(interactionCanSubmit(topApproval, undefined, null, Date.now()), true);
});
