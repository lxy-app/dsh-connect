import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

test('Client registers private-command protection, frozen-request recovery and historical warning', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  let definition: { factory(require: (id: string) => unknown): { apply(ctx: unknown): void } } | undefined;
  runInNewContext(source, { window: { __ModuleLoader__: { load: (value: typeof definition) => { definition = value; } } },
    document: { createElement: () => ({ textContent: '', remove: () => {} }), head: { appendChild: () => {} } } });
  assert.ok(definition);
  const slots = new Map<string, { id: string }>();
  const registrations: string[] = [];
  let privateSourceRegistered = false;
  const context = {
    inputTriggers: { registerSource: () => { privateSourceRegistered = true; return () => {}; } },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
    slots: { inject: (_key: string, callback: () => void) => callback(),
      register: (options: { name: string; id: string }) => {
        registrations.push(options.id); slots.set(options.name, options); return () => {}; } },
    effect: (register: () => void | (() => void)) => { register(); },
  };
  definition.factory(() => ({ createElement: () => null, useCallback: () => {}, useEffect: () => {},
    useRef: () => {}, useState: () => {} })).apply(context);
  assert.equal(privateSourceRegistered, true);
  assert.ok(registrations.includes('dsh-connect-generated-expert-picker'));
  assert.ok(registrations.includes('dsh-connect-expert-recovery'));
  assert.equal(registrations.includes('dsh-connect-expert-candidate-picker'), false);
  assert.ok(registrations.includes('dsh-connect-expert-warning'));
  // The historical warning is docked above the composer, never inside its 28px tool row.
  assert.equal(slots.get('conversation.input.left')?.id, 'dsh-connect-generated-expert-picker');
  assert.equal(slots.has('conversation.input.overlay'), false);
  assert.equal(slots.get('conversation.input.dock')?.id, 'dsh-connect-approval');
});
