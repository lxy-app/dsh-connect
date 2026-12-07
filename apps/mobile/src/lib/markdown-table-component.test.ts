import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import type { ReactElement } from 'react';

import { Colors, Typography } from '../constants/theme';
import * as markdownParser from './markdown';
import type { MarkdownBlock } from './markdown';
import * as tableLayout from '@shared/lib/markdown-table-layout';

const load = createRequire(import.meta.url);
const React = load('react') as typeof import('react');
const ReactNativeWeb = load('react-native-web');
const { renderToStaticMarkup } = load('react-dom/server') as {
  renderToStaticMarkup: (element: unknown) => string;
};
const mainSource = readFileSync(new URL('../components/markdown.tsx', import.meta.url), 'utf8');
const componentSource = mainSource.replace('function MarkdownTable({', 'export function MarkdownTable({');
const { outputText } = ts.transpileModule(componentSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
});

type TableBlock = Extract<MarkdownBlock, { type: 'table' }>;
type TableComponent = (props: { block: TableBlock; context: unknown }) => ReactElement;
type LayoutEvent = { nativeEvent: { layout: { width: number } } };
type ScrollProps = {
  horizontal?: boolean;
  alwaysBounceHorizontal?: boolean;
  scrollEnabled?: boolean;
  showsHorizontalScrollIndicator?: boolean;
  onLayout: (event: LayoutEvent) => void;
  children: ReactElement;
};

const wideBlock: TableBlock = {
  type: 'table',
  align: ['left', 'left', 'left', 'left', 'right', 'left'],
  header: ['序号', '项目', '类型', '状态', '数量', '备注'],
  rows: [['1', '示例项目名称', '数据治理', '已完成', '12', '这是一段用于验证宽表格的较长备注内容']],
};
const narrowBlock: TableBlock = {
  type: 'table',
  align: ['left', 'right'],
  header: ['科目', '用时'],
  rows: [['听力', '100 分钟']],
};
const inlineBlock: TableBlock = {
  type: 'table',
  align: ['left', 'left', 'left', 'left'],
  header: ['粗体', '链接', '代码', '图片'],
  rows: [[
    '**短**',
    `[短](https://example.com/${'segment/'.repeat(40)})`,
    '`短`',
    '![短](dsh-attachment://att_123)',
  ]],
};
const context = {
  theme: Colors.dark,
  color: Colors.dark.text,
  attachments: [],
  attachmentAuth: null,
};

function renderTable(block: TableBlock, state: { viewportWidth: number }): ReactElement {
  function useState<T>(initial: T): [T, (next: T | ((current: T) => T)) => void] {
    let current = state.viewportWidth as T;
    const setState = (next: T | ((current: T) => T)) => {
      current = typeof next === 'function' ? (next as (current: T) => T)(current) : next;
      state.viewportWidth = current as number;
    };
    return [current, setState];
  }
  const exports = {} as { MarkdownTable: TableComponent };
  runInNewContext(outputText, {
    exports,
    require: (id: string) => {
      if (id === 'react') return { ...React, useState, useMemo: <T,>(factory: () => T) => factory() };
      if (id === 'react-native') return ReactNativeWeb;
      if (id === '@/lib/markdown') return markdownParser;
      if (id === '@/constants/theme') return { Typography };
      if (id === '@/components/attachment-image') return { AttachmentImage: () => null };
      if (id === '@/hooks/use-app-theme') return { useAppTheme: () => Colors.dark };
      if (id === '@/lib/attachment-loading') return { attachmentIdFromHref: () => undefined };
      if (id === '@shared/lib/markdown-table-layout') return tableLayout;
      return load(id);
    },
  });
  return exports.MarkdownTable({ block, context });
}

function scrollProps(element: ReactElement): ScrollProps {
  return element.props as ScrollProps;
}

function contentProps(element: ReactElement): { style: unknown; children: ReactElement[] } {
  return scrollProps(element).children.props as { style: unknown; children: ReactElement[] };
}

function flatten(style: unknown): Record<string, unknown> {
  return ReactNativeWeb.StyleSheet.flatten(style) as Record<string, unknown>;
}

function viewProps(element: ReactElement): { style?: unknown; children?: unknown } {
  return element.props as { style?: unknown; children?: unknown };
}

function measure(element: ReactElement, width: number): void {
  scrollProps(element).onLayout({ nativeEvent: { layout: { width } } });
}

test('table component switches horizontal scrolling from actual viewport and content widths', () => {
  const state = { viewportWidth: 0 };
  let element = renderTable(wideBlock, state);
  assert.equal(scrollProps(element).horizontal, true);
  assert.equal(scrollProps(element).alwaysBounceHorizontal, false);
  assert.equal(scrollProps(element).scrollEnabled, false);
  assert.equal(scrollProps(element).showsHorizontalScrollIndicator, false);

  measure(element, 320);
  element = renderTable(wideBlock, state);
  assert.equal(scrollProps(element).scrollEnabled, true);
  assert.equal(scrollProps(element).showsHorizontalScrollIndicator, true);
  assert.ok(Number(flatten(contentProps(element).style).width) > 320);
  assert.match(renderToStaticMarkup(element), /示例项目名称/);
  assert.match(renderToStaticMarkup(element), /较长备注内容/);

  element = renderTable(narrowBlock, state);
  assert.equal(scrollProps(element).scrollEnabled, false);
  assert.equal(scrollProps(element).showsHorizontalScrollIndicator, false);
  assert.equal(flatten(contentProps(element).style).width, 320);
  assert.match(renderToStaticMarkup(element), /100 分钟/);

  measure(element, 321);
  element = renderTable(narrowBlock, state);
  assert.equal(scrollProps(element).scrollEnabled, false);
  assert.equal(flatten(contentProps(element).style).width, 321);
});

test('long Markdown destinations and markers do not create false wide tables', () => {
  const element = renderTable(inlineBlock, { viewportWidth: 320 });

  assert.equal(scrollProps(element).scrollEnabled, false);
  assert.equal(scrollProps(element).showsHorizontalScrollIndicator, false);
  assert.equal(flatten(contentProps(element).style).width, 320);
  const html = renderToStaticMarkup(element);
  assert.match(html, /短/);
  assert.doesNotMatch(html, /segment\/segment/);
});

test('table header and body cells use explicit readable widths and comfortable header height', () => {
  const state = { viewportWidth: 320 };
  const element = renderTable(wideBlock, state);
  const headerRow = contentProps(element).children[0]!;
  const headerCells = viewProps(headerRow).children as ReactElement[];
  const firstHeaderStyle = flatten(viewProps(headerCells[0]!).style);

  assert.equal(firstHeaderStyle.minHeight, 48);
  assert.equal(firstHeaderStyle.paddingVertical, 12);
  assert.equal(firstHeaderStyle.justifyContent, 'center');
  assert.equal(firstHeaderStyle.paddingHorizontal, 12);
  assert.ok(Number(firstHeaderStyle.width) >= 72);

  const bodyRows = contentProps(element).children[1]! as unknown as ReactElement[];
  const firstBodyCells = viewProps(bodyRows[0]!).children as ReactElement[];
  assert.equal(flatten(viewProps(firstBodyCells[0]!).style).width, firstHeaderStyle.width);
  assert.equal(flatten(viewProps(firstBodyCells[0]!).style).paddingVertical, 10);
});

test('Harmony and primary shells keep the same Markdown table renderer', () => {
  const harmonySource = readFileSync(
    new URL('../../../mobile-harmony/src/components/markdown.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(harmonySource, mainSource);

  const harmonyParser = readFileSync(
    new URL('../../../mobile-harmony/src/lib/markdown.ts', import.meta.url),
    'utf8',
  );
  const mainParser = readFileSync(new URL('./markdown.ts', import.meta.url), 'utf8');
  assert.equal(harmonyParser, mainParser);
});
