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
const defaults: ComponentProps<typeof Button> = {
  colors: { accent: '#F4F6F8', onAccent: '#171A1F' },
  busy: false,
  onPress() {},
};

function render(overrides: Partial<ComponentProps<typeof Button>> = {}): string {
  return renderToStaticMarkup(React.createElement(component.StopExecutionButton, { ...defaults, ...overrides }));
}

test('stop execution has a 44 by 44 target and a solid 14 by 14 square that contrasts in both color schemes', () => {
  const html = render();
  assert.match(html, /role="button"/);
  assert.match(html, /aria-label="停止当前执行"/);
  assert.doesNotMatch(html, />停止</);

  const element = component.StopExecutionButton(defaults);
  assert.equal(element.props.accessibilityHint, '仅取消当前会话的当前 Turn，不删除会话或已生成内容');
  assert.equal(element.props.accessibilityState.disabled, false);
  assert.equal(element.props.accessibilityState.busy, false);
  const style = StyleSheet.flatten(element.props.style({ pressed: false }));
  assert.equal(style.width, 44);
  assert.equal(style.height, 44);
  assert.equal(style.borderRadius, 22);
  assert.equal(style.borderWidth, undefined);
  assert.equal(style.borderColor, undefined);
  assert.equal(style.backgroundColor, defaults.colors.accent);
  const squareStyle = StyleSheet.flatten(element.props.children.props.style);
  assert.equal(squareStyle.width, 14);
  assert.equal(squareStyle.height, 14);
  assert.equal(squareStyle.borderRadius, 2);
  assert.equal(squareStyle.backgroundColor, defaults.colors.onAccent);

  const lightColors = { accent: '#232529', onAccent: '#FFFFFF' };
  const lightElement = component.StopExecutionButton({ ...defaults, colors: lightColors });
  const lightStyle = StyleSheet.flatten(lightElement.props.style({ pressed: false }));
  const lightSquareStyle = StyleSheet.flatten(lightElement.props.children.props.style);
  assert.equal(lightStyle.backgroundColor, lightColors.accent);
  assert.equal(lightSquareStyle.backgroundColor, lightColors.onAccent);
});

test('a pending cancellation exposes busy and disabled state while retaining its accessible name', () => {
  const html = render({ busy: true });
  assert.match(html, /aria-label="正在停止当前执行"/);
  assert.match(html, /aria-disabled="true"/);
  assert.match(html, /正在停止当前执行/);

  const element = component.StopExecutionButton({ ...defaults, busy: true });
  assert.equal(element.props.disabled, true);
  assert.equal(element.props.accessibilityState.disabled, true);
  assert.equal(element.props.accessibilityState.busy, true);
});

test('both shells integrate one stop action into composer, voice and cancel-only layouts', () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const chat = readFileSync(new URL(`../../../${shell}/src/features/session/chat-screen.tsx`, import.meta.url), 'utf8');
    assert.match(chat, /import \{ StopExecutionButton \} from '@shared\/components\/stop-execution-button';/);
    assert.match(chat, /const showStop = canCancel && running;/);
    assert.match(chat, /const cancelling = cancellingScope === playbackScope;/);
    assert.match(chat, /const stopExecutionAction = showStop \? \(/);
    assert.match(chat, /<SessionHeader[\s\S]*?onRefresh=\{\(\) => void loadLatest\('refresh'\)\}\s*\/>/);
    assert.doesNotMatch(chat, /<\/SessionHeader>/);

    const composeBox = chat.indexOf('<View style={[styles.composeBox');
    const send = chat.indexOf('accessibilityLabel="发送"');
    const plus = chat.indexOf('accessibilityLabel="更多输入选项"');
    const inlineStop = chat.indexOf('{!voiceActive ? stopExecutionAction : null}');
    assert.ok(composeBox >= 0 && send >= 0 && plus >= 0 && inlineStop >= 0, shell);
    assert.ok(inlineStop > composeBox && inlineStop > send && inlineStop > plus, `${shell} keeps stop inside composeBox beside, not instead of, send or plus`);
    assert.equal(chat.match(/<StopExecutionButton/g)?.length, 1, `${shell} shares one stop action across prompt and cancel-only layouts`);
    assert.match(chat, /voiceActive && showStop[\s\S]*?pointerEvents="box-none"[\s\S]*?styles\.voiceStopExecutionAction[\s\S]*?\{stopExecutionAction\}/);
    assert.match(chat, /voiceStopExecutionAction:\s*\{\s*position: 'absolute',\s*zIndex: 3,\s*right: 20,\s*bottom: 16,\s*width: 44,\s*height: 44,/);
    assert.match(chat, /styles\.readOnlyBody[\s\S]*?styles\.readOnlyContent[\s\S]*?\{stopExecutionAction\}/);
    assert.match(chat, /voiceInput:\s*\{\s*flex: 1,\s*minWidth: 0,/);
    assert.doesNotMatch(chat, /styles\.stopExecutionAction/);
    assert.match(chat, /styles\.composerDock/);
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
