import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { modelBrand } from '@shared/lib/model-brand';

for (const shell of ['mobile', 'mobile-harmony']) {
  test(`${shell} focused composers expose model, voice and attachment actions`, () => {
    for (const screen of ['chat-screen.tsx', 'new-session-screen.tsx']) {
      const source = readFileSync(new URL(`../../../${shell}/src/features/session/${screen}`, import.meta.url), 'utf8');
      assert.match(source, /focusedComposerActions/);
      assert.match(source, /<ModelIcon selection=\{modelCatalog\?\.effective\} name=\{currentModelName\} color=\{theme.text\}/);
      assert.doesNotMatch(source, /◈/);
      assert.match(source, /accessibilityLabel=\{`切换模型，当前 /);
      assert.match(source, /onPress=\{openModelSheet\}/);
      assert.match(source, /accessibilityLabel="更多输入选项"/);
      assert.match(source, /name=\{voice(?:\.voiceMode|Mode) \? 'keyboard' : 'voice'\}/);
    }
  });

  test(`${shell} model sheet provides configuration and real effort selection`, () => {
    const source = readFileSync(new URL(`../../../${shell}/src/features/session/model-sheet.tsx`, import.meta.url), 'utf8');
    assert.match(source, /<ModelIcon selection=\{route\} name=\{model.name\} color=\{theme.text\}/);
    assert.match(source, /accessibilityLabel="模型配置"/);
    assert.match(source, /accessibilityLabel="设置思考强度"/);
    assert.match(source, /accessibilityLabel="设置上下文窗口"/);
    assert.match(source, /type ModelSheetPage = 'catalog' \| 'configuration' \| 'effort' \| 'context'/);
    assert.match(source, /accessibilityLabel="思考强度自动"/);
    assert.match(source, /selectionForRoute\(catalog, catalog\.effective, catalog\.effective, effort\.id\)/);
    assert.match(source, /attempt\(selection\)/);
    assert.match(source, /setContextDrafts/);
    assert.match(source, /实际上下文窗口|实际请求仍使用桌面 DSH/);
    assert.doesNotMatch(source, /selectMobileSessionModel\([^\n]*contextWindow/);
  });
}

test('model identity takes precedence over gateways and falls back to display name, provider, then cube', () => {
  assert.equal(modelBrand({ provider: 'openai', model: 'DeepSeek-Flash' }), 'deepseek');
  assert.equal(modelBrand({ provider: 'router', model: 'moonshotai/kimi-k2.5' }), 'kimi');
  assert.equal(modelBrand({ provider: 'router', model: 'moonshot-v1-8k' }), 'kimi');
  assert.equal(modelBrand({ provider: 'deepseek', model: 'chat' }), 'deepseek');
  assert.equal(modelBrand({ provider: 'moonshot', model: 'chat' }), 'kimi');
  assert.equal(modelBrand({ provider: 'proxy', model: 'custom' }, 'Kimi K2'), 'kimi');
  assert.equal(modelBrand({ provider: 'proxy', model: 'custom' }, '深度求索 V3'), 'deepseek');
  assert.equal(modelBrand({ provider: 'proxy', model: 'claude-sonnet-4' }), 'claude');
  assert.equal(modelBrand({ provider: 'proxy', model: 'gpt-4o' }), 'openai');
  assert.equal(modelBrand({ provider: 'proxy', model: 'gemini-2.5-pro' }), 'gemini');
  assert.equal(modelBrand({ provider: 'proxy', model: 'qwen3-32b' }), 'qwen');
  assert.equal(modelBrand({ provider: 'proxy', model: 'kimiko' }), 'cube');
  assert.equal(modelBrand(), 'cube');
});
