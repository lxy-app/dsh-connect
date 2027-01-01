import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeTurnInfoList, turnHeaderLabel, turnReasonAllowsAutoPlay, turnStatusNotice } from '@shared/lib/turn-info';
import { readFullMessageContent } from '@shared/lib/message-full-text';
import type { MobileMessageContent, MobileTurnInfo } from '@shared/types/mobile';

test('mergeTurnInfoList never downgrades a closed turn and fills missing optional fields', () => {
  const open: MobileTurnInfo = { turn: 2, startSeq: 10, startTime: '2026-01-01T00:00:10.000Z' };
  const closed: MobileTurnInfo = { turn: 2, startSeq: 10, endSeq: 25, reason: 'aborted', durationMs: 5_000 };
  const mergedOnce = mergeTurnInfoList([closed], [open]);
  const mergedTwice = mergeTurnInfoList([open], [closed]);
  for (const merged of [mergedOnce, mergedTwice]) {
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.endSeq, 25);
    assert.equal(merged[0]?.reason, 'aborted');
    assert.equal(merged[0]?.startTime, '2026-01-01T00:00:10.000Z');
    assert.equal(merged[0]?.durationMs, 5_000);
  }
});

test('turn labels and auto-play eligibility match DSH wording for all reasons', () => {
  const base = { startedAt: 1_000, endedAt: 4_500, durationMs: 3_500 };
  assert.equal(turnHeaderLabel({ ...base, running: true }, '3 秒'), '深度求索中 · 3 秒');
  assert.equal(turnHeaderLabel({ ...base, running: false, endReason: 'completed' }, '3 秒'), '已完成，用时 3 秒');
  assert.equal(turnHeaderLabel({ ...base, running: false, endReason: 'aborted' }, '3 秒'), '已停止');
  assert.equal(turnHeaderLabel({ ...base, running: false, endReason: 'interrupted' }, '3 秒'), '已停止');
  assert.equal(turnHeaderLabel({ ...base, running: false, endReason: 'error' }, '3 秒'), '处理失败');
  assert.equal(turnStatusNotice({ endReason: 'max-tokens' }), '已达到输出 token 上限');
  assert.equal(turnStatusNotice({ endReason: 'error', endErrorMessage: 'Provider timeout' }), 'Provider timeout');
  assert.equal(turnReasonAllowsAutoPlay(undefined), true);
  assert.equal(turnReasonAllowsAutoPlay('completed'), true);
  for (const r of ['aborted', 'interrupted', 'error', 'max-tokens', 'blocked', 'forked']) {
    assert.equal(turnReasonAllowsAutoPlay(r), false, r);
  }
});

test('readFullMessageContent reassembles multi-chunk UTF-8 text with exact continuity checks', async () => {
  const full = '第一段中文 🚀 内容。\n' + '第二段 English & numbers 12345\n'.repeat(500) + '末尾✅';
  const bytes = new TextEncoder().encode(full);
  const chunkSize = 1_024;
  const requested: number[] = [];
  const text = await readFullMessageContent(async (offset, limit) => {
    requested.push(offset);
    const end = Math.min(bytes.length, offset + limit);
    // Byte slice via subarray-like manual slice to decode UTF-8 safely.
    let aligned = end;
    while (aligned < bytes.length && ((bytes[aligned] ?? 0) & 0xc0) === 0x80) aligned -= 1;
    return {
      sessionId: 's1', seq: 9, offsetBytes: offset, nextOffsetBytes: aligned,
      fullBytes: bytes.length, done: aligned === bytes.length,
      text: new TextDecoder().decode(bytes.subarray(offset, aligned)),
    };
  }, { expectedSessionId: 's1', expectedSeq: 9, limitBytes: chunkSize });
  assert.equal(text, full);
  assert.ok(requested.length > 2);
});

test('readFullMessageContent fails closed on offset gaps, overlap, wrong seq or byte mismatch', async () => {
  const badCases: ((offset: number) => MobileMessageContent)[] = [
    (offset) => ({ sessionId: 's1', seq: 1, offsetBytes: offset + 1, nextOffsetBytes: offset + 4, fullBytes: 20, done: false, text: 'abc' }),
    (offset) => ({ sessionId: 's1', seq: 1, offsetBytes: offset, nextOffsetBytes: offset, fullBytes: 20, done: false, text: '' }),
    (offset) => ({ sessionId: 's1', seq: 999, offsetBytes: offset, nextOffsetBytes: offset + 3, fullBytes: 3, done: true, text: 'abc' }),
    (offset) => ({ sessionId: 's1', seq: 1, offsetBytes: offset, nextOffsetBytes: offset + 2, fullBytes: 10, done: false, text: '中文' }),
  ];
  for (const make of badCases) {
    await assert.rejects(readFullMessageContent(async (offset) => make(offset), { expectedSeq: 1 }));
  }
});
