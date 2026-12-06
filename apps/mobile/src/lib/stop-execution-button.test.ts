import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import type { StopExecutionButton as Button } from '@shared/components/stop-execution-button';
import type { ComponentProps } from 'react';

const load = createRequire(import.meta.url);
const source = readFileSync(new URL('../../../mobile-shared/components/stop-execution-button.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
});
const component = {} as { StopExecutionButton: typeof Button };
runInNewContext(outputText, {
  exports: component,
  require: (id: string) => load(id === 'react-native' ? 'react-native-web' : id),
});

const React = load('react') as typeof import('react');
const { renderToStaticMarkup } = load('react-dom/server') as { renderToStaticMarkup: (element: unknown) => string };
const { StyleSheet } = load('react-native-web');
const Icon: ComponentProps<typeof Button>['Icon'] = ({ name, color, size }) => React.createElement('span', {
  'data-stop-icon': name,
  'data-color': color,
  'data-size': size,
});
const defaults: ComponentProps<typeof Button> = {
  Icon,
  colors: { danger: '#B93A45', dangerSoft: '#FCEAEC' },
  busy: false,
  onPress() {},
};

function render(overrides: Partial<ComponentProps<typeof Button>> = {}): string {
  return renderToStaticMarkup(React.createElement(component.StopExecutionButton, { ...defaults, ...overrides }));
}

test('stop execution is an independent dangerous action with a 44 by 44 target and clear accessibility copy', () => {
  const html = render();
  assert.match(html, /role="button"/);
  assert.match(html, /aria-label="停止当前执行"/);
  assert.match(html, /data-stop-icon="stop"/);
  assert.match(html, /data-color="#B93A45"/);
  assert.doesNotMatch(html, />停止</);

  const element = component.StopExecutionButton(defaults);
  assert.equal(element.props.accessibilityHint, '仅取消当前会话的当前 Turn，不删除会话或已生成内容');
  assert.equal(element.props.accessibilityState.disabled, false);
  assert.equal(element.props.accessibilityState.busy, false);
  const style = StyleSheet.flatten(element.props.style({ pressed: false }));
  assert.equal(style.width, 44);
  assert.equal(style.height, 44);
  assert.equal(style.borderRadius, 22);
  assert.equal(style.borderColor, defaults.colors.danger);
  assert.equal(style.backgroundColor, defaults.colors.dangerSoft);
});

test('a pending cancellation exposes busy and disabled state while retaining its accessible name', () => {
  const html = render({ busy: true });
  assert.match(html, /aria-label="正在停止当前执行"/);
  assert.match(html, /aria-disabled="true"/);
  assert.match(html, /正在停止当前执行/);
  assert.doesNotMatch(html, /data-stop-icon="stop"/);

  const element = component.StopExecutionButton({ ...defaults, busy: true });
  assert.equal(element.props.disabled, true);
  assert.equal(element.props.accessibilityState.disabled, true);
  assert.equal(element.props.accessibilityState.busy, true);
});

test('both shells move stop out of the header and keep it independent of prompt, send, plus and voice controls', () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const chat = readFileSync(new URL(`../../../${shell}/src/features/session/chat-screen.tsx`, import.meta.url), 'utf8');
    assert.match(chat, /import \{ StopExecutionButton \} from '@shared\/components\/stop-execution-button';/);
    assert.match(chat, /const showStop = canCancel && running;/);
    assert.match(chat, /const cancelling = cancellingScope === playbackScope;/);
    assert.match(chat, /<SessionHeader[\s\S]*?onRefresh=\{\(\) => void loadLatest\('refresh'\)\}\s*\/>/);
    assert.doesNotMatch(chat, /<\/SessionHeader>/);

    const send = chat.indexOf('accessibilityLabel="发送"');
    const plus = chat.indexOf('accessibilityLabel="更多输入选项"');
    const voice = chat.indexOf('styles.voiceActivePanel');
    const stop = chat.indexOf('<StopExecutionButton');
    assert.ok(send >= 0 && plus >= 0 && voice >= 0 && stop >= 0, shell);
    assert.ok(stop > send && stop > plus && stop > voice, `${shell} must render stop beside, not instead of, the existing controls`);
    assert.equal(chat.match(/<StopExecutionButton/g)?.length, 1, `${shell} shares one stop action across prompt and cancel-only layouts`);
    assert.match(chat, /styles\.composerDock/);
    assert.match(chat, /styles\.stopExecutionAction/);
    assert.match(chat, /busy=\{cancelling\}/);
    assert.match(chat, /onPress=\{cancel\}/);
  }
});

test('both shells confirm before cancelling and synchronously guard requests by session scope and request id', () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const chat = readFileSync(new URL(`../../../${shell}/src/features/session/chat-screen.tsx`, import.meta.url), 'utf8');
    const start = chat.indexOf('  const cancel = () => {');
    const end = chat.indexOf('\n  const startCloudVoice', start);
    const cancel = chat.slice(start, end);
    assert.ok(start >= 0 && end > start, shell);
    assert.match(chat, /cancelContext\.current = \{ scope: playbackScope, running, canCancel \}/);
    assert.match(chat, /mountedRef\.current = false/);
    assert.ok(cancel.indexOf("Alert.alert('停止当前执行？'") < cancel.indexOf('cancelMobileSession(serverUrl'));
    assert.match(cancel, /text: '继续执行', style: 'cancel'/);
    assert.match(cancel, /text: '停止',[\s\S]*style: 'destructive'/);
    assert.match(cancel, /if \(!mountedRef\.current \|\| current\.scope !== playbackScope \|\| !current\.running \|\| !current\.canCancel\) return;/);
    assert.match(cancel, /if \(cancelAttempt\.current\?\.scope === playbackScope\) return;/);
    assert.match(cancel, /const requestId = createRequestId\('mcan'\);/);
    assert.match(cancel, /cancelAttempt\.current = \{ scope: playbackScope, requestId \};/);
    assert.match(cancel, /setCancellingScope\(playbackScope\)/);
    assert.match(cancel, /requestId,/);
    assert.match(cancel, /if \(mountedRef\.current && cancelContext\.current\.scope === playbackScope/);
    assert.match(cancel, /Alert\.alert\('停止失败', describeMobileApiError\(cause\)\)/);
    assert.match(cancel, /if \(cancelAttempt\.current\?\.requestId !== requestId\) return;/);
    assert.match(cancel, /setCancellingScope\(\(current\) => current === playbackScope \? null : current\)/);
    assert.match(cancel, /loadLatest\('silent'\)/);
  }
});
