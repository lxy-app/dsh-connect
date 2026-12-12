import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

interface Element { readonly type: string | ((props: Record<string, unknown>) => unknown);
  readonly props: Record<string, unknown> & { readonly children?: readonly unknown[] } }
function nodes(input: unknown): Element[] {
  if (Array.isArray(input)) return input.flatMap(nodes);
  if (!input || typeof input !== 'object' || !('type' in input) || !('props' in input)) return [];
  const element = input as Element;
  return typeof element.type === 'function' ? nodes(element.type(element.props)) : [element, ...nodes(element.props.children)];
}

async function renderWarning(projection: unknown): Promise<{ warning: Element[]; calls: string[] }> {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  let definition: { factory(require: (id: string) => unknown): { apply(ctx: unknown): void } } | undefined;
  runInNewContext(source, { window: { __ModuleLoader__: { load: (value: typeof definition) => { definition = value; } } },
    document: { createElement: () => ({ textContent: '', remove: () => {} }), head: { appendChild: () => {} } },
    AbortSignal, setInterval: () => 1, clearInterval: () => {} });
  assert.ok(definition);
  const slots = new Map<string, (props: Record<string, unknown>) => unknown>();
  const calls: string[] = []; let state: unknown = null;
  const react = { createElement: (type: Element['type'], props: Record<string, unknown> | null, ...children: unknown[]): Element =>
    ({ type, props: { ...(props ?? {}), children } }), useEffect: (effect: () => unknown) => { effect(); },
    useState: () => [state, (value: unknown) => { state = value; }], useRef: () => ({}), useCallback: (callback: unknown) => callback };
  const context = {
    inputTriggers: { registerSource: () => () => {} },
    connection: { rpc: { call: async (_channel: string, endpoint: string) => {
      calls.push(endpoint);
      if (projection === null) throw new Error('RPC unavailable');
      return { ok: true, value: projection };
    } } },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
    slots: { inject: (_key: string, callback: () => void) => callback(),
      register: (options: { name: string; id?: string }, component: (props: Record<string, unknown>) => unknown) => {
        slots.set(options.id ?? options.name, component); return () => {};
      } },
    effect: (register: () => void | (() => void)) => { register(); },
  };
  definition.factory(() => react).apply(context);
  const component = slots.get('dsh-connect-expert-warning'); assert.ok(component);
  nodes(component({ sessionId: 's1' }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { warning: nodes(component({ sessionId: 's1' })), calls };
}

const expert = { expertId: 'pm', version: '1', sha256: 'a'.repeat(64) };
test('Existing desktop expert session displays historical status without a second send control', async () => {
  const { warning, calls } = await renderWarning({ sessionId: 's1', workspaceId: 'ws1', status: 'ready', current: expert });
  assert.deepEqual(warning.map((node) => node.type), ['div', 'div']);
  assert.equal(warning[0]?.props.className, 'dsc-session-dock-axis');
  assert.equal(warning[1]?.props.role, 'status');
  assert.equal(warning.some((node) => typeof node.props.onClick === 'function'), false);
  assert.ok(warning[1]?.props.children?.some((child) => typeof child === 'string' && child.includes('pm@1')));
  assert.ok(calls.length > 0);
  assert.ok(calls.every((name) => name === 'expert.session.get'));
});

test('Ordinary and explicitly cleared sessions show no status; unknown, pending clear and RPC failures warn', async () => {
  const ordinary = await renderWarning({ sessionId: 's1', workspaceId: 'ws1', status: 'ready' });
  assert.deepEqual(ordinary.warning, []);
  const standard = await renderWarning({ sessionId: 's1', workspaceId: 'ws1', status: 'ready', currentClear: true });
  assert.deepEqual(standard.warning, []);
  const pendingClear = await renderWarning({ sessionId: 's1', workspaceId: 'ws1', status: 'ready', pendingClear: true });
  assert.equal(pendingClear.warning[1]?.props.role, 'status');
  const unknown = await renderWarning({ sessionId: 's1', workspaceId: 'ws1', status: 'unknown' });
  assert.equal(unknown.warning[1]?.props.role, 'status');
  const failed = await renderWarning(null);
  assert.equal(failed.warning[1]?.props.role, 'status');
  assert.ok(failed.warning[1]?.props.children?.some((child) => typeof child === 'string' && child.includes('expertStatusUnavailable')));
});
