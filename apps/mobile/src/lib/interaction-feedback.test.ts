import assert from 'node:assert/strict';
import test from 'node:test';

import {
  countActionableInteractions,
  feedbackForDecisionError,
  feedbackForMissing,
  feedbackRetentionUntil,
  interactionBelongsToSession,
  interactionFeedbackText,
  interactionPendingText,
  remainingInteractionSeconds,
} from '@shared/lib/interaction-feedback';
import type { MobileInteraction } from '@shared/types/mobile';

const deadline = '2026-11-25T07:00:00.000Z';
const interaction = { interactionId: 'one', expiresAt: deadline } as MobileInteraction;
const at = (secondsBefore: number) => Date.parse(deadline) - secondsBefore * 1000;

test('countdown uses absolute server deadline including resume and last ten seconds', () => {
  assert.equal(remainingInteractionSeconds(deadline, at(45)), 45);
  assert.equal(remainingInteractionSeconds(deadline, at(10)), 10);
  assert.equal(remainingInteractionSeconds(deadline, at(0.2)), 1);
  assert.equal(remainingInteractionSeconds(deadline, at(0)), 0);
  assert.equal(remainingInteractionSeconds(deadline, at(-8)), 0);
  assert.equal(remainingInteractionSeconds('not-a-date', at(45)), 0);
});

test('shared pending copy formats hours, minutes, seconds and status hints', () => {
  const cases = [
    [84_904, '剩余 23 小时 35 分 4 秒 · 可在手机或桌面处理'],
    [3_661, '剩余 1 小时 1 分 1 秒 · 可在手机或桌面处理'],
    [3_600, '剩余 1 小时 0 分 0 秒 · 可在手机或桌面处理'],
    [61, '剩余 1 分 1 秒 · 可在手机或桌面处理'],
    [60, '剩余 1 分 0 秒 · 可在手机或桌面处理'],
    [59, '剩余 59 秒 · 可在手机或桌面处理'],
    [11, '剩余 11 秒 · 可在手机或桌面处理'],
    [10, '剩余 10 秒 · 即将到期'],
    [1, '剩余 1 秒 · 即将到期'],
    [0, '此卡已到期，请在桌面查看后续状态'],
  ] as const;
  for (const [seconds, expected] of cases) {
    assert.equal(interactionPendingText(seconds), expected);
  }
  assert.match(interactionFeedbackText('decided'), /其他设备处理/);
});

test('session cards require desktop, workspace and session identity together', () => {
  const card = { ...interaction, deviceId: 'desktop-one', workspaceId: 'workspace-one', sessionId: 'same-id' } as MobileInteraction;
  const address = { deviceId: 'desktop-one', workspaceId: 'workspace-one', sessionId: 'same-id' };
  assert.equal(interactionBelongsToSession(card, address), true);
  assert.equal(interactionBelongsToSession(card, { ...address, deviceId: 'desktop-two' }), false);
  assert.equal(interactionBelongsToSession(card, { ...address, workspaceId: 'workspace-two' }), false);
  assert.equal(interactionBelongsToSession(card, { ...address, sessionId: 'other-id' }), false);
  assert.equal(interactionBelongsToSession(card, { ...address, deviceId: '' }), false);
});

test('actionable badge excludes expired and submitting items', () => {
  const second = { interactionId: 'two', expiresAt: deadline } as MobileInteraction;
  const expired = { interactionId: 'expired', expiresAt: '2026-11-25T06:59:00.000Z' } as MobileInteraction;
  assert.equal(countActionableInteractions([interaction, second, expired], at(5), null), 2);
  assert.equal(countActionableInteractions([interaction, second, expired], at(5), 'one'), 1);
  assert.equal(countActionableInteractions([interaction, second, expired], at(-1), null), 0);
  assert.equal(countActionableInteractions([interaction], 0, null), 0);
});

test('missing from pending list does not invent a withdrawal or other-end decision', () => {
  assert.equal(feedbackForMissing(interaction, at(20)), 'unknown');
  assert.equal(feedbackForMissing(interaction, at(-1)), 'expired');
  assert.match(interactionFeedbackText('unknown'), /桌面查看状态/);
});

test('indeterminate POST stays visible until the server deadline, never just six seconds', () => {
  assert.equal(feedbackRetentionUntil('unconfirmed', deadline, at(40)), at(-6));
  assert.equal(feedbackRetentionUntil('unconfirmed', deadline, at(-2)), at(-8));
  assert.equal(feedbackRetentionUntil('allowed', deadline, at(40)), at(34));
});

test('only explicit server result distinguishes decided and expired; uncertainty never implies success', () => {
  assert.equal(feedbackForDecisionError('interaction_decided', interaction, at(5)), 'decided');
  assert.equal(feedbackForDecisionError('interaction_expired', interaction, at(5)), 'expired');
  assert.equal(feedbackForDecisionError('interaction_not_found', interaction, at(5)), 'unknown');
  assert.equal(feedbackForDecisionError('network_error', interaction, at(5)), 'unconfirmed');
  assert.equal(feedbackForDecisionError('timeout', interaction, at(-5)), 'unconfirmed');
  assert.match(interactionFeedbackText('unconfirmed'), /不会自动重试/);
});
