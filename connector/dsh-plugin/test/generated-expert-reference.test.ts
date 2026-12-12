import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

interface RefSource { readonly name: string; readonly codec: {
  clipboardText(ref: string): string;
  serialize(ref: string, signal: AbortSignal): Promise<string>;
} }

/** `check` answers the pre-send gate exactly as the Host RPC would. */
async function referenceSource(check: (name: string, revision: string) => { ok: true } | { ok: false; code: string }): Promise<RefSource> {
  const source = ts.transpileModule(await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText
    .replace(/^export\s*\{\s*\};?\s*$/m, '');
  let found: RefSource | undefined;
  const loader = { load(definition: { factory(require: () => unknown): { apply(ctx: unknown): void } }) {
    const react = { createElement: () => ({}), useCallback: () => {}, useEffect: () => {}, useRef: () => {}, useState: () => {} };
    definition.factory(() => react).apply({
      effect: (fn: () => unknown) => fn(),
      inputTriggers: { registerSource(item: RefSource) {
        if (item.name === 'dsh-connect-generated-expert-ref') found = item;
        return () => {};
      } },
      locale: { register: () => () => {}, bind: () => (key: string) => key, subscribe: () => () => {} },
      slots: { inject: () => {} },
      connection: { rpc: { call: async (_channel: string, endpoint: string, payload: unknown) => {
        assert.equal(endpoint, 'expert.invocation.check');
        const { name, revision } = payload as { name: string; revision: string };
        const result = check(name, revision);
        return result.ok ? { ok: true, value: { revision } } : { ok: false, error: { code: result.code, message: 'refused' } };
      } } },
    });
  } };
  vm.runInNewContext(source, { window: { __ModuleLoader__: loader }, document: {
    createElement: () => ({ textContent: '', remove: () => {} }), head: { appendChild: () => {} },
  }, localStorage: { getItem: () => null }, AbortSignal, console });
  assert.ok(found);
  return found;
}

const digest = 'a'.repeat(64);
const ref = `quality-mentor@${digest}`;

test('short generated expert reference serializes to one exact revision-bound slash token and separator', async () => {
  const source = await referenceSource(() => ({ ok: true }));
  assert.equal(source.codec.clipboardText(ref), '/dshc-expert-invalid');
  assert.equal(await source.codec.serialize(ref, new AbortController().signal),
    '/dshc-expert-quality-mentor-aaaaaaaaaaaa ');
});

test('the pre-send gate is asked for the exact name and full revision', async () => {
  const asked: string[] = [];
  const source = await referenceSource((name, revision) => { asked.push(`${name}@${revision}`); return { ok: true }; });
  await source.codec.serialize(ref, new AbortController().signal);
  assert.deepEqual(asked, [ref]);
});

test('changed, unavailable, malformed or aborted generated expert chips refuse serialization with their own reason', async () => {
  const changed = await referenceSource(() => ({ ok: false, code: 'expert_changed' }));
  await assert.rejects(() => changed.codec.serialize(ref, new AbortController().signal), /newExpertSendChanged/);
  const unavailable = await referenceSource(() => ({ ok: false, code: 'expert_unavailable' }));
  await assert.rejects(() => unavailable.codec.serialize(ref, new AbortController().signal), /newExpertSendUnavailable/);
  const unreachable = await referenceSource(() => ({ ok: false, code: 'gateway/internal' }));
  await assert.rejects(() => unreachable.codec.serialize(ref, new AbortController().signal), /newExpertSendUnavailable/);
  const source = await referenceSource(() => ({ ok: true }));
  await assert.rejects(() => source.codec.serialize('../escape@' + digest, new AbortController().signal), /newExpertSendInvalid/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(() => source.codec.serialize(ref, abort.signal), /newExpertSendAborted/);
});
