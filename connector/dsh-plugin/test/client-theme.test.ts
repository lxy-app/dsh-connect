import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

type Element = { type: { name?: string } | string; props: Record<string, unknown> };
type Component = (props: Record<string, unknown>) => Element;
type Theme = { active: { colorScheme: 'light' | 'dark' } };

test('main and Session roots select the reactive Host color scheme', async () => {
  const source = ts.transpileModule(await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText
    .replace(/^export\s*\{\s*\};?\s*$/m, '');
  let mainRoot: Component | undefined;
  let sessionRoot: Component | undefined;
  let moduleInject: readonly string[] | undefined;
  const react = {
    createElement: (type: Element['type'], props: Record<string, unknown> | null, ...children: unknown[]): Element =>
      ({ type, props: { ...(props ?? {}), children } }),
    useCallback: (fn: unknown) => fn,
    useEffect: () => {},
    useRef: (value: unknown) => ({ current: value }),
    useState: (initial: unknown) => [initial, () => {}],
  };
  const loader = { load(definition: {
    factory(require: (id: string) => unknown): { inject: readonly string[]; apply(ctx: unknown): void };
  }) {
    const module = definition.factory((id) => {
      assert.equal(id, 'react');
      return react;
    });
    moduleInject = module.inject;
    module.apply({
      effect: (fn: () => unknown) => fn(),
      inputTriggers: { registerSource: () => () => {} },
      locale: { register: () => () => {}, bind: () => (key: string) => key, subscribe: () => () => {} },
      slots: {
        inject: (_key: string, callback: () => unknown) => { callback(); },
        register(options: { name: string; id?: string; key?: string }, component: Component) {
          if (options.name === 'main' && options.key === 'dsh-connect') mainRoot = component;
          if (options.id === 'dsh-connect-approval') sessionRoot = component;
          return () => {};
        },
      },
    });
  } };
  vm.runInNewContext(source, { window: { __ModuleLoader__: loader }, document: {
    createElement: () => ({ textContent: '', remove: () => {} }), head: { appendChild: () => {} },
  }, localStorage: { getItem: () => null }, AbortSignal, console, setInterval, clearInterval });
  assert.ok(mainRoot && sessionRoot);
  assert.ok(moduleInject?.includes('theme'));

  let theme: Theme = { active: { colorScheme: 'dark' } };
  const useTheme = <T,>(selector: (snapshot: Theme) => T): T => selector(theme);
  const main = mainRoot!({ useTheme });
  if (typeof main.type === 'string') assert.fail('main root did not render Connector');
  assert.equal(main.type.name, 'Connector');
  assert.equal(main.props.colorScheme, 'dark');
  const session = sessionRoot!({ sessionId: 'session-1', useTheme });
  if (typeof session.type === 'string') assert.fail('Session root did not render SessionApprovalDock');
  assert.equal(session.type.name, 'SessionApprovalDock');
  assert.equal(session.props.colorScheme, 'dark');
  assert.equal(session.props.sessionId, 'session-1');

  theme = { active: { colorScheme: 'light' } };
  assert.equal(mainRoot!({ useTheme }).props.colorScheme, 'light');
  assert.equal(sessionRoot!({ sessionId: 'session-1', useTheme }).props.colorScheme, 'light');
});
