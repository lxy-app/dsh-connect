import assert from 'node:assert/strict';
import test from 'node:test';

import { projectUserMessage } from '@shared/lib/expert-message';
import type { MobileMessage } from '@shared/types/mobile';

const command = `/dshc-expert-quality-mentor-${'a'.repeat(12)}`;

function message(expert?: MobileMessage['expert'], text = `${command} 请审阅方案`): MobileMessage {
  return { id: 'm1', seq: 1, role: 'user', text, occurredAt: new Date(0).toISOString(), ...(expert ? { expert } : {}) };
}

test('ready expert shows the Connector display name without changing the raw source', () => {
  const source = message({ command, displayName: '质量导师', status: 'ready' });
  assert.deepEqual(projectUserMessage(source), {
    kind: 'expert', label: '专家 · 质量导师', body: '请审阅方案', status: 'ready',
  });
  assert.equal(source.text, `${command} 请审阅方案`);
});

test('updated expert retains the current name with a weak revision hint', () => {
  assert.deepEqual(projectUserMessage(message({ command, displayName: '质量导师', status: 'updated' })), {
    kind: 'expert', label: '专家 · 质量导师 · 已更新', body: '请审阅方案', status: 'updated',
  });
});

test('unavailable expert keeps the raw command and explains the fallback', () => {
  const source = message({ command, status: 'unavailable' });
  assert.deepEqual(projectUserMessage(source), { kind: 'unavailable', text: source.text, hint: '无法读取该专家' });
});

test('missing or incomplete metadata always falls back to the unchanged text', () => {
  for (const source of [
    message(),
    message({ command, status: 'ready' }),
    message({ command, displayName: ' ', status: 'updated' }),
    message({ command: '/dshc-expert-invalid', displayName: '错误名称', status: 'ready' }, '/dshc-expert-invalid 正文'),
    message({ command, displayName: '错误名称', status: 'ready' }, `正文 ${command}`),
    message({ command, displayName: '错误名称', status: 'ready' }, `${command}x 正文`),
  ]) {
    assert.deepEqual(projectUserMessage(source), { kind: 'plain', text: source.text });
  }
});
