import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

interface Claim { readonly token: string; submit(text: string, scope: unknown, attachments: unknown[]): Promise<{ kind: string; text?: string }> }
interface Source { readonly name: string;
  matchSpace(session: { sessionId: string }, token: string): { claim: Claim } | undefined;
  matchEnter(session: { sessionId: string }, line: string, signal: AbortSignal,
    envelope: { attachments: number }): Promise<{ claim: Claim } | undefined>;
  matchClaim(session: { sessionId: string }, token: string, signal: AbortSignal): Promise<Claim | undefined>;
}

async function retiredSource(): Promise<Source> {
  const source = ts.transpileModule(await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText
    .replace(/^export\s*\{\s*\};?\s*$/m, '');
  let found: Source | undefined;
  const storage = new Map<string, string>();
  const loader = { load(definition: { factory(require: () => unknown): { apply(ctx: unknown): void } }) {
    const react = { createElement: () => ({}), useCallback: () => {}, useEffect: () => {}, useRef: () => {}, useState: () => {} };
    definition.factory(() => react).apply({
      effect: (fn: () => unknown) => fn(),
      inputTriggers: { registerSource(item: Source) {
        if (item.name === 'dsh-connect-private-expert') found = item;
        return () => {};
      } },
      locale: { register: () => () => {}, bind: () => (key: string) =>
        key === 'legacyExpertRetired' || key === 'legacyExpertAttachments' ? '旧专家指令已退役' : key,
      subscribe: () => () => {} },
      slots: { inject: () => {} },
    });
  } };
  vm.runInNewContext(source, { window: { __ModuleLoader__: loader }, document: {
    createElement: () => ({ textContent: '', remove: () => {} }), head: { appendChild: () => {} },
  }, localStorage: {
    get length() { return storage.size; }, getItem: (key: string) => storage.get(key) ?? null,
    key: (index: number) => [...storage.keys()][index] ?? null,
    setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key),
  }, AbortSignal, console });
  assert.ok(found);
  return found;
}

const session = { sessionId: 'legacy-session' };
const obsolete = `/dsc-expert-${'a'.repeat(32)}`;

test('retired /expert and old private aliases claim inputs without invoking legacy RPC', async () => {
  const source = await retiredSource();
  for (const token of ['/expert', obsolete, '/dsc-expert-unknown']) {
    const space = source.matchSpace(session, token);
    assert.ok(space?.claim);
    const enter = await source.matchEnter(session, `${token} do not send`, new AbortController().signal, { attachments: 0 });
    assert.ok(enter?.claim);
    assert.equal((await enter.claim.submit('do not send', session, [])).kind, 'error');
    assert.match((await enter.claim.submit('do not send', session, [])).text ?? '', /已退役/);
    assert.ok(await source.matchClaim(session, token, new AbortController().signal));
  }
  assert.equal(await source.matchEnter(session, '/expertise not a command', new AbortController().signal, { attachments: 0 }), undefined);
  assert.equal(await source.matchEnter(session, '/dshc-expert-quality-mentor-abcdef123456 hello', new AbortController().signal,
    { attachments: 0 }), undefined);
});

test('retired legacy command with attachments fails before ordinary sink', async () => {
  const source = await retiredSource();
  await assert.rejects(() => source.matchEnter(session, '/expert x', new AbortController().signal, { attachments: 1 }), /退役/);
});
