import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import type { MessageFeedbackForm as Form } from '@shared/components/message-feedback-form';
import type { ReplyActionBar as ActionBar } from '@shared/components/reply-action-bar';
import type { ReplyVoiceButton as VoiceButton } from '@shared/components/reply-voice-button';
import type { VoiceControlAction } from '@shared/lib/voice-playback';
import * as feedbackLogic from '@shared/lib/message-feedback';

const load = createRequire(import.meta.url);
function loadComponent<T>(name: string): T {
  const source = readFileSync(new URL(`../../../mobile-shared/components/${name}.tsx`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {} as T;
  runInNewContext(outputText, {
    exports,
    require: (id: string) => {
      if (id === 'react-native') return load('react-native-web');
      if (id === '../lib/message-feedback') return feedbackLogic;
      return load(id);
    },
  });
  return exports;
}

const { ReplyActionBar } = loadComponent<{ ReplyActionBar: typeof ActionBar }>('reply-action-bar');
const { MessageFeedbackForm } = loadComponent<{ MessageFeedbackForm: typeof Form }>('message-feedback-form');
const { ReplyVoiceButton } = loadComponent<{ ReplyVoiceButton: typeof VoiceButton }>('reply-voice-button');
const actionSource = readFileSync(new URL('../../../mobile-shared/components/reply-action-bar.tsx', import.meta.url), 'utf8');
const formSource = readFileSync(new URL('../../../mobile-shared/components/message-feedback-form.tsx', import.meta.url), 'utf8');
const React = load('react') as typeof import('react');
const { renderToStaticMarkup } = load('react-dom/server') as { renderToStaticMarkup: (element: unknown) => string };
const colors = {
  surface: '#fff', surfaceMuted: '#eee', border: '#ddd', text: '#111', textSecondary: '#777',
  accent: '#248', accentSoft: '#def', onAccent: '#fff', success: '#080',
};
const Icon = ({ name, size }: { name: string; size?: number }) => React.createElement('span', { 'data-reply-icon': name, 'data-reply-icon-size': size });
const noopAsync = async () => undefined;

const voiceProps = {
  onStart: noopAsync, onPause: noopAsync, onResume: noopAsync, onStop: noopAsync,
  disabled: false, colors, Icon, notify() {},
};

function renderAction({ voiceAction = 'start', ...overrides }: { voiceAction?: VoiceControlAction } & Record<string, unknown> = {}): string {
  return renderToStaticMarkup(React.createElement(ReplyActionBar, {
    copyText: '最终回复原文', copy: async () => true, elapsed: '用时 3 秒',
    feedback: null, feedbackVisible: true, feedbackDisabled: false, feedbackBusy: false,
    onFeedback() {}, voiceButton: React.createElement(ReplyVoiceButton, { ...voiceProps, action: voiceAction }),
    colors, Icon, notify() {}, ...overrides,
  }));
}

test('reply action order is copy, positive, negative, read with time on the right and no visible voice text', () => {
  const html = renderAction({ voiceAction: 'pause' });
  const labels = ['复制回复', '点赞回复', '点踩回复', '暂停朗读'];
  const positions = labels.map((label) => html.indexOf(`aria-label="${label}"`));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert.ok(html.indexOf('暂停朗读') < html.indexOf('用时 3 秒'));
  for (const visibleLabel of ['>朗读<', '>暂停<', '>继续<']) assert.equal(html.includes(visibleLabel), false);
  assert.match(html, /aria-label="暂停朗读"/);
});

test('the wider speaker icon is one point shorter than the other reply icons', () => {
  const html = renderAction();
  const icons = [...html.matchAll(/data-reply-icon="([^"]+)" data-reply-icon-size="([^"]+)"/g)]
    .map((match) => [match[1], match[2]]);
  assert.deepEqual(icons, [['copy', '16'], ['thumbUp', '16'], ['thumbDown', '16'], ['read', '15']]);
});

test('feedback can be hidden independently and copy/read remain available without prompt scope', () => {
  const html = renderAction({ feedbackVisible: false, voiceAction: 'resume' });
  assert.match(html, /复制回复/);
  assert.match(html, /继续朗读/);
  assert.doesNotMatch(html, /点赞回复|点踩回复|撤销点赞|撤销点踩/);
});

test('selected rating exposes撤销 and preparing exposes a busy cancel control', () => {
  const html = renderAction({
    feedback: { messageId: 'msg-1', rating: 'positive', version: 'v1', createdAt: 1, updatedAt: 1 },
    voiceAction: 'cancel',
  });
  assert.match(html, /aria-label="撤销点赞"/);
  assert.match(html, /aria-label="取消朗读准备"/);
  assert.match(actionSource, /accessibilityHint=\{hint\}/);
  assert.match(actionSource, /accessibilityState=\{\{ disabled, busy, selected \}\}/);
});

test('feedback form has seven cancellable radio categories, optional details and mandatory log notice', () => {
  const html = renderToStaticMarkup(React.createElement(MessageFeedbackForm, {
    draft: { messageId: 'msg-1', rating: 'negative', category: 'task-result' as const, note: '结果不完整' },
    busy: false, colors, bottomInset: 20, onChange() {}, onCancel() {}, onSubmit() {},
  }));
  assert.match(html, /提交内容会包括当前对话日志/);
  assert.equal((html.match(/role="radio"/g) ?? []).length, 7);
  for (const label of ['任务结果', '指令理解与遵循', '产品功能与交互', '稳定性和速度', '资源使用与费用', '安全隐私与权限', '其他']) {
    assert.match(html, new RegExp(`aria-label="${label}"`));
  }
  assert.match(html, /详情（选填）/);
  assert.match(html, /结果不完整/);
  assert.match(formSource, /accessibilityHint="再次点击可取消选择"/);
});

test('both TurnCards keep read-aloud inside the footer and pass all persistent turn replies for DSH playback', () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const source = readFileSync(new URL(`../../../${shell}/src/components/turn-card.tsx`, import.meta.url), 'utf8');
    assert.ok(source.indexOf('<ReadAloudButton') > source.indexOf('<ReplyActionBar'));
    assert.match(source, /targets=\{!running \? speechTargets : undefined\}/);
    assert.match(source, /target=\{!running && firstSpeechTarget \? firstSpeechTarget : undefined\}/);
    assert.match(source, /text=\{speechPreview\}/);
    assert.match(source, /copyText=\{replyMarkdown\}/);
    assert.match(source, /onFeedback\(closing\.id, rating\)/);
    assert.match(source, /feedbackVisible=\{feedbackVisible && !running && closing\?\.idPersistent === true\}/);
    assert.ok(source.indexOf('<CollapsibleMessageBody') < source.indexOf('<ReplyActionBar'));
    assert.equal(source.includes('copyText={preview}'), false);
  }
});

test('feedback drafts are isolated by session without a setState effect', () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const source = readFileSync(new URL(`../../../${shell}/src/features/session/chat-screen.tsx`, import.meta.url), 'utf8');
    assert.match(source, /setFeedbackDraftScope\(playbackScope\)/);
    assert.match(source, /feedbackDraftScope === playbackScope \? feedbackDraft : null/);
    assert.match(source, /const draft = activeFeedbackDraft/);
    assert.doesNotMatch(source, /useEffect\(\(\) => \{ setFeedbackDraft\(null\); \}/);
  }
});

test('active playback uses a five-bar wave, including stop-only speech, and pause shows play', () => {
  for (const action of ['pause', 'stop'] as const) {
    const html = renderAction({ voiceAction: action });
    assert.match(html, action === 'pause' ? /aria-label="暂停朗读"/ : /aria-label="停止朗读"/);
    assert.equal(html.match(/scaleY\(/g)?.length, 5);
    assert.doesNotMatch(html, /data-reply-icon="(play|stop|read)"/);
  }
  const paused = renderAction({ voiceAction: 'resume' });
  assert.match(paused, /data-reply-icon="play"/);
  assert.doesNotMatch(paused, /scaleY\(/);
});

test('one button handles taps, holding and accessible stop without stopping a different reply', () => {
  const calls: string[] = [];
  const button = (action: VoiceControlAction, disabled = false) => ReplyVoiceButton({
    ...voiceProps, action, disabled,
    onStart: async () => { calls.push('start'); },
    onPause: async () => { calls.push('pause'); },
    onResume: async () => { calls.push('resume'); },
    onStop: async () => { calls.push('stop'); },
  }).props;
  for (const action of ['start', 'pause', 'resume', 'stop', 'cancel'] as const) {
    button(action).onPress();
  }
  assert.deepEqual(calls, ['start', 'pause', 'resume', 'stop', 'stop']);
  calls.length = 0;
  button('start').onLongPress();
  button('pause', true).onLongPress();
  assert.equal(calls.length, 0);
  for (const action of ['pause', 'resume', 'stop'] as const) {
    const control = button(action);
    assert.equal(control.delayLongPress, 550);
    control.onLongPress();
  }
  button('resume').onAccessibilityAction({ nativeEvent: { actionName: 'stop' } });
  assert.deepEqual(calls, ['stop', 'stop', 'stop', 'stop']);
});

test('neither chat shell mounts a separate playback bar or tracks playback offsets', () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const source = readFileSync(new URL(`../../../${shell}/src/features/session/chat-screen.tsx`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /ReplyPlaybackBar|locatePlayingReply|turnOffsets/);
  }
});
