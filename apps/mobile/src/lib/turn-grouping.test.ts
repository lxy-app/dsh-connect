import assert from 'node:assert/strict';
import test from 'node:test';

import {
  groupTurns,
  processGroupOpen,
  processGroupTitle,
  recentTurnMessages,
  runningTurnIndex,
  shouldShowTimeDivider,
  turnReplyMarkdown,
  turnSpeechTargets,
} from '@shared/lib/turn-grouping';
import type { MobileMessage } from '@shared/types/mobile';

function message(partial: Partial<MobileMessage> & Pick<MobileMessage, 'seq' | 'role'>): MobileMessage {
  return {
    id: `m-${partial.seq}`,
    text: '',
    occurredAt: new Date(1_700_000_000_000 + partial.seq * 1_000).toISOString(),
    ...partial,
  };
}

test('one turn folds tool steps into a single process group and keeps every reply continuous', () => {
  const turns = groupTurns([
    message({ seq: 1, role: 'user', text: '查一下' }),
    message({ seq: 2, role: 'assistant', text: '先看投影位置', turn: 1 }),
    message({ seq: 3, role: 'tool', text: '', toolName: 'bash', summary: 'rg -n assistant', status: 'ok', turn: 1 }),
    message({ seq: 4, role: 'assistant', text: '结论：与桌面连续正文一致', turn: 1 }),
  ]);

  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.key, 'turn-1');
  assert.equal(turns[0]?.turn, 1);
  assert.equal(turns[0]?.user?.text, '查一下');
  assert.deepEqual(turns[0]?.replies.map((m) => m.text), ['先看投影位置', '结论：与桌面连续正文一致']);
  assert.equal(turns[0]?.closing?.text, '结论：与桌面连续正文一致');
  assert.equal(turns[0]?.final?.id, turns[0]?.closing?.id);
  assert.deepEqual(turns[0]?.steps.map((step) => step.role), ['tool']);
  assert.deepEqual(turns[0]?.process?.steps.map((step) => step.seq), [3]);
  assert.equal(processGroupTitle(turns[0]!.process!), '运行命令');
});

test('a new user prompt starts a new group and mid-turn steering stays in the running turn', () => {
  const turns = groupTurns([
    message({ seq: 1, role: 'user', text: '第一轮' }),
    message({ seq: 2, role: 'assistant', text: '答复一', turn: 1 }),
    message({ seq: 3, role: 'tool', toolName: 'bash', turn: 1 }),
    message({ seq: 4, role: 'user', text: '顺便看一下错误日志' }), // steering: next tagged entry is still turn 1
    message({ seq: 5, role: 'assistant', text: '补充日志结论', turn: 1 }),
    message({ seq: 6, role: 'user', text: '第二轮' }),
    message({ seq: 7, role: 'assistant', text: '答复二', turn: 2 }),
  ]);

  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.key, 'turn-1');
  assert.equal(turns[0]?.closing?.text, '补充日志结论');
  assert.ok(turns[0]?.steps.some((step) => step.seq === 4 && step.role === 'user'));
  assert.deepEqual(turns[0]?.replies.map((m) => m.seq), [2, 5]);
  assert.equal(turns[1]?.user?.text, '第二轮');
  assert.equal(turns[1]?.closing?.text, '答复二');
});

test('a new prompt owns the running state without reactivating the previous reply', () => {
  const turns = groupTurns([
    message({ seq: 1, role: 'user', text: '第一轮' }),
    message({ seq: 2, role: 'assistant', text: '已完成的第一轮答复', turn: 1 }),
    message({ seq: 3, role: 'user', text: '第二轮' }),
  ]);

  assert.equal(runningTurnIndex(turns, true), 1);
  assert.equal(turns[0]?.closing?.text, '已完成的第一轮答复');
  assert.equal(turns[1]?.closing, undefined);
  assert.equal(runningTurnIndex(turns, false), -1);
});

test('an active reply with content remains the running turn', () => {
  const turns = groupTurns([
    message({ seq: 1, role: 'user', text: '第一轮' }),
    message({ seq: 2, role: 'assistant', text: '正在回复' }),
  ]);

  assert.equal(runningTurnIndex(turns, true), 0);
  assert.equal(runningTurnIndex([], true), -1);
});

test('a page that starts mid-turn keeps its untagged partial turn separate from the next tagged turn', () => {
  const turns = groupTurns([
    message({ seq: 7, role: 'assistant', text: '上一轮中段说明' }),
    message({ seq: 8, role: 'assistant', text: '上一轮结论' }),
    message({ seq: 10, role: 'user', text: '下一个问题' }),
    message({ seq: 11, role: 'assistant', text: '新一轮答复', turn: 3 }),
  ]);

  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.user, undefined);
  assert.deepEqual(turns[0]?.replies.map((m) => m.seq), [7, 8]);
  assert.equal(turns[0]?.closing?.seq, 8);
  assert.equal(turns[1]?.key, 'turn-3');
  assert.equal(turns[1]?.user?.seq, 10);
  assert.equal(turns[1]?.closing?.text, '新一轮答复');
});

test('untagged entries before the first tagged turn do not steal the next turn key', () => {
  const turns = groupTurns([
    message({ seq: 7, role: 'tool', toolName: 'bash', turn: undefined }),
    message({ seq: 8, role: 'assistant', text: '上一轮尾部' }),
    message({ seq: 9, role: 'tool', toolName: 'read', turn: 2 }),
    message({ seq: 10, role: 'assistant', text: '第二轮结论', turn: 2 }),
  ]);

  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.key, 'seq-7');
  assert.equal(turns[0]?.closing?.seq, 8);
  assert.deepEqual(turns[0]?.steps.map((s) => s.seq), [7]);
  assert.deepEqual(turns[1]?.steps.map((s) => s.seq), [9]);
  assert.equal(turns[1]?.key, 'turn-2');
  assert.equal(turns[1]?.closing?.text, '第二轮结论');
});

test('empty assistant fragments and delivery-only pseudo messages never become closing replies', () => {
  const image = {
    attachmentId: 'att_1',
    kind: 'image' as const,
    name: 'a.png',
    mime: 'image/png',
    bytes: 12,
    source: 'deliverable',
    state: 'known',
  };
  const turns = groupTurns([
    message({ seq: 1, role: 'user', text: '出图' }),
    message({ seq: 2, role: 'assistant', text: '   ' }),
    message({ seq: 3, role: 'assistant', text: '', delivery: true, attachments: [image] }),
    message({ seq: 4, role: 'assistant', text: '', attachments: [image] }),
    message({ seq: 5, role: 'assistant', text: '图已生成', id: 'msg-final', idPersistent: true }),
  ]);

  assert.equal(turns[0]?.attachments.length, 1);
  assert.deepEqual(turns[0]?.replies.map((m) => m.seq), [5]);
  assert.equal(turns[0]?.closing?.id, 'msg-final');

  const deliveryOnly = groupTurns([
    message({ seq: 1, role: 'user', text: '出文件' }),
    message({ seq: 2, role: 'assistant', text: '', delivery: true, attachments: [image] }),
  ]);
  assert.equal(deliveryOnly[0]?.closing, undefined);
  assert.equal(deliveryOnly[0]?.replies.length, 0);
  assert.equal(deliveryOnly[0]?.attachments.length, 1);
});

test('screenshot regression: tool groups never split seven visible paragraphs, and speech covers all of them', () => {
  const entries: MobileMessage[] = [message({ seq: 1, role: 'user', text: '提交 PR' })];
  let seq = 2;
  for (let step = 0; step < 6; step += 1) {
    entries.push(message({ seq: seq++, role: 'assistant', text: `第 ${step + 1} 段说明`, turn: 1, id: `a${step + 1}`, idPersistent: true }));
    const tools = step % 2 === 0 ? 2 : 3;
    for (let t = 0; t < tools; t += 1) {
      entries.push(message({ seq: seq++, role: 'tool', toolName: 'bash', summary: `git step ${step}-${t}`, turn: 1 }));
    }
  }
  entries.push(message({ seq: seq++, role: 'assistant', text: 'PR 已提交：lxy-app/dsh-connect#159\n\n- 标题：fix', turn: 1, id: 'a7', idPersistent: true }));

  const [turn] = groupTurns(entries);
  assert.equal(turn?.replies.length, 7);
  assert.deepEqual(turn?.replies.map((m) => m.text.slice(0, 4)), ['第 1 ', '第 2 ', '第 3 ', '第 4 ', '第 5 ', '第 6 ', 'PR 已']);
  assert.equal(turn?.process?.steps.length, 15);
  assert.equal(turn?.steps.length, 15);
  assert.ok(turn?.process?.steps.every((step) => step.role === 'tool'));
  assert.equal(turn?.closing?.id, 'a7');

  const markdown = turnReplyMarkdown(turn!);
  assert.ok(markdown.includes('第 1 段说明\n\n第 2 段说明'));
  assert.ok(markdown.includes('第 6 段说明\n\nPR 已提交'));
  assert.equal(markdown.length, turn!.replies.reduce((sum, m, i) => sum + m.text.length + (i > 0 ? 2 : 0), 0));

  const targets = turnSpeechTargets(turn!, { deviceId: 'd1', workspaceId: 'w1', sessionId: 's1' });
  assert.deepEqual(targets.map((t) => t.messageId), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']);
});

test('turnSpeechTargets only uses persistent reply ids and de-duplicates them', () => {
  const [turn] = groupTurns([
    message({ seq: 1, role: 'user', text: 'go' }),
    message({ seq: 2, role: 'assistant', text: '第一段', turn: 1, id: 'persistent-1', idPersistent: true }),
    message({ seq: 3, role: 'assistant', text: '临时片段', turn: 1, id: 'message-3' }),
    message({ seq: 4, role: 'assistant', text: '第二段', turn: 1, id: 'persistent-1', idPersistent: true }),
    message({ seq: 5, role: 'assistant', text: '第三段', turn: 1, id: 'persistent-2', idPersistent: true }),
  ]);
  assert.deepEqual(
    turnSpeechTargets(turn!, { deviceId: 'd', workspaceId: 'w', sessionId: 's' }).map((t) => t.messageId),
    ['persistent-1', 'persistent-2'],
  );
});

test('duration derives from the turn messages', () => {
  const turns = groupTurns([
    message({ seq: 1, role: 'user', text: '开始' }),
    message({ seq: 2, role: 'assistant', text: '完成' }),
  ]);

  assert.equal(turns[0]?.endedAt - (turns[0]?.startedAt ?? 0), 1_000);
});

test('a centered time divider only appears after a five-minute gap', () => {
  const base = Date.parse('2026-11-11T00:00:00.000Z');
  const at = (offsetMs: number) => base + offsetMs;

  assert.equal(shouldShowTimeDivider(undefined, { startedAt: at(0) }), true);
  assert.equal(shouldShowTimeDivider({ endedAt: at(0) }, { startedAt: at(2 * 60_000) }), false);
  assert.equal(shouldShowTimeDivider({ endedAt: at(0) }, { startedAt: at(5 * 60_000) }), true);
  assert.equal(shouldShowTimeDivider({ endedAt: at(0) }, { startedAt: at(0) }), false);
});

test('a missing timestamp never renders a divider', () => {
  assert.equal(shouldShowTimeDivider(undefined, { startedAt: 0 }), false);
  assert.equal(shouldShowTimeDivider({ endedAt: 0 }, { startedAt: 1_000 }), true);
});

test('group and process keys stay stable when more events or an older prompt arrive', () => {
  const tool = message({ seq: 20, role: 'tool', toolName: 'read', turn: 1 });
  const [before] = groupTurns([tool, message({ seq: 21, role: 'assistant', text: '结论', turn: 1 })]);
  const [after] = groupTurns([
    message({ seq: 19, role: 'user', text: '早到的提示词' }),
    tool,
    message({ seq: 21, role: 'assistant', text: '结论', turn: 1 }),
    message({ seq: 22, role: 'tool', toolName: 'bash', turn: 1 }),
  ]);

  assert.equal(before?.key, 'turn-1');
  assert.equal(after?.key, 'turn-1');
  assert.equal(before?.process?.key, after?.process?.key);
  assert.equal(after?.user?.seq, 19);
  assert.deepEqual(after?.process?.steps.map((s) => s.seq), [20, 22]);
});

test('process disclosure defaults open only while running and manual state wins', () => {
  assert.equal(processGroupOpen(undefined, true, true), true);
  assert.equal(processGroupOpen(undefined, true, false), false);
  assert.equal(processGroupOpen(undefined, false, true), false);
  assert.equal(processGroupOpen(false, true, true), false);
  assert.equal(processGroupOpen(true, false, false), true);
});

test('an assistant reply followed by a tool result stays visible outside the fold but is not closing', () => {
  const [turn] = groupTurns([
    message({ seq: 2, role: 'tool', toolName: 'read', turn: 1 }),
    message({ seq: 3, role: 'assistant', text: '我先检查', turn: 1 }),
    message({ seq: 4, role: 'tool', toolName: 'bash', turn: 1 }),
  ]);

  assert.equal(turn?.closing, undefined);
  assert.equal(turn?.final, undefined);
  assert.deepEqual(turn?.replies.map((m) => m.text), ['我先检查']);
  assert.deepEqual(turn?.process?.steps.map((step) => step.seq), [2, 4]);
  assert.equal(turnReplyMarkdown(turn!), '我先检查');
});

test('recentTurnMessages never slices through a turn and aligns history cursor to the first kept message', () => {
  const items: MobileMessage[] = [];
  let seq = 1;
  for (let turn = 1; turn <= 6; turn += 1) {
    items.push(message({ seq: seq++, role: 'user', text: `prompt ${turn}` }));
    for (let k = 0; k < 8; k += 1) {
      items.push(message({ seq: seq++, role: 'assistant', text: `turn ${turn} part ${k}`, turn }));
    }
  }
  const recent = recentTurnMessages(items, 30);
  assert.ok(recent.length >= 30);
  assert.equal(recent[0]?.role, 'user');
  const firstTurn = recent[0]?.text;
  assert.ok(firstTurn !== 'prompt 6' && firstTurn !== 'prompt 5');
  // Every assistant turn in the slice is complete (all 8 parts present).
  for (const turn of groupTurns(recent)) {
    if (turn.turn !== undefined) assert.equal(turn.replies.length, 8);
  }
});
test('turn lifecycle metadata supplies endReason, exact duration and error summary only for closed turns', () => {
  const messages = [
    message({ seq: 1, role: 'user', text: '提问' }),
    message({ seq: 3, role: 'assistant', text: '部分输出', turn: 1, id: 'a1', idPersistent: true }),
  ];
  const open = groupTurns(messages, [{ turn: 1, startSeq: 2 }]);
  assert.equal(open[0]?.endReason, undefined);

  const closed = groupTurns(messages, [
    { turn: 1, startSeq: 2, endSeq: 4, reason: 'interrupted', durationMs: 12_000 },
  ]);
  assert.equal(closed[0]?.endReason, 'interrupted');
  assert.equal(closed[0]?.turnEndSeq, 4);
  assert.equal(closed[0]?.durationMs, 12_000);
  assert.equal(closed[0]?.closing?.id, 'a1');

  const errored = groupTurns(messages, [
    { turn: 1, startSeq: 2, endSeq: 4, reason: 'error', durationMs: 9_000, errorMessage: '上游超时' },
  ]);
  assert.equal(errored[0]?.endReason, 'error');
  assert.equal(errored[0]?.endErrorMessage, '上游超时');
});
