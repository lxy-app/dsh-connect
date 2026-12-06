import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

interface RefSource { readonly name: string; readonly codec: {
  clipboardText(ref: string): string;
  serialize(ref: string, signal: AbortSignal): Promise<string>;
} }

async function referenceSource(revision: string): Promise<RefSource> {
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
      connection: { rpc: { call: async (_channel: string, endpoint: string) => {
        assert.equal(endpoint, 'expert.creation.get');
        return { ok: true, value: { revision } };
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

test('short generated expert reference serializes to one exact revision-bound slash token', async () => {
  const source = await referenceSource(digest);
  assert.equal(source.codec.clipboardText(ref), '/dshc-expert-invalid');
  assert.equal(await source.codec.serialize(ref, new AbortController().signal),
    '/dshc-expert-quality-mentor-aaaaaaaaaaaa');
});

test('edited, malformed or aborted generated expert chip refuses serialization', async () => {
  const source = await referenceSource('b'.repeat(64));
  await assert.rejects(() => source.codec.serialize(ref, new AbortController().signal));
  await assert.rejects(() => source.codec.serialize('../escape@' + digest, new AbortController().signal));
  const abort = new AbortController(); abort.abort();
  await assert.rejects(() => source.codec.serialize(ref, abort.signal));
});
