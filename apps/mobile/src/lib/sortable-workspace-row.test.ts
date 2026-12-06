import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { ComponentProps } from 'react';
import ts from 'typescript';

import type { SortableWorkspaceRow as Row } from '@shared/components/sortable-workspace-row';

const load = createRequire(import.meta.url);
const source = readFileSync(new URL('../../../mobile-shared/components/sortable-workspace-row.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
});
const rowModule = {} as { SortableWorkspaceRow: typeof Row };
runInNewContext(outputText, {
  exports: rowModule,
  require: (id: string) => {
    if (id === 'react-native') return load('react-native-web');
    if (id === '../lib/workspace-order') return load('../../../mobile-shared/lib/workspace-order');
    return load(id);
  },
});
const { renderToStaticMarkup } = load('react-dom/server');
const { createElement } = load('react');

const defaults: ComponentProps<typeof Row> = {
  name: 'Alpha',
  index: 0,
  count: 3,
  colors: {
    surface: '#ffffff', surfaceMuted: '#f4f4f4', accent: '#3355ff', accentSoft: '#e8edff',
    text: '#111111', textSecondary: '#777777', border: '#dddddd',
  },
  onReorder() {},
};

function render(index: number): string {
  return renderToStaticMarkup(createElement(rowModule.SortableWorkspaceRow, { ...defaults, index })) as string;
}

function action(html: string, label: string): string {
  const button = (html.match(/<button[^>]*>/g) ?? []).find((candidate) => candidate.includes(`aria-label="${label}"`));
  assert.ok(button, `missing action ${label}`);
  return button;
}

test('sortable workspace row exposes a dedicated handle and accessible move actions', () => {
  const html = render(1);
  assert.ok(html.includes('aria-label="拖动 Alpha 调整顺序"'));
  assert.ok(!action(html, '上移 Alpha').includes('aria-disabled="true"'));
  assert.ok(!action(html, '下移 Alpha').includes('aria-disabled="true"'));
});

test('sortable workspace row disables moves beyond the first and last positions', () => {
  const first = render(0);
  assert.ok(action(first, '上移 Alpha').includes('aria-disabled="true"'));
  assert.ok(!action(first, '下移 Alpha').includes('aria-disabled="true"'));

  const last = render(2);
  assert.ok(!action(last, '上移 Alpha').includes('aria-disabled="true"'));
  assert.ok(action(last, '下移 Alpha').includes('aria-disabled="true"'));
});
