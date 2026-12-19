import assert from 'node:assert/strict';
import test from 'node:test';

import {
  expertRejectionMessage,
  filterGeneratedExperts,
  generatedExpertBodyError,
  generatedExpertPromptText,
  generatedExpertSelectionKey,
  isDefiniteGeneratedExpertError,
  readGeneratedExpertList,
  readMobileExpertRejection,
  sameGeneratedExpertSelection,
} from '@shared/lib/generated-expert';

const revision = 'a'.repeat(64);
const expert = {
  name: 'code-reviewer', displayName: '代码审查', description: '审查变更',
  profession: '工程师', revision, command: `/dshc-expert-code-reviewer-${revision.slice(0, 12)}`,
};

test('expert directory parsing requires exact commands and unique safe metadata', () => {
  assert.deepEqual(readGeneratedExpertList({ experts: [expert], unavailableCount: 2 }), {
    experts: [expert], unavailableCount: 2,
  });
  for (const invalid of [
    { experts: [], unavailableCount: -1 },
    { experts: [], unavailableCount: 201 },
    { experts: [expert, expert], unavailableCount: 0 },
    { experts: [{ ...expert, command: '/dshc-expert-other-aaaaaaaaaaaa' }], unavailableCount: 0 },
    { experts: [{ ...expert, revision: 'a'.repeat(63) }], unavailableCount: 0 },
    { experts: [{ ...expert, displayName: ' ' }], unavailableCount: 0 },
    { experts: [{ ...expert, extra: true }], unavailableCount: 0 },
  ]) {
    assert.equal(readGeneratedExpertList(invalid), null);
  }
});

test('directory search matches name, profession and description without mutating the list', () => {
  const experts = [
    expert,
    { ...expert, name: 'writer', displayName: '文案', description: '润色文档', profession: '编辑' },
  ];
  assert.deepEqual(filterGeneratedExperts(experts, '审查'), [expert]);
  assert.deepEqual(filterGeneratedExperts(experts, '编辑').map((item) => item.name), ['writer']);
  assert.deepEqual(filterGeneratedExperts(experts, '不存在'), []);
  assert.equal(filterGeneratedExperts(experts, '  '), experts);
});

test('expert selection keys and optimistic text mirror the exact Connector prefix', () => {
  assert.equal(generatedExpertPromptText(expert, '请审查'), `${expert.command} 请审查`);
  assert.equal(generatedExpertPromptText(expert, ''), expert.command);
  assert.equal(generatedExpertSelectionKey({ name: expert.name, revision }), `code-reviewer@${revision}`);
  assert.equal(sameGeneratedExpertSelection({ name: expert.name, revision }, expert), true);
  assert.equal(sameGeneratedExpertSelection(null, undefined), false);
});

test('expert rejection metadata accepts only known reasons and non-negative timestamps', () => {
  assert.deepEqual(readMobileExpertRejection({ reason: 'unavailable', at: 7 }), { reason: 'unavailable', at: 7 });
  for (const invalid of [
    { reason: 'invented', at: 0 },
    { reason: 'legacy', at: -1 },
    { reason: 'legacy', at: 1.5 },
    { reason: 'legacy' },
    null,
  ]) {
    assert.equal(readMobileExpertRejection(invalid), undefined);
  }
  assert.match(expertRejectionMessage('not-injected'), /注入/);
});

test('message bodies that collide with expert commands are rejected before sending', () => {
  assert.equal(generatedExpertBodyError('请审查'), null);
  assert.match(generatedExpertBodyError('/other command') ?? '', /命令/);
  assert.match(generatedExpertBodyError(`请检查 ${expert.command}`) ?? '', /其他专家指令/);
});

test('only definite Connector expert errors unlock corrected input without a new ambiguous retry', () => {
  for (const code of ['expert_changed', 'expert_unavailable', 'method_not_supported', 'method_not_found']) {
    assert.equal(isDefiniteGeneratedExpertError({ code, retryable: false }), true);
  }
  assert.equal(isDefiniteGeneratedExpertError({ code: 'expert_changed', retryable: true }), false);
  assert.equal(isDefiniteGeneratedExpertError({ code: 'command_timeout', retryable: false }), false);
  assert.equal(isDefiniteGeneratedExpertError(null), false);
});
