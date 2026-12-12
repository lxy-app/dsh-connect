import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import type { CollapsibleMessageBody as Body } from '@shared/components/collapsible-message-body';
import * as collapseLogic from '@shared/lib/message-body-collapse';

const { MESSAGE_BODY_PREVIEW_HEIGHT, messageBodyOverflows } = collapseLogic;
const componentSource = readFileSync(
  new URL('../../../mobile-shared/components/collapsible-message-body.tsx', import.meta.url),
  'utf8',
);
const load = createRequire(import.meta.url);
const React = load('react') as typeof import('react');
const { Text, StyleSheet } = load('react-native-web');
const { renderToStaticMarkup } = load('react-dom/server') as { renderToStaticMarkup: (element: unknown) => string };

type HarnessState = { expanded: boolean; contentHeight: number };

function renderBody(state: HarnessState, streaming = false) {
  let stateIndex = 0;
  function useState<T>(initial: T): [T, (next: T | ((current: T) => T)) => void] {
    const index = stateIndex++;
    const current = (index === 0 ? state.expanded : state.contentHeight) as T;
    const setState = (next: T | ((current: T) => T)) => {
      const value = typeof next === 'function' ? (next as (current: T) => T)(current) : next;
      if (index === 0) state.expanded = value as boolean;
      else state.contentHeight = value as number;
    };
    return [current, setState];
  }
  const { outputText } = ts.transpileModule(componentSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {} as { CollapsibleMessageBody: typeof Body };
  runInNewContext(outputText, {
    exports,
    require: (id: string) => {
      if (id === 'react') return { ...React, useState };
      if (id === 'react-native') return load('react-native-web');
      if (id === '../lib/message-body-collapse') return collapseLogic;
      return load(id);
    },
  });
  const element = exports.CollapsibleMessageBody({
    children: React.createElement(Text, null, '完整 Markdown 正文'),
    afterBody: React.createElement(Text, null, '附件区'),
    streaming,
    textLength: 900,
    colors: { accent: '#248', textSecondary: '#777' },
  });
  return { element, html: renderToStaticMarkup(element) };
}

function bodyViewport(element: ReturnType<typeof Body>): ReturnType<typeof Body> {
  const fragmentChildren = (element.props as { children: ReturnType<typeof Body>[] }).children;
  const viewport = fragmentChildren[0];
  if (!viewport) throw new Error('missing body viewport');
  return viewport;
}

function bodyContent(element: ReturnType<typeof Body>): ReturnType<typeof Body> {
  return (bodyViewport(element).props as { children: ReturnType<typeof Body> }).children;
}

function bodyParts(element: ReturnType<typeof Body>) {
  const fragmentChildren = (element.props as { children: ReturnType<typeof Body>[] }).children;
  const viewport = bodyViewport(element);
  const content = bodyContent(element);
  const toggle = fragmentChildren[fragmentChildren.length - 1];
  if (!toggle) throw new Error('missing body toggle');
  return { viewport, content, toggle };
}

function layout(content: ReturnType<typeof Body>, height: number): void {
  (content.props as { onLayout: (event: { nativeEvent: { layout: { height: number } } }) => void }).onLayout({
    nativeEvent: { layout: { height } },
  });
}

test('message body collapse depends on measured overflow and never applies while streaming', () => {
  assert.equal(messageBodyOverflows(0, false), false);
  assert.equal(messageBodyOverflows(MESSAGE_BODY_PREVIEW_HEIGHT, false), false);
  assert.equal(messageBodyOverflows(MESSAGE_BODY_PREVIEW_HEIGHT + 1, false), false);
  assert.equal(messageBodyOverflows(MESSAGE_BODY_PREVIEW_HEIGHT + 2, false), true);
  assert.equal(messageBodyOverflows(MESSAGE_BODY_PREVIEW_HEIGHT * 4, true), false);
});

test('component executes measurement, repeated collapse and expansion, and streaming transitions', () => {
  const state: HarnessState = { expanded: false, contentHeight: 0 };
  let rendered = renderBody(state);
  assert.doesNotMatch(rendered.html, /展开长消息/);

  layout(bodyContent(rendered.element), 1_000);
  rendered = renderBody(state);
  let parts = bodyParts(rendered.element);
  assert.equal(StyleSheet.flatten(parts.viewport.props.style).height, MESSAGE_BODY_PREVIEW_HEIGHT);
  assert.equal(StyleSheet.flatten(parts.viewport.props.style).overflow, 'hidden');
  assert.equal(StyleSheet.flatten(parts.content.props.style).position, 'absolute');
  assert.match(rendered.html, /完整 Markdown 正文/);
  assert.match(rendered.html, /后续内容已收起/);
  assert.match(rendered.html, /aria-label="展开长消息"/);
  assert.ok(rendered.html.indexOf('完整 Markdown 正文') < rendered.html.indexOf('附件区'));
  assert.ok(rendered.html.indexOf('附件区') < rendered.html.indexOf('展开全文'));

  layout(parts.content, 1_000);
  rendered = renderBody(state);
  assert.match(rendered.html, /aria-label="展开长消息"/);
  bodyParts(rendered.element).toggle.props.onPress();
  assert.equal(state.expanded, true);

  rendered = renderBody(state);
  parts = bodyParts(rendered.element);
  assert.equal(StyleSheet.flatten(parts.viewport.props.style).height, undefined);
  assert.equal(StyleSheet.flatten(parts.content.props.style).position, undefined);
  assert.match(rendered.html, /aria-label="收起长消息"/);
  assert.doesNotMatch(rendered.html, /后续内容已收起/);
  parts.toggle.props.onPress();
  assert.equal(state.expanded, false);
  assert.match(renderBody(state).html, /aria-label="展开长消息"/);

  rendered = renderBody(state, true);
  assert.equal(StyleSheet.flatten(bodyViewport(rendered.element).props.style).height, undefined);
  assert.doesNotMatch(rendered.html, /展开长消息|后续内容已收起/);
  state.contentHeight = 100;
  assert.doesNotMatch(renderBody(state).html, /展开长消息|后续内容已收起/);
});

test('shared message body clips layout without truncating or duplicating its child', () => {
  assert.match(componentSource, /onLayout=\{\(event\) => setContentHeight\(event\.nativeEvent\.layout\.height\)\}/);
  assert.match(componentSource, /messageBodyOverflows\(contentHeight, streaming\)/);
  assert.match(componentSource, /collapsed && styles\.viewportCollapsed/);
  assert.match(componentSource, /height: MESSAGE_BODY_PREVIEW_HEIGHT, overflow: 'hidden'/);
  assert.match(componentSource, /style=\{collapsed \? styles\.contentCollapsed : undefined\}/);
  assert.match(componentSource, /contentCollapsed: \{ position: 'absolute', left: 0, right: 0, top: 0 \}/);
  assert.doesNotMatch(componentSource, /maxHeight: MESSAGE_BODY_PREVIEW_HEIGHT/);
  assert.match(componentSource, /accessibilityState=\{\{ expanded \}\}/);
  assert.ok(componentSource.indexOf('{afterBody}') < componentSource.indexOf('{collapsible ? ('));
  assert.match(componentSource, /后续内容已收起，展开继续阅读/);
  assert.match(componentSource, /展开全文（\$\{textLength\} 字）/);
  assert.doesNotMatch(componentSource, /numberOfLines|markdownToPlainText|\.slice\(|\.substring\(/);
});

test('both TurnCards keep the complete final Markdown and existing attachments/actions outside the viewport', () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const source = readFileSync(new URL(`../../../${shell}/src/components/turn-card.tsx`, import.meta.url), 'utf8');
    assert.match(source, /\{finalText \|\| group\.attachments\.length > 0 \? \([\s\S]*?<CollapsibleMessageBody/);
    assert.doesNotMatch(source, /\{finalText \? \(\s*<CollapsibleMessageBody/);
    assert.match(source, /<CollapsibleMessageBody[\s\S]*?>\s*\{finalText \? \(\s*<MarkdownText[\s\S]*?text=\{finalText\}[\s\S]*?<\/CollapsibleMessageBody>/);
    assert.match(source, /key=\{`\$\{playbackScope\}:turn-\$\{group\.key\}:final-\$\{group\.final\?\.id \?\? ''\}`\}/);
    assert.match(source, /streaming=\{running\}/);
    assert.match(source, /textLength=\{finalText\.length\}/);
    assert.ok(source.indexOf('afterBody={') < source.indexOf('<AttachmentGrid'));
    assert.ok(source.indexOf('<AttachmentGrid') < source.indexOf('</CollapsibleMessageBody>'));
    assert.ok(source.indexOf('</CollapsibleMessageBody>') < source.indexOf('<ReplyActionBar'));
    assert.match(source, /<MarkdownText streaming text=\{liveText\} \/>/);
    assert.match(source, /<ProcessGroupSection/);
    assert.doesNotMatch(source, /COLLAPSE_CHARS|renderedAsMarkdown|numberOfLines=\{14\}/);
  }
});

test('both chat screens preserve full assistant Markdown and scope expansion to the current message', () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const source = readFileSync(new URL(`../../../${shell}/src/features/session/chat-screen.tsx`, import.meta.url), 'utf8');
    assert.match(source, /<CollapsibleMessageBody[\s\S]*?<MarkdownText[\s\S]*?text=\{message\.text\}[\s\S]*?<\/CollapsibleMessageBody>/);
    assert.match(source, /key=\{`\$\{playbackScope\}:message-\$\{message\.id\}`\}/);
    assert.match(source, /streaming=\{streaming\}/);
    assert.match(source, /textLength=\{message\.text\.length\}/);
    assert.match(source, /<UserMessageText[\s\S]*?message=\{message\}[\s\S]*?streaming=\{streaming\}[\s\S]*?\/>/);
    assert.match(source, /<ReadAloudButton text=\{preview\}/);
    assert.ok(source.indexOf('afterBody={') < source.indexOf('<AttachmentGrid'));
    assert.ok(source.indexOf('<AttachmentGrid') < source.indexOf('</CollapsibleMessageBody>'));
    assert.doesNotMatch(source, /renderedAsMarkdown|numberOfLines=\{collapsible|message\.text\.length > 700/);
  }
});
