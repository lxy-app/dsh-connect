import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { deflateSync, crc32 } from 'node:zlib';
import ts from 'typescript';
import { generatedExpertPromptVerdict } from '../src/lib/generated-expert-prompt-guard.js';

/**
 * Integration test of the browser half against a model of the DSH composer.
 * The model follows the DSH 0.2.2-rc.5 sources this connector depends on
 * (`SessionInputShell`, `SubmitMachine`, `span-map`, `service.sendSession`):
 * detect coordinates count a chip as one U+FFFC, scoped events are revision
 * CAS edits of the text only, Enter adjudicates a leading `/` line and then
 * serializes every chip through its owner codec before one prompt carrying the
 * ordered attachments. It is not the real DSH runtime and proves no browser
 * behaviour of DSH itself.
 */

const SENTINEL = '/dshc-expert-invalid';
const EXPERT_SOURCE = 'dsh-connect-generated-expert-ref';
const SESSION = 'session-1';
const REVISIONS: Record<string, string> = {
  'quality-mentor': 'a'.repeat(64),
  'data-analyst': 'b'.repeat(64),
};

type Segment =
  | { readonly kind: 'text'; text: string }
  | { readonly kind: 'chip'; source: string; ref: string; label: string; clipboardText: string }
  | { readonly kind: 'quote'; text: string };

interface Attachment { readonly id: string; readonly kind: 'image' | 'file'; readonly name: string; readonly bytes: Buffer }
interface HostPart { readonly type: string; readonly text?: string; readonly attachment?: { readonly attachmentId: string; readonly name: string; readonly bytes: number } }
interface TriggerSource {
  readonly name: string; readonly trigger: string;
  matchEnter?(session: { sessionId: string }, line: string, signal: AbortSignal, envelope: { attachments: number }): Promise<unknown>;
  readonly codec?: { serialize(ref: string, signal: AbortSignal): Promise<string> };
}

/** A real, spec-shaped PNG: signature, IHDR, zlib-compressed RGBA scanlines, IEND. */
function pngBytes(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const scanlines = Buffer.alloc((width * 4 + 1) * height); // one filter byte and RGBA pixels per row
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function merge(segments: readonly Segment[]): Segment[] {
  const result: Segment[] = [];
  for (const segment of segments) {
    const last = result.at(-1);
    if (segment.kind === 'text' && last?.kind === 'text') last.text += segment.text;
    else result.push(segment.kind === 'text' ? { ...segment } : segment);
  }
  return result;
}

class ComposerModel {
  segments: Segment[] = [];
  attachments: Attachment[] = [];
  draftRev = 0;
  phase = 'plain';
  readonly prompts: { readonly content: readonly HostPart[]; readonly requestId: string }[] = [];
  readonly notices: string[] = [];
  #requests = 0;

  detect(): string {
    return this.segments.map((segment) => segment.kind === 'text' ? segment.text : '\uFFFC').join('');
  }

  clipboard(): string {
    return this.segments.map((segment) => segment.kind === 'chip' ? segment.clipboardText : segment.text).join('');
  }

  occurrences(): { source: string; ref: string; offset: number; length: number; label: string; clipboardText: string }[] {
    const result: { source: string; ref: string; offset: number; length: number; label: string; clipboardText: string }[] = [];
    let offset = 0;
    for (const segment of this.segments) {
      if (segment.kind === 'chip') {
        result.push({ source: segment.source, ref: segment.ref, offset, length: segment.clipboardText.length,
          label: segment.label, clipboardText: segment.clipboardText });
      }
      offset += segment.kind === 'chip' ? segment.clipboardText.length : segment.text.length;
    }
    return result;
  }

  quotes(): { offset: number; length: number; text: string }[] {
    const result: { offset: number; length: number; text: string }[] = [];
    let offset = 0;
    for (const segment of this.segments) {
      if (segment.kind === 'quote') result.push({ offset, length: segment.text.length, text: segment.text });
      offset += segment.kind === 'chip' ? segment.clipboardText.length : segment.text.length;
    }
    return result;
  }

  state(): { draft: string; draftRev: number; phase: string; attachmentIds: readonly string[];
    occurrences: ReturnType<ComposerModel['occurrences']> } {
    return { draft: this.clipboard(), draftRev: this.draftRev, phase: this.phase,
      attachmentIds: this.attachments.map((attachment) => attachment.id), occurrences: this.occurrences() };
  }

  snapshot(): { text: string; references: ReturnType<ComposerModel['occurrences']>; quotes: ReturnType<ComposerModel['quotes']> } {
    return { text: this.clipboard(), references: this.occurrences(), quotes: this.quotes() };
  }

  /** Remove and return everything before detect offset `at`; a chip is atomic and can only be addressed whole. */
  #take(at: number): Segment[] {
    const prefix: Segment[] = [];
    let position = 0;
    while (this.segments.length > 0) {
      const segment = this.segments[0]!;
      if (at <= position) break;
      if (segment.kind === 'text' && at < position + segment.text.length) {
        prefix.push({ kind: 'text', text: segment.text.slice(0, at - position) });
        this.segments[0] = { kind: 'text', text: segment.text.slice(at - position) };
        return prefix;
      }
      prefix.push(segment);
      this.segments.shift();
      position += segment.kind === 'text' ? segment.text.length : 1;
    }
    return prefix;
  }

  #replace(span: { start: number; end: number }, nodes: readonly Segment[]): boolean {
    if (span.start < 0 || span.start > span.end || span.end > this.detect().length) return false;
    const head = this.#take(span.start);
    this.#take(span.end - span.start);
    // The second take consumed exactly the span; what remains is the tail after it.
    this.segments = merge([...head, ...nodes, ...this.segments]);
    this.draftRev += 1;
    return true;
  }

  insertReference(reference: { source: string; ref: string; label: string; clipboardText: string },
    span: { start: number; end: number; draftRev: number }): boolean {
    if (this.phase !== 'plain' || span.draftRev !== this.draftRev) return false;
    const nodes: Segment[] = [{ kind: 'chip', ...reference }];
    if (this.detect().slice(span.end, span.end + 1) !== ' ') nodes.push({ kind: 'text', text: ' ' });
    return this.#replace(span, nodes);
  }

  insertText(text: string, span: { start: number; end: number; draftRev: number }): boolean {
    if (span.draftRev !== this.draftRev) return false;
    return this.#replace(span, text === '' ? [] : [{ kind: 'text', text }]);
  }

  bail(_scope: unknown, event: string, request: unknown): boolean {
    const value = request as { reference?: Parameters<ComposerModel['insertReference']>[0]; text?: string;
      span?: { start: number; end: number; draftRev: number } };
    if (value.span === undefined) return false;
    if (event === 'slash/input-insert-reference' && value.reference !== undefined) return this.insertReference(value.reference, value.span);
    if (event === 'slash/input-insert-text' && typeof value.text === 'string') return this.insertText(value.text, value.span);
    return false;
  }

  /** Native Send/Enter: adjudicate a leading `/` line, serialize chips, then submit once with the ordered attachments. */
  async submit(sources: readonly TriggerSource[]): Promise<'sent' | 'kept' | 'noop'> {
    if (this.phase !== 'plain') return 'noop';
    const draft = this.clipboard();
    if (draft.trim() === '' && this.attachments.length === 0) return 'noop';
    const occurrences = this.occurrences();
    const line = draft.trim();
    this.phase = 'sending';
    try {
      if (line.startsWith('/')) {
        for (const source of sources) {
          if (source.matchEnter === undefined || !line.startsWith(source.trigger)) continue;
          const outcome = await source.matchEnter({ sessionId: SESSION }, line, new AbortController().signal,
            { attachments: this.attachments.length });
          if (outcome !== undefined) throw new Error('model: a source claimed the expert line');
        }
      }
      let text = draft;
      for (const occurrence of [...occurrences].reverse()) {
        const owner = sources.find((source) => source.name === occurrence.source);
        if (owner?.codec === undefined) throw new Error(`no serializer for reference source "${occurrence.source}"`);
        const serialized = await owner.codec.serialize(occurrence.ref, new AbortController().signal);
        text = text.slice(0, occurrence.offset) + serialized + text.slice(occurrence.offset + occurrence.length);
      }
      text = text.trim();
      const content: HostPart[] = [
        ...this.attachments.map((attachment): HostPart => ({ type: attachment.kind,
          attachment: { attachmentId: attachment.id, name: attachment.name, bytes: attachment.bytes.length } })),
        ...(text === '' ? [] : [{ type: 'text', text }]),
      ];
      this.prompts.push({ content, requestId: `request-${++this.#requests}` });
    } catch (reason) {
      this.notices.push(typeof reason === 'object' && reason !== null && 'message' in reason ? String(reason.message) : String(reason));
      this.phase = 'plain';
      return 'kept';
    }
    this.segments = [];
    this.attachments = [];
    this.draftRev += 1;
    this.phase = 'plain';
    return 'sent';
  }
}

interface Element { readonly type: string | ((props: Record<string, unknown>) => unknown);
  readonly props: Record<string, unknown> & { readonly children?: readonly unknown[] } }

function walk(input: unknown, out: Element[] = []): Element[] {
  if (Array.isArray(input)) { for (const item of input) walk(item, out); return out; }
  if (!input || typeof input !== 'object' || !('type' in input) || !('props' in input)) return out;
  const element = input as Element;
  // Avatar hooks need component-local state and are exercised by expert-avatar-display.test.ts.
  if (typeof element.type === 'function' && element.type.name === 'GeneratedExpertAvatar') return out;
  if (typeof element.type === 'function') return walk(element.type(element.props), out);
  out.push(element);
  return walk(element.props.children, out);
}

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 4; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
};

/** Minimal hook runtime: state and refs persist per mounted component, setters re-render it. */
function createReact(): { react: Record<string, unknown>; mount(component: (props: Record<string, unknown>) => unknown, props: Record<string, unknown>): () => Element[] } {
  const stores = new Map<unknown, unknown[]>();
  let hooks: unknown[] = [];
  let cursor = 0;
  let tree: unknown;
  let mounted: (props: Record<string, unknown>) => unknown = () => null;
  let mountedProps: Record<string, unknown> = {};
  const instances = new Map<string, { open: boolean; props?: Record<string, unknown>; showModal(): void; close(): void; focus(): void }>();
  const render = (): void => {
    hooks = stores.get(mounted) ?? [];
    stores.set(mounted, hooks);
    cursor = 0;
    const root = mounted(mountedProps) as Element;
    tree = typeof root.type === 'function' ? root.type(root.props) : root;
  };
  const react = {
    createElement(type: Element['type'], raw: Record<string, unknown> | null, ...children: unknown[]): Element {
      const merged = { ...(raw ?? {}), children };
      const ref = (raw as { ref?: { current: unknown } } | null)?.ref;
      if (ref && typeof ref === 'object' && 'current' in ref && typeof type === 'string') {
        let instance = instances.get(type);
        if (instance === undefined) {
          instance = { open: false,
            showModal() { this.open = true; },
            close() { this.open = false; (this.props as { onClose?: () => void } | undefined)?.onClose?.(); },
            focus() {} };
          instances.set(type, instance);
        }
        instance.props = merged;
        ref.current = instance;
      }
      return { type, props: merged };
    },
    useState(initial: unknown): [unknown, (value: unknown) => void] {
      const store = hooks;
      const index = cursor++;
      if (index >= store.length) store[index] = initial;
      return [store[index], (value: unknown) => {
        const next = typeof value === 'function' ? (value as (previous: unknown) => unknown)(store[index]) : value;
        if (!Object.is(next, store[index])) { store[index] = next; render(); }
      }];
    },
    useRef(initial: unknown): { current: unknown } {
      const store = hooks;
      const index = cursor++;
      if (index >= store.length) store[index] = { current: initial };
      return store[index] as { current: unknown };
    },
    /** Run an effect only when its dependencies change, as React does. */
    useEffect(effect: () => unknown, deps?: readonly unknown[]): void {
      const store = hooks;
      const index = cursor++;
      const previous = store[index] as { deps?: readonly unknown[]; cleanup?: () => void } | undefined;
      const changed = previous === undefined || deps === undefined || previous.deps === undefined
        || deps.length !== previous.deps.length || deps.some((value, position) => !Object.is(value, previous.deps?.[position]));
      if (!changed) return;
      previous?.cleanup?.();
      const cleanup = effect();
      store[index] = { deps, ...(typeof cleanup === 'function' ? { cleanup: cleanup as () => void } : {}) };
    },
    useCallback(callback: unknown): unknown { return callback; },
  };
  return { react, mount(component, props) { mounted = component; mountedProps = props; render(); return () => walk(tree); } };
}

interface Harness {
  readonly composer: ComposerModel;
  readonly sources: TriggerSource[];
  readonly calls: { endpoint: string; payload: unknown }[];
  check: (name: string, revision: string) => { ok: true } | { ok: false; code: string };
  rejected: { reason: string; at: number } | null;
  render(): Element[];
  click(predicate: (element: Element) => boolean): Promise<void>;
  notice(): Element[];
  alerts(): Promise<string[]>;
}
async function createHarness(): Promise<Harness> {
  const source = ts.transpileModule(await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText
    .replace(/^export\s*\{\s*\};?\s*$/m, '');
  const composer = new ComposerModel();
  const sources: TriggerSource[] = [];
  const calls: { endpoint: string; payload: unknown }[] = [];
  const slots = new Map<string, (props: Record<string, unknown>) => unknown>();
  const timers: (() => void)[] = [];
  const { react, mount } = createReact();
  let definition: { factory(require: (id: 'react') => unknown): { apply(ctx: unknown): void } } | undefined;
  const state: Pick<Harness, 'check' | 'rejected'> = {
    check: () => ({ ok: true }),
    rejected: null,
  };
  const rpc = async (endpoint: string, payload: unknown): Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }> => {
    calls.push({ endpoint, payload });
    const fail = (code: string) => ({ ok: false as const, error: { code, message: 'refused' } });
    if (endpoint === 'expert.session.get') return { ok: true, value: { sessionId: SESSION, workspaceId: 'ws-1', status: 'ready' } };
    if (endpoint === 'expert.creation.list') return { ok: true, value: { items: [
      { name: 'quality-mentor', displayName: '质量导师', description: '审阅方案', profession: '质量顾问' },
      { name: 'data-analyst', displayName: '数据分析师', description: '分析数据', profession: '数据' },
    ], unavailable: [] } };
    if (endpoint === 'expert.creation.get') {
      const revision = REVISIONS[(payload as { name: string }).name];
      return revision === undefined ? fail('not_found') : { ok: true, value: { pluginJson: '{}', agentMd: '# Role', revision } };
    }
    if (endpoint === 'expert.invocation.check') {
      const { name, revision } = payload as { name: string; revision: string };
      const verdict = state.check(name, revision);
      return verdict.ok ? { ok: true, value: { revision } } : fail(verdict.code);
    }
    if (endpoint === 'expert.invocation.status') return { ok: true, value: { rejected: state.rejected } };
    if (endpoint === 'expert.invocation.dismiss') { state.rejected = null; return { ok: true, value: { dismissed: true } }; }
    return fail('gateway/bad-request');
  };
  const scope = { bail: (target: unknown, event: string, request: unknown) => composer.bail(target, event, request) };
  const shell = { state: { getSnapshot: () => composer.state() }, focus() {},
    get draftSnapshot() { return composer.snapshot(); },
    notify(_level: 'info' | 'error', text: string) { composer.notices.push(text); } };
  const ctx = {
    effect: (register: () => unknown) => { register(); },
    inputTriggers: { registerSource: (item: TriggerSource) => { sources.push(item); return () => {}; } },
    locale: { register: () => () => {}, bind: () => (key: string) => key, subscribe: () => () => {} },
    slots: { inject: (_key: string, callback: () => void) => { callback(); },
      register: (options: { id: string }, component: (props: Record<string, unknown>) => unknown) => {
        slots.set(options.id, component); return () => {};
      } },
    connection: { rpc: { call: async (_channel: string, endpoint: string, payload: unknown) => rpc(endpoint, payload) } },
    sessions: { scope: () => scope, sessionOf: () => ({ sessionId: SESSION }) },
    conversation: { input: { for: () => shell } },
  };
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (value: typeof definition) => { definition = value; } } },
    document: { createElement: () => ({ textContent: '', remove: () => {} }), head: { appendChild: () => {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    AbortSignal, console, setInterval: (tick: () => void) => { timers.push(tick); return timers.length; }, clearInterval: () => {} });
  assert.ok(definition);
  definition.factory(() => react).apply(ctx);
  const picker = slots.get('dsh-connect-generated-expert-picker');
  const notice = slots.get('dsh-connect-expert-rejected');
  assert.ok(picker && notice);
  let tree: () => Element[] = () => [];
  let noticeTree: (() => Element[]) | null = null;
  const render = (): Element[] => {
    tree = mount(picker, { sessionId: SESSION,
      useInput: (select: (value: ReturnType<ComposerModel['state']>) => unknown) => select(composer.state()),
      inputActions: { captureInsertion: () => ({ start: 0, end: 0, draftRev: composer.draftRev }), persistDraft() {} } });
    return tree();
  };
  const noticeElements = (): Element[] => {
    noticeTree ??= mount(notice, { sessionId: SESSION });
    return noticeTree();
  };
  render();
  return {
    composer, sources, calls,
    get check() { return state.check; },
    set check(value) { state.check = value; },
    get rejected() { return state.rejected; },
    set rejected(value) { state.rejected = value; },
    render,
    async click(predicate) {
      const target = tree().find((element) => predicate(element) && element.props.disabled !== true);
      assert.ok(target, 'the control must be present and enabled');
      (target.props.onClick as () => void)();
      await flush();
    },
    notice: noticeElements,
    /** Mount the dock notice once, run its polling tick, and read the copy of any refusal it explains. */
    async alerts() {
      noticeElements();
      for (const tick of timers) tick();
      await flush();
      return noticeElements().filter((element) => element.props.role === 'alert')
        .flatMap((element) => walk(element).filter((node) => node.props.className === 'dsc-expert-rejected-copy'))
        .flatMap((node) => walk(node).flatMap((child) => (child.props.children ?? []).flat(Infinity)))
        .filter((value): value is string => typeof value === 'string');
    },
  };
}

/** Visible text of a rendered subtree; refs and handlers are never inspected. */
function text(input: unknown): string {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return input.map(text).join('');
  if (!input || typeof input !== 'object' || !('props' in input)) return '';
  return text((input as Element).props.children);
}

const trigger = (element: Element): boolean => element.type === 'button' && element.props['aria-haspopup'] === 'dialog';
const item = (name: string) => (element: Element): boolean => element.type === 'button'
  && element.props.className === 'dsc-generated-dialog-item' && element.props.key === name;
const button = (label: string) => (element: Element): boolean => element.type === 'button' && text(element.props.children).includes(label);
const confirm = button('newExpertConfirm');
const remove = button('newExpertRemove');

async function choose(harness: Harness, name: string): Promise<void> {
  await harness.click(trigger);
  await harness.click(item(name));
  await harness.click(confirm);
  harness.render();
}

const screenshot = (): Attachment => ({ id: 'att-png', kind: 'image', name: 'shot.png', bytes: pngBytes(2, 2) });
const notes = (): Attachment => ({ id: 'att-file', kind: 'file', name: 'notes.txt', bytes: Buffer.from('第一行\nsecond line\n') });
const attachmentIds = (harness: Harness): readonly string[] => harness.composer.attachments.map((attachment) => attachment.id);

test('a draft with a PNG screenshot and a file can select, switch and remove an expert without touching either', async () => {
  const harness = await createHarness();
  harness.composer.segments = [{ kind: 'text', text: '请分析这张截图和这份文件' }];
  harness.composer.attachments = [screenshot(), notes()];
  const before = attachmentIds(harness);

  await choose(harness, 'quality-mentor');
  assert.deepEqual(attachmentIds(harness), before);
  assert.equal(harness.composer.clipboard(), `${SENTINEL} 请分析这张截图和这份文件`);
  assert.deepEqual(harness.composer.occurrences().map((occurrence) => [occurrence.source, occurrence.ref]),
    [[EXPERT_SOURCE, `quality-mentor@${REVISIONS['quality-mentor']}`]]);
  assert.equal(harness.composer.occurrences()[0]?.offset, 0);
  assert.deepEqual(harness.render().filter((element) => element.type === 'small'), [],
    'the inserted chip is the confirmation; no hint text may enter the tool row');
  assert.deepEqual(harness.composer.notices, [], 'insertion does not raise a notice');

  await choose(harness, 'data-analyst');
  assert.deepEqual(attachmentIds(harness), before, 'switching must not copy, lose or reorder attachments');
  assert.equal(harness.composer.clipboard(), `${SENTINEL} 请分析这张截图和这份文件`);
  assert.deepEqual(harness.composer.occurrences().map((occurrence) => occurrence.ref), [`data-analyst@${REVISIONS['data-analyst']}`]);

  await harness.click(trigger);
  await harness.click(remove);
  harness.render();
  assert.deepEqual(attachmentIds(harness), before, 'removing must not copy, lose or reorder attachments');
  assert.equal(harness.composer.clipboard(), '请分析这张截图和这份文件');
  assert.deepEqual(harness.composer.occurrences(), []);
  assert.equal(harness.composer.prompts.length, 0, 'choosing, switching and removing never submit');
});

test('native Send submits text, both attachments and the exact expert revision as one message', async () => {
  const harness = await createHarness();
  harness.composer.segments = [{ kind: 'text', text: '请分析这张截图和这份文件' }];
  harness.composer.attachments = [screenshot(), notes()];
  await choose(harness, 'quality-mentor');
  assert.deepEqual(harness.calls.filter((call) => call.endpoint === 'expert.invocation.check'), [],
    'selecting an expert must not pre-send anything');

  assert.equal(await harness.composer.submit(harness.sources), 'sent');
  assert.equal(harness.composer.prompts.length, 1, 'one Enter submits exactly once');
  const [prompt] = harness.composer.prompts;
  assert.deepEqual(prompt?.content.map((part) => [part.type, part.attachment?.name, part.attachment?.attachmentId]), [
    ['image', 'shot.png', 'att-png'], ['file', 'notes.txt', 'att-file'], ['text', undefined, undefined],
  ]);
  // The codec guarantees one boundary and the editor's existing separator is preserved.
  assert.equal(prompt?.content.at(-1)?.text, `/dshc-expert-quality-mentor-${'a'.repeat(12)}  请分析这张截图和这份文件`);
  assert.equal(JSON.stringify(harness.calls.filter((call) => call.endpoint === 'expert.invocation.check').map((call) => call.payload)),
    JSON.stringify([{ name: 'quality-mentor', revision: REVISIONS['quality-mentor'] }]));

  const message = { role: 'user', source: { kind: 'user' }, content: prompt?.content };
  const injected = { role: 'user', source: { kind: 'skill-invocation', name: 'dshc-expert-quality-mentor-aaaaaaaaaaaa' } };
  assert.deepEqual(await generatedExpertPromptVerdict([message, injected], async () => ({ provider: 'dsh-connect-generated-experts' })),
    { allowed: true, invoked: 'dshc-expert-quality-mentor-aaaaaaaaaaaa' });
});

test('deleting the editable chip separator cannot fuse the expert token with Chinese prompt text', async () => {
  const harness = await createHarness();
  const promptText = '解决问题： https://github.com/lxy-app/dsh-connect/issues/117';
  harness.composer.segments = [{ kind: 'text', text: promptText }];
  await choose(harness, 'quality-mentor');

  assert.equal(harness.composer.insertText('', { start: 1, end: 2, draftRev: harness.composer.draftRev }), true);
  assert.equal(harness.composer.clipboard(), `${SENTINEL}${promptText}`);
  assert.equal(await harness.composer.submit(harness.sources), 'sent');

  const [prompt] = harness.composer.prompts;
  const name = `dshc-expert-quality-mentor-${'a'.repeat(12)}`;
  assert.equal(prompt?.content.at(-1)?.text, `/${name} ${promptText}`);
  const message = { role: 'user', source: { kind: 'user' }, content: prompt?.content };
  const injected = { role: 'user', source: { kind: 'skill-invocation', name } };
  assert.deepEqual(await generatedExpertPromptVerdict([message, injected], async () => ({ provider: 'dsh-connect-generated-experts' })),
    { allowed: true, invoked: name });
});

test('an attachment-only draft sends the bare expert gesture with its attachments and stays valid at the model boundary', async () => {
  const harness = await createHarness();
  harness.composer.attachments = [screenshot()];
  await choose(harness, 'data-analyst');
  assert.equal(harness.composer.clipboard(), `${SENTINEL} `);

  assert.equal(await harness.composer.submit(harness.sources), 'sent');
  const [prompt] = harness.composer.prompts;
  assert.deepEqual(prompt?.content.map((part) => part.type), ['image', 'text']);
  assert.equal(prompt?.content.at(-1)?.text, `/dshc-expert-data-analyst-${'b'.repeat(12)}`);
  const message = { role: 'user', source: { kind: 'user' }, content: prompt?.content };
  const injected = { role: 'user', source: { kind: 'skill-invocation', name: `dshc-expert-data-analyst-${'b'.repeat(12)}` } };
  assert.deepEqual(await generatedExpertPromptVerdict([message, injected], async () => ({ provider: 'dsh-connect-generated-experts' })),
    { allowed: true, invoked: `dshc-expert-data-analyst-${'b'.repeat(12)}` });
});

test('a changed or unavailable expert keeps the draft and attachments, sends nothing, and one retry sends one message', async () => {
  for (const [code, message] of [['expert_changed', 'newExpertSendChanged'], ['expert_unavailable', 'newExpertSendUnavailable']] as const) {
    const harness = await createHarness();
    harness.composer.segments = [{ kind: 'text', text: '请分析这张截图' }];
    harness.composer.attachments = [screenshot(), notes()];
    await choose(harness, 'quality-mentor');
    harness.check = () => ({ ok: false, code });

    assert.equal(await harness.composer.submit(harness.sources), 'kept');
    assert.equal(harness.composer.prompts.length, 0, 'an unavailable expert must never be sent as the ordinary assistant');
    assert.deepEqual(harness.composer.notices, [message]);
    assert.equal(harness.composer.clipboard(), `${SENTINEL} 请分析这张截图`);
    assert.deepEqual(attachmentIds(harness), ['att-png', 'att-file']);

    harness.check = () => ({ ok: true });
    assert.equal(await harness.composer.submit(harness.sources), 'sent');
    assert.equal(harness.composer.prompts.length, 1, 'a retry submits exactly one message with one copy of each attachment');
    assert.deepEqual(harness.composer.prompts[0]?.content.map((part) => part.attachment?.attachmentId), ['att-png', 'att-file', undefined]);
    assert.deepEqual(harness.composer.attachments, []);
  }
});

test('references, another command, quotes and a busy composer each report their own reason through the composer toast', async () => {
  const blocked = async (prepare: (harness: Harness) => void, expected: string): Promise<void> => {
    const harness = await createHarness();
    harness.composer.attachments = [screenshot()];
    prepare(harness);
    await harness.click(trigger);
    assert.deepEqual(harness.composer.notices, [expected], 'a refusal rides the Host toast, not the tool row');
    assert.deepEqual(harness.render().filter((element) => element.type === 'small'), [],
      'the tool row must stay free of inline hint text');
    assert.equal(harness.composer.occurrences().some((occurrence) => occurrence.source === EXPERT_SOURCE), false,
      'a blocked draft must not gain a chip');
    assert.deepEqual(harness.calls.map((call) => call.endpoint), [], 'a blocked draft must not reach the Host');
  };
  await blocked((harness) => {
    harness.composer.segments = [{ kind: 'chip', source: 'reference', ref: '@notes.txt', label: 'notes.txt', clipboardText: '@notes.txt' },
      { kind: 'text', text: ' 看这个' }];
  }, 'newExpertBlocked_reference');
  await blocked((harness) => { harness.composer.segments = [{ kind: 'text', text: '/goal 继续' }]; }, 'newExpertBlocked_command');
  await blocked((harness) => {
    harness.composer.segments = [{ kind: 'quote', text: '被引用的原文' }, { kind: 'text', text: ' 解释一下' }];
  }, 'newExpertBlocked_quote');
  await blocked((harness) => { harness.composer.phase = 'sending'; }, 'newExpertBlocked_busy');

  const allowed = await createHarness();
  allowed.composer.attachments = [screenshot(), notes()];
  await allowed.click(trigger);
  assert.deepEqual(allowed.render().filter((element) => element.type === 'small'), []);
  assert.deepEqual(allowed.composer.notices, [], 'no refusal exists to report');
});

test('the dock explains a model-boundary refusal and retires it on dismissal', async () => {
  const harness = await createHarness();
  assert.deepEqual(await harness.alerts(), []);
  harness.rejected = { reason: 'not-injected', at: 1 };
  assert.deepEqual(await harness.alerts(), ['expertRejectedTitle', 'expertRejected_not-injected', ' ', 'expertRejectedBody']);
  harness.rejected = { reason: 'future-reason', at: 2 };
  assert.ok((await harness.alerts()).includes('expertRejected_unavailable'));
  const dismiss = harness.notice().find(button('expertRejectedDismiss'));
  assert.ok(dismiss && dismiss.props.disabled !== true);
  (dismiss.props.onClick as () => void)();
  await flush();
  assert.deepEqual(await harness.alerts(), []);
  assert.ok(harness.calls.some((call) => call.endpoint === 'expert.invocation.dismiss' && (call.payload as { sessionId: string }).sessionId === SESSION));
});
