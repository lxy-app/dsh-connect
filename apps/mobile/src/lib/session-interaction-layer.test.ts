import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  interactionBrief,
  interactionCanSubmit,
  interactionQuestionIncomplete,
  interactionTimeLabel,
  prioritizedInteractions,
  supportedInteractionKind,
} from '@shared/lib/session-interaction-presentation';
import type { MobileInteraction } from '@shared/types/mobile';

const expiresAt = '2026-11-29T15:00:00.000Z';
const at = (seconds: number) => Date.parse(expiresAt) - seconds * 1_000;
const approval = { interactionId: 'int_test', kind: 'approval', expiresAt, title: '执行安全测试', toolName: 'bash' } as MobileInteraction;

test('presentation counts down from the original absolute deadline with precise hours, minutes and seconds', () => {
  assert.equal(interactionTimeLabel(expiresAt, at(86_394)), '剩余 23 小时 59 分 54 秒');
  assert.equal(interactionTimeLabel(expiresAt, at(86_400)), '剩余 24 小时 0 分 0 秒');
  assert.equal(interactionTimeLabel(expiresAt, at(3_661)), '剩余 1 小时 1 分 1 秒');
  assert.equal(interactionTimeLabel(expiresAt, at(3_600)), '剩余 1 小时 0 分 0 秒');
  assert.equal(interactionTimeLabel(expiresAt, at(61)), '剩余 1 分 1 秒');
  assert.equal(interactionTimeLabel(expiresAt, at(60)), '剩余 1 分 0 秒');
  assert.equal(interactionTimeLabel(expiresAt, at(10)), '剩余 10 秒');
  assert.equal(interactionTimeLabel(expiresAt, at(0)), '已到期');
  assert.equal(interactionTimeLabel('invalid', at(10)), '已到期');
});

test('only pending known kinds can submit; unknown kinds fail closed', () => {
  assert.equal(supportedInteractionKind('approval'), 'approval');
  assert.equal(supportedInteractionKind('question'), 'question');
  assert.equal(supportedInteractionKind('new-kind'), 'unsupported');
  assert.equal(interactionCanSubmit(approval, undefined, null, at(20)), true);
  assert.equal(interactionCanSubmit({ ...approval, kind: 'new-kind' }, undefined, null, at(20)), false);
  const emptyQuestion = { ...approval, kind: 'question', questions: [] };
  assert.equal(interactionQuestionIncomplete(emptyQuestion), true);
  assert.equal(interactionCanSubmit({ ...approval, kind: 'question' }, undefined, null, at(20)), false);
  assert.equal(interactionCanSubmit(emptyQuestion, undefined, null, at(20)), false);
  assert.equal(interactionQuestionIncomplete({ ...emptyQuestion, questions: [{ id: 'q1', question: 'Proceed?' }] }), false);
  assert.equal(interactionCanSubmit({ ...emptyQuestion, questions: [{ id: 'q1', question: 'Proceed?' }] }, undefined, null, at(20)), true);
  assert.equal(interactionCanSubmit(approval, 'unconfirmed', null, at(20)), false);
  assert.equal(interactionCanSubmit(approval, undefined, 'int_test', at(20)), false);
  assert.equal(interactionCanSubmit(approval, undefined, null, at(0)), false);
  assert.equal(interactionBrief({ ...approval, kind: 'new-kind' }), '当前版本无法处理的请求');
});

test('banner prioritizes actionable requests over expired and unsupported kinds', () => {
  const unknown = { ...approval, interactionId: 'unknown', kind: 'future' };
  const expired = { ...approval, interactionId: 'old', expiresAt: '2026-11-29T14:00:00.000Z' };
  const good = { ...approval, interactionId: 'good' };
  assert.deepEqual(prioritizedInteractions([unknown, expired, good], {}, null, at(20)).map((item) => item.interactionId), ['good', 'unknown', 'old']);
  assert.deepEqual(prioritizedInteractions([unknown, good], {}, 'unknown', at(20)).map((item) => item.interactionId), ['unknown', 'good']);
  assert.deepEqual(prioritizedInteractions([unknown, good], { good: 'allowed' }, null, at(20)).map((item) => item.interactionId), ['unknown']);
});

test('shared sheet keeps one scrollable body and an outside fixed action footer', async () => {
  const source = await readFile(new URL('../../../mobile-shared/components/session-interaction-layer.tsx', import.meta.url), 'utf8');
  const body = source.indexOf('<ScrollView');
  const footer = source.indexOf('<View style={[styles.footer');
  assert.ok(body > 0 && footer > body);
  assert.ok(source.indexOf('</ScrollView>', body) < footer, 'footer must stay outside the scrollable body');
  assert.match(source, /<Modal visible=\{selected !== undefined\}/);
  assert.match(source, /keyboardShouldPersistTaps="handled"/);
  assert.match(source, /accessibilityRole=\{question\.multiSelect \? 'checkbox' : 'radio'\}/);
  assert.match(source, /selectedKind === 'unsupported'/);
  assert.match(source, /题目未同步，当前无法回答/);
  assert.match(source, /accessibilityLiveRegion=\{selectedFeedback \|\| selectionError/);
  assert.match(source, /disabled=\{globalBusy\}/);
  assert.match(source, /sessionKey: string/);
  assert.match(source, /lockedIds\.current\.add\(interaction\.interactionId\)/);
});
