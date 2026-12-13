import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown[] } };
type Component = (props: { node: { data: { name: string; revision: string } }; raw: string }) => Element;

async function harness(result: { ok: true; value: unknown } | { ok: false }) {
  const source = ts.transpileModule(await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText
    .replace(/^export\s*\{\s*\};?\s*$/m, '');
  let rule: { order: number; match(text: string, from: number): unknown } | undefined;
  let component: Component | undefined;
  let state: unknown;
  let deps: readonly unknown[] | undefined;
  let effectCleanup: (() => void) | undefined;
  const disposers: (() => void)[] = [];
  const dictionaries: Record<string, string> = {};
  const calls: unknown[] = [];
  const requestedModules: string[] = [];
  const react = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Element =>
      ({ type, props: { ...(props ?? {}), children } }),
    useCallback: (fn: unknown) => fn,
    useRef: (value: unknown) => ({ current: value }),
    useState(initial: unknown) {
      if (state === undefined) state = initial;
      return [state, (next: unknown) => { state = typeof next === 'function' ? (next as (value: unknown) => unknown)(state) : next; }];
    },
    useEffect(fn: () => void | (() => void), nextDeps?: readonly unknown[]) {
      if (deps && nextDeps && deps.length === nextDeps.length && deps.every((value, index) => value === nextDeps[index])) return;
      effectCleanup?.();
      deps = nextDeps;
      effectCleanup = fn() ?? undefined;
    },
  };
  const loader = { load(definition: { factory(require: (id: string) => unknown): { apply(ctx: unknown): void } }) {
    definition.factory((id) => {
      requestedModules.push(id);
      if (id === 'react') return react;
      throw new Error('unexpected module');
    }).apply({
      get: (name: string) => name === 'uiConversation' ? { userText: {
        register(value: typeof rule) { rule = value; return () => {}; },
      } } : undefined,
      effect: (fn: () => unknown) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose as () => void); },
      inputTriggers: { registerSource: () => () => {} },
      locale: {
        register: (_ns: string, locale: string, dict: Record<string, string>) => { if (locale === 'zh') Object.assign(dictionaries, dict); return () => {}; },
        bind: () => (key: string) => dictionaries[key] ?? key,
        subscribe: () => () => {},
      },
      slots: {
        inject: (_key: string, callback: () => unknown) => { callback(); },
        register(options: { key?: string }, value: Component) {
          if (options.key === 'dshConnectExpert') component = value;
          return () => {};
        },
      },
      connection: { rpc: { call: async (_channel: string, endpoint: string, payload: unknown) => {
        assert.equal(endpoint, 'expert.presentation.get'); calls.push(payload); return result;
      } } },
    });
  } };
  vm.runInNewContext(source, { window: { __ModuleLoader__: loader }, document: {
    createElement: () => ({ textContent: '', remove: () => {} }), head: { appendChild: () => {} },
  }, localStorage: { getItem: () => null }, AbortSignal, console, setInterval, clearInterval });
  assert.ok(rule && component);
  assert.deepEqual(requestedModules, ['react']);
  return {
    rule: rule!, component: component!, calls,
    dispose() { effectCleanup?.(); for (const dispose of disposers) dispose(); },
  };
}

function findChip(tree: Element): Element | undefined {
  if (typeof tree.type === 'function' && tree.type.name === 'ExpertReferenceChip') {
    return findChip((tree.type as (props: Element['props']) => Element)(tree.props));
  }
  if (tree.props.className === 'dsc-reference-chip') return tree;
  for (const child of tree.props.children ?? []) {
    for (const nested of Array.isArray(child) ? child : [child]) {
      if (!nested || typeof nested !== 'object') continue;
      const found = findChip(nested as Element);
      if (found) return found;
    }
  }
  return undefined;
}

function chip(tree: Element): { label: string; title: string; tag: unknown; className: unknown } {
  const found = findChip(tree);
  assert.ok(found, 'local ExpertReferenceChip markup not found');
  return {
    label: (found.props.children ?? []).filter((child): child is string => typeof child === 'string').join(''),
    title: String(found.props.title), tag: found.type, className: found.props.className,
  };
}

const command = `/dshc-expert-quality-mentor-${'a'.repeat(12)}`;
const props = { node: { data: { name: 'quality-mentor', revision: 'a'.repeat(12) } }, raw: command };

test('desktop user-text rule wins at offset zero and never matches body or sentinel', async (t) => {
  const value = await harness({ ok: true, value: { status: 'ready', displayName: '质量导师' } });
  t.after(value.dispose);
  assert.equal(value.rule.order, 10);
  assert.deepEqual(JSON.parse(JSON.stringify(value.rule.match(`${command} 正文`, 0))), {
    id: 'dshConnectExpert', start: 0, end: command.length,
    data: { name: 'quality-mentor', revision: 'a'.repeat(12) },
  });
  assert.equal(value.rule.match(`正文 ${command}`, 0), undefined);
  assert.equal(value.rule.match(`${command} 正文`, 1), undefined);
  assert.equal(value.rule.match('/dshc-expert-invalid 正文', 0), undefined);
});

test('desktop chip starts neutral, resolves a friendly label and retains a raw selection source', async (t) => {
  const value = await harness({ ok: true, value: { status: 'ready', displayName: '质量导师' } });
  t.after(value.dispose);
  assert.equal(chip(value.component(props)).label, '专家');
  await new Promise((resolve) => setImmediate(resolve));
  const tree = value.component(props);
  assert.equal(chip(tree).label, '专家 · 质量导师');
  assert.equal(chip(tree).title, command);
  assert.equal(chip(tree).tag, 'span');
  assert.equal(chip(tree).className, 'dsc-reference-chip');
  assert.equal(JSON.stringify(tree).includes('dsc-generated-expert-copy-source'), true);
  assert.equal(JSON.stringify(tree).includes(command), true);
  assert.equal(value.calls.length, 1);
});

test('desktop chip marks an old revision and fails back to the raw command', async (t) => {
  const updated = await harness({ ok: true, value: { status: 'updated', displayName: '质量导师' } });
  t.after(updated.dispose);
  const pending = updated.component(props);
  assert.equal(chip(pending).label, '专家');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(chip(updated.component(props)).label, '专家 · 质量导师 · 已更新');

  const unavailable = await harness({ ok: false });
  t.after(unavailable.dispose);
  unavailable.component(props);
  await new Promise((resolve) => setImmediate(resolve));
  const tree = unavailable.component(props);
  assert.equal(chip(tree).label, command);
  assert.match(chip(tree).title, /无法读取该专家/);
});
