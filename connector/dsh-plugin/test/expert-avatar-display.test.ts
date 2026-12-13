import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

/**
 * Issue #126 Node interaction tests. The real Client factory is transpiled and
 * executed in vm with dependency-aware fake hooks. This is not a browser, DOM,
 * visual, keyboard or screen-reader acceptance test.
 */

const FRAGMENT = Symbol('React.Fragment');
const SENTINEL = '/dshc-expert-invalid';
const EXPERT_SOURCE = 'dsh-connect-generated-expert-ref';
const SESSION = 'session-avatar-display';
const REVISION = 'a'.repeat(64);
const DATA_URL = 'data:image/png;base64,Y3VzdG9tLWF2YXRhcg==';
const FRESH_DATA_URL = 'data:image/png;base64,ZnJlc2gtYXZhdGFy';

interface DefaultPreview {
  readonly revision: string;
  readonly text: string;
  readonly backgroundColor: string;
  readonly foregroundColor: string;
}
interface AvatarView {
  readonly status: 'ready' | 'default' | 'fallback';
  readonly avatar: {
    readonly source: string;
    readonly revision: string;
    readonly text?: string;
    readonly backgroundColor?: string;
    readonly foregroundColor?: string;
    readonly assetId?: string;
    readonly dataUrl?: string;
  };
}
interface LoadResult {
  readonly view: AvatarView;
  readonly defaultAvatar: DefaultPreview;
}
interface ExpertItem {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly profession: string;
}
interface RpcCall {
  readonly endpoint: string;
  readonly payload: unknown;
}
type RpcResult = { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };
type RpcHandler = (endpoint: string, payload: unknown) => RpcResult | Promise<RpcResult>;

type ElementComponent = (props: Record<string, unknown>) => unknown;
type ElementType = string | symbol | ElementComponent;
type ElementProps = Record<string, unknown> & { children?: unknown };
interface TestElement {
  readonly type: ElementType;
  props: ElementProps;
  focus(): void;
}
interface TestContext {
  readonly connection: { readonly rpc: { readonly call: unknown } };
  readonly sessions: unknown;
  readonly conversation: unknown;
}
interface GeneratedSource {
  readonly name: string;
  readonly codec: {
    clipboardText(): string;
    serialize(ref: string, signal: AbortSignal): Promise<string>;
  };
}
interface AvatarApi {
  loadExpertAvatar(ctx: TestContext, name: string, displayName: string): Promise<LoadResult>;
  invalidateExpertAvatars(name?: string): void;
  readonly GeneratedExpertAvatar: ElementComponent;
  readonly GeneratedExpertQuickPick: ElementComponent;
  readonly ExpertCreationManager: ElementComponent;
  generatedExpertReferenceSource(ctx: TestContext, t: (key: string) => string): GeneratedSource;
  readonly dictionaries: Record<string, Record<string, string>>;
  readonly css: string;
}
interface ModuleDefinition {
  factory(require: (id: string) => unknown): { apply(ctx: unknown): void };
}
interface Sandbox {
  readonly window: { readonly __ModuleLoader__: { load(definition: ModuleDefinition): void } };
  __avatarTest?: AvatarApi;
}

const DEFAULT_PREVIEW: DefaultPreview = {
  revision: 'default-v1', text: '质', backgroundColor: '#E3F2FD', foregroundColor: '#0D47A1',
};
const FRESH_DEFAULT_PREVIEW: DefaultPreview = {
  revision: 'default-v2', text: '新', backgroundColor: '#E8F5E9', foregroundColor: '#1B5E20',
};
const ITEMS: readonly ExpertItem[] = [
  { name: 'quality-mentor', displayName: '质量导师', description: '审阅方案与风险', profession: '质量顾问' },
  { name: 'data-analyst', displayName: '数据分析师', description: '分析实验数据', profession: '数据分析' },
];
const MODEL_CATALOG = {
  default: { provider: 'test', model: 'test-model' },
  options: [{ provider: 'test', model: 'test-model', providerName: '测试', modelName: '测试模型', available: true }],
  unavailableProviders: [],
};

const ok = (value: unknown): RpcResult => ({ ok: true, value });
const fail = (code: string): RpcResult => ({ ok: false, error: { code, message: code } });
const readyView = (dataUrl = DATA_URL): AvatarView => ({
  status: 'ready',
  avatar: { source: 'builtin', assetId: 'builtin-v1-quality-female', revision: REVISION, dataUrl },
});
const defaultView = (preview = DEFAULT_PREVIEW): AvatarView => ({
  status: 'default', avatar: { ...preview, source: 'default' },
});

function isElement(input: unknown): input is TestElement {
  return typeof input === 'object' && input !== null && 'type' in input && 'props' in input;
}
function nodes(input: unknown): TestElement[] {
  if (Array.isArray(input)) return input.flatMap(nodes);
  if (!isElement(input)) return [];
  return [input, ...nodes(input.props.children)];
}
function textContent(input: unknown): string {
  if (typeof input === 'string' || typeof input === 'number') return String(input);
  if (Array.isArray(input)) return input.map(textContent).join('');
  if (!isElement(input)) return '';
  return textContent(input.props.children);
}
function byClass(root: unknown, className: string): TestElement[] {
  return nodes(root).filter((node) => node.props.className === className);
}
function oneByClass(root: unknown, className: string): TestElement {
  const found = byClass(root, className);
  assert.equal(found.length, 1, `expected one .${className}`);
  return found[0]!;
}

class FakeDialog {
  props: ElementProps = {};
  open = false;
  showModal(): void { this.open = true; }
  close(): void {
    if (!this.open) return;
    this.open = false;
    const onClose = this.props.onClose;
    if (typeof onClose === 'function') (onClose as () => void)();
  }
  querySelector(): TestElement | null { return null; }
}

interface StateSlot { readonly kind: 'state'; value: unknown }
interface RefSlot { readonly kind: 'ref'; readonly value: { current: unknown } }
interface EffectSlot { readonly kind: 'effect'; readonly deps: readonly unknown[] | undefined; cleanup?: () => void }
type HookSlot = StateSlot | RefSlot | EffectSlot;
interface ComponentInstance {
  readonly hooks: HookSlot[];
  cursor: number;
  mounted: boolean;
}
interface PendingEffect {
  readonly instance: ComponentInstance;
  readonly index: number;
  readonly effect: () => unknown;
  readonly deps: readonly unknown[] | undefined;
}

/** A small multi-component renderer: local hook slots, refs, effects and dialog methods. */
function createReactRuntime() {
  const instances = new Map<string, ComponentInstance>();
  const componentIds = new WeakMap<ElementComponent, number>();
  const dialogs = new Map<string, FakeDialog>();
  const focused: TestElement[] = [];
  const timeouts = new Map<number, { callback: (...args: unknown[]) => void; args: unknown[] }>();
  let nextComponentId = 0;
  let nextTimerId = 0;
  let currentInstance: ComponentInstance | undefined;
  let pendingEffects: PendingEffect[] = [];
  let mounted: ElementComponent | undefined;
  let mountedProps: Record<string, unknown> = {};
  let currentTree: TestElement | undefined;
  let running = false;
  let dirty = false;

  const renderValue = (input: unknown, path: string, visited: Set<string>): unknown => {
    if (Array.isArray(input)) return input.flatMap((child, index) => {
      const rendered = renderValue(child, `${path}.${index}`, visited);
      return Array.isArray(rendered) ? rendered : [rendered];
    }).filter((child) => child !== null && child !== undefined && typeof child !== 'boolean');
    if (typeof input === 'string' || typeof input === 'number') return input;
    if (!isElement(input)) return null;
    if (input.type === FRAGMENT) return renderValue(input.props.children, `${path}.fragment`, visited);
    if (typeof input.type === 'function') {
      let componentId = componentIds.get(input.type);
      if (componentId === undefined) {
        componentId = ++nextComponentId;
        componentIds.set(input.type, componentId);
      }
      const key = `${path}.component-${componentId}.${String(input.props.key ?? '')}`;
      let instance = instances.get(key);
      if (!instance) {
        instance = { hooks: [], cursor: 0, mounted: true };
        instances.set(key, instance);
      }
      instance.mounted = true;
      instance.cursor = 0;
      visited.add(key);
      const previous = currentInstance;
      currentInstance = instance;
      let output: unknown;
      try { output = input.type(input.props); }
      finally { currentInstance = previous; }
      return renderValue(output, `${key}.return`, visited);
    }
    const children = renderValue(input.props.children, `${path}.children`, visited);
    input.props = { ...input.props, children: Array.isArray(children) ? children : [children] };
    const ref = input.props.ref;
    if (typeof ref === 'object' && ref !== null && 'current' in ref) {
      if (input.type === 'dialog') {
        const dialog = dialogs.get(path) ?? new FakeDialog();
        dialog.props = input.props;
        dialogs.set(path, dialog);
        (ref as { current: unknown }).current = dialog;
      } else (ref as { current: unknown }).current = input;
    }
    return input;
  };

  const render = (): void => {
    if (running) { dirty = true; return; }
    assert.ok(mounted);
    running = true;
    try {
      do {
        dirty = false;
        const visited = new Set<string>();
        const scheduled: PendingEffect[] = [];
        pendingEffects = scheduled;
        const rendered = renderValue({ type: mounted, props: mountedProps }, '$root', visited);
        assert.ok(isElement(rendered));
        currentTree = rendered;
        for (const [key, instance] of instances) {
          if (visited.has(key)) continue;
          instance.mounted = false;
          for (const slot of instance.hooks) if (slot?.kind === 'effect') slot.cleanup?.();
          instances.delete(key);
        }
        for (const pending of scheduled) {
          if (!pending.instance.mounted) continue;
          const previous = pending.instance.hooks[pending.index];
          if (previous?.kind === 'effect') previous.cleanup?.();
          const cleanup = pending.effect();
          const slot: EffectSlot = { kind: 'effect', deps: pending.deps };
          if (typeof cleanup === 'function') slot.cleanup = cleanup as () => void;
          pending.instance.hooks[pending.index] = slot;
        }
      } while (dirty);
    } finally {
      running = false;
      pendingEffects = [];
    }
  };

  const react = {
    Fragment: FRAGMENT,
    createElement(type: ElementType, raw: ElementProps | null, ...children: unknown[]): TestElement {
      const element: TestElement = {
        type, props: { ...(raw ?? {}), children },
        focus() { focused.push(element); },
      };
      return element;
    },
    useState(initial: unknown): [unknown, (next: unknown) => void] {
      assert.ok(currentInstance);
      const instance = currentInstance;
      const index = instance.cursor++;
      let slot = instance.hooks[index];
      if (slot === undefined) {
        slot = { kind: 'state', value: initial };
        instance.hooks[index] = slot;
      }
      assert.equal(slot.kind, 'state');
      const state = slot;
      return [state.value, (next: unknown) => {
        if (!instance.mounted) return;
        const value = typeof next === 'function' ? (next as (previous: unknown) => unknown)(state.value) : next;
        if (Object.is(value, state.value)) return;
        state.value = value;
        render();
      }];
    },
    useRef(initial: unknown): { current: unknown } {
      assert.ok(currentInstance);
      const instance = currentInstance;
      const index = instance.cursor++;
      let slot = instance.hooks[index];
      if (slot === undefined) {
        slot = { kind: 'ref', value: { current: initial } };
        instance.hooks[index] = slot;
      }
      assert.equal(slot.kind, 'ref');
      return slot.value;
    },
    useEffect(effect: () => unknown, deps?: readonly unknown[]): void {
      assert.ok(currentInstance);
      const instance = currentInstance;
      const index = instance.cursor++;
      const previous = instance.hooks[index];
      const old = previous?.kind === 'effect' ? previous : undefined;
      const changed = !old || !deps || !old.deps || deps.length !== old.deps.length
        || deps.some((value, position) => !Object.is(value, old.deps?.[position]));
      if (changed) pendingEffects.push({ instance, index, effect, deps });
    },
    useCallback(callback: unknown): unknown { return callback; },
  };
  const timers = {
    setTimeout(callback: (...args: unknown[]) => void, _delay = 0, ...args: unknown[]): number {
      const id = ++nextTimerId;
      timeouts.set(id, { callback, args });
      return id;
    },
    clearTimeout(id: number): void { timeouts.delete(id); },
    setInterval(): number { return ++nextTimerId; },
    clearInterval(): void {},
  };
  return {
    react, focused, timers,
    mount(component: ElementComponent, props: Record<string, unknown>): void {
      mounted = component;
      mountedProps = props;
      render();
    },
    rerender: render,
    tree(): TestElement { assert.ok(currentTree); return currentTree; },
    runTimeouts(): void {
      const due = [...timeouts.values()];
      timeouts.clear();
      for (const timer of due) timer.callback(...timer.args);
    },
  };
}
type Runtime = ReturnType<typeof createReactRuntime>;

async function settle(runtime: Runtime): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) {
    runtime.runTimeouts();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

interface Chip {
  readonly source: string;
  readonly ref: string;
  readonly label: string;
  readonly clipboardText: string;
}
interface Attachment {
  readonly id: string;
  readonly kind: 'image' | 'file';
  readonly name: string;
}
/** Only composer semantics needed by the real picker and reference codec. */
class Composer {
  chip: Chip | null = null;
  text = '请分析截图和文件';
  draftRev = 0;
  phase = 'plain';
  persisted = 0;
  readonly attachments: Attachment[] = [
    { id: 'image-1', kind: 'image', name: 'shot.png' },
    { id: 'file-1', kind: 'file', name: 'notes.txt' },
  ];
  readonly notices: string[] = [];
  readonly prompts: { content: readonly Record<string, unknown>[]; requestId: string }[] = [];
  draft(): string { return this.chip ? `${SENTINEL} ${this.text}` : this.text; }
  occurrences(): Record<string, unknown>[] {
    return this.chip ? [{ source: this.chip.source, ref: this.chip.ref, offset: 0, length: SENTINEL.length,
      label: this.chip.label, clipboardText: this.chip.clipboardText }] : [];
  }
  state(): Record<string, unknown> {
    return { draft: this.draft(), draftRev: this.draftRev, phase: this.phase,
      attachmentIds: this.attachments.map((item) => item.id), occurrences: this.occurrences() };
  }
  snapshot(): Record<string, unknown> {
    return { text: this.draft(), references: this.occurrences(), quotes: [] };
  }
  bail(_scope: unknown, event: string, request: unknown): boolean {
    const value = request as { reference?: Chip; text?: string; span?: { start: number; end: number; draftRev: number } };
    if (!value.span || value.span.draftRev !== this.draftRev || value.span.start !== 0) return false;
    if (event === 'slash/input-insert-reference' && value.reference) {
      if (value.span.end !== (this.chip ? 1 : 0)) return false;
      this.chip = value.reference;
    } else if (event === 'slash/input-insert-text' && value.text === '') {
      if (!this.chip || value.span.end !== 2) return false;
      this.chip = null;
    } else return false;
    this.draftRev += 1;
    return true;
  }
  async submit(source: GeneratedSource): Promise<void> {
    let draft = this.draft();
    if (this.chip) draft = (await source.codec.serialize(this.chip.ref, new AbortController().signal)) + draft.slice(SENTINEL.length);
    this.prompts.push({
      content: [
        ...this.attachments.map((attachment) => ({ type: attachment.kind,
          attachment: { attachmentId: attachment.id, name: attachment.name } })),
        { type: 'text', text: draft.trim() },
      ],
      requestId: `request-${this.prompts.length + 1}`,
    });
  }
}

interface World {
  readonly api: AvatarApi;
  readonly ctx: TestContext;
  readonly t: (key: string) => string;
  readonly calls: RpcCall[];
  readonly clock: { now: number };
  readonly composer: Composer;
}
async function createWorld(runtime: Runtime, handler: RpcHandler, composer = new Composer()): Promise<World> {
  const original = await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8');
  const anchor = '    function AssetInventoryPanel';
  assert.equal(original.split(anchor).length - 1, 1, 'the test-only avatar API anchor must be unique');
  const injected = original.replace(anchor, `    globalThis.__avatarTest = {
      loadExpertAvatar, invalidateExpertAvatars, GeneratedExpertAvatar, GeneratedExpertQuickPick,
      ExpertCreationManager, generatedExpertReferenceSource, dictionaries: DICTS, css: CSS,
    };\n\n${anchor}`);
  const source = ts.transpileModule(injected, {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^export\s*\{\s*\};?\s*$/m, '');
  const calls: RpcCall[] = [];
  const clock = { now: 10_000 };
  class ClockDate extends Date { static override now(): number { return clock.now; } }
  const sandbox: Sandbox = { window: { __ModuleLoader__: { load() {} } } };
  let definition: ModuleDefinition | undefined;
  const window = { __ModuleLoader__: { load(value: ModuleDefinition) { definition = value; } },
    confirm: () => true, addEventListener() {}, removeEventListener() {} };
  Object.assign(sandbox, { window });
  vm.runInNewContext(source, Object.assign(sandbox, {
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    AbortSignal, TextEncoder, console, Date: ClockDate,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000126' },
    setTimeout: runtime.timers.setTimeout, clearTimeout: runtime.timers.clearTimeout,
    setInterval: runtime.timers.setInterval, clearInterval: runtime.timers.clearInterval,
  }));
  assert.ok(definition);
  definition.factory((id) => {
    if (id === 'react') return runtime.react;
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {};
    throw new Error(`unexpected Client dependency ${id}`);
  });
  const api = sandbox.__avatarTest;
  assert.ok(api);
  const t = (key: string): string => api.dictionaries.zh?.[key] ?? key;
  const scope = { bail: (target: unknown, event: string, request: unknown) => composer.bail(target, event, request) };
  const shell = {
    state: { getSnapshot: () => composer.state() },
    get draftSnapshot() { return composer.snapshot(); },
    focus() {}, notify(_level: string, message: string) { composer.notices.push(message); },
  };
  const ctx: TestContext = {
    connection: { rpc: { call: async (_channel: string, endpoint: string, payload: unknown) => {
      calls.push({ endpoint, payload });
      return handler(endpoint, payload);
    } } },
    sessions: { scope: () => scope, sessionOf: () => ({ sessionId: SESSION }) },
    conversation: { input: { for: () => shell } },
  };
  return { api, ctx, t, calls, clock, composer };
}

function mountPicker(runtime: Runtime, world: World): void {
  runtime.mount(world.api.GeneratedExpertQuickPick, {
    ctx: world.ctx, t: world.t, sessionId: SESSION,
    useInput: (select: (state: Record<string, unknown>) => unknown) => select(world.composer.state()),
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: world.composer.draftRev }),
      persistDraft: () => { world.composer.persisted += 1; },
    },
  });
}
function activate(button: TestElement): void {
  assert.equal(button.type, 'button');
  assert.notEqual(button.props.disabled, true);
  const onClick = button.props.onClick;
  assert.equal(typeof onClick, 'function');
  (onClick as () => void)();
}
function button(root: unknown, label: string): TestElement {
  const matches = nodes(root).filter((node) => node.type === 'button' && textContent(node).includes(label));
  assert.equal(matches.length, 1, `expected one button containing ${label}`);
  return matches[0]!;
}
function candidate(root: unknown, name: string): TestElement {
  const matches = byClass(root, 'dsc-generated-dialog-item').filter((node) => node.props.key === name);
  assert.equal(matches.length, 1, `expected candidate ${name}`);
  return matches[0]!;
}
function search(runtime: Runtime, value: string): void {
  const input = nodes(runtime.tree()).find((node) => node.type === 'input' && node.props.type === 'search');
  assert.ok(input);
  (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
}
function pickerHandler(items: readonly ExpertItem[], avatar: (name: string) => RpcResult = () => ok(readyView())): RpcHandler {
  return (endpoint, payload) => {
    if (endpoint === 'expert.session.get') return ok({ sessionId: SESSION, status: 'ready' });
    if (endpoint === 'expert.creation.list') return ok({ items, unavailable: [] });
    if (endpoint === 'expert.creation.get') return ok({ pluginJson: '{}', agentMd: '# Role', revision: REVISION });
    if (endpoint === 'expert.avatar.get') return avatar((payload as { name: string }).name);
    if (endpoint === 'expert.avatar.default.get') return ok(DEFAULT_PREVIEW);
    if (endpoint === 'expert.invocation.check') return ok({ available: true });
    return fail(`unexpected-${endpoint}`);
  };
}
function managerHandler(items: readonly ExpertItem[], avatar: (name: string) => RpcResult): RpcHandler {
  return (endpoint, payload) => {
    if (endpoint === 'expert.creation.model') return ok(MODEL_CATALOG);
    if (endpoint === 'expert.creation.list') return ok({ items, unavailable: [] });
    if (endpoint === 'expert.avatar.get') return avatar((payload as { name: string }).name);
    if (endpoint === 'expert.avatar.default.get') return ok(DEFAULT_PREVIEW);
    return fail(`unexpected-${endpoint}`);
  };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(reason: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('管理列表与选择弹窗真实渲染40px自定义头像和默认头像回退', async () => {
  const managerRuntime = createReactRuntime();
  const manager = await createWorld(managerRuntime, managerHandler(ITEMS,
    (name) => ok(name === 'quality-mentor' ? readyView() : defaultView())));
  managerRuntime.mount(manager.api.ExpertCreationManager, { ctx: manager.ctx, t: manager.t });
  await settle(managerRuntime);
  const managerRows = byClass(managerRuntime.tree(), 'dsc-expert-row');
  assert.equal(managerRows.length, 2);
  const managerCustom = oneByClass(managerRows[0], 'dsc-expert-list-avatar');
  const managerDefault = oneByClass(managerRows[1], 'dsc-expert-list-avatar dsc-avatar-default');
  assert.equal(managerCustom.type, 'img');
  assert.equal(managerCustom.props.src, DATA_URL);
  assert.equal(managerCustom.props.alt, '');
  assert.equal(managerDefault.type, 'span');
  assert.equal(textContent(managerDefault), DEFAULT_PREVIEW.text);
  assert.equal(managerDefault.props.role, undefined);
  assert.equal(managerDefault.props['aria-hidden'], true);
  assert.match(manager.api.css, /\.dsc-expert-list-avatar\{[^}]*width:40px;[^}]*height:40px;/);

  const pickerRuntime = createReactRuntime();
  const picker = await createWorld(pickerRuntime, pickerHandler(ITEMS,
    (name) => ok(name === 'quality-mentor' ? readyView() : defaultView())));
  mountPicker(pickerRuntime, picker);
  activate(button(pickerRuntime.tree(), picker.t('newExpertButton')));
  await settle(pickerRuntime);
  const first = candidate(pickerRuntime.tree(), 'quality-mentor');
  const second = candidate(pickerRuntime.tree(), 'data-analyst');
  const custom = oneByClass(first, 'dsc-generated-dialog-avatar');
  const fallback = oneByClass(second, 'dsc-generated-dialog-avatar dsc-avatar-default');
  assert.equal(custom.type, 'img');
  assert.equal(custom.props.src, DATA_URL);
  assert.equal(fallback.type, 'span');
  assert.equal(textContent(fallback), DEFAULT_PREVIEW.text);
  assert.match(picker.api.css, /\.dsc-generated-dialog-avatar\{[^}]*width:40px;[^}]*height:40px;/);
});

test('name+displayName并发去重，成功30秒与失败5秒缓存均按边界重读', async () => {
  const runtime = createReactRuntime();
  let avatarReply: RpcHandler = () => deferred<RpcResult>().promise;
  const world = await createWorld(runtime, (endpoint, payload) => {
    if (endpoint === 'expert.avatar.get') return avatarReply(endpoint, payload);
    if (endpoint === 'expert.avatar.default.get') return ok(DEFAULT_PREVIEW);
    return fail(`unexpected-${endpoint}`);
  });
  const first = deferred<RpcResult>();
  avatarReply = () => first.promise;
  const pending = world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '质量导师');
  assert.equal(world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '质量导师'), pending,
    'the same key must return the same in-flight Promise');
  assert.equal(world.calls.length, 2);
  first.resolve(ok(readyView()));
  assert.equal((await pending).view.status, 'ready');

  world.clock.now += 29_999;
  await world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '质量导师');
  assert.equal(world.calls.length, 2, 'success remains cached just before 30 seconds');
  world.clock.now += 1;
  const expired = deferred<RpcResult>();
  avatarReply = () => expired.promise;
  const reread = world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '质量导师');
  assert.equal(world.calls.filter((call) => call.endpoint === 'expert.avatar.get').length, 2);
  expired.resolve(ok(readyView(FRESH_DATA_URL)));
  await reread;
  const otherDisplayName = deferred<RpcResult>();
  avatarReply = () => otherDisplayName.promise;
  const otherKey = world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '另一位导师');
  assert.equal(world.calls.filter((call) => call.endpoint === 'expert.avatar.get').length, 3,
    'displayName participates in the cache key');
  otherDisplayName.resolve(ok(readyView()));
  await otherKey;

  world.api.invalidateExpertAvatars();
  avatarReply = () => fail('not_found');
  const failed = await world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '失败导师');
  assert.equal(failed.view.status, 'fallback');
  const failureReads = world.calls.filter((call) => call.endpoint === 'expert.avatar.get').length;
  world.clock.now += 4_999;
  await world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '失败导师');
  assert.equal(world.calls.filter((call) => call.endpoint === 'expert.avatar.get').length, failureReads);
  world.clock.now += 1;
  await world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '失败导师');
  assert.equal(world.calls.filter((call) => call.endpoint === 'expert.avatar.get').length, failureReads + 1,
    'failure is retried at five seconds');
});

test('invalidate在途读取会重发，旧Promise不能覆盖新头像或重新写缓存', async () => {
  const runtime = createReactRuntime();
  const oldAvatar = deferred<RpcResult>();
  const oldDefault = deferred<RpcResult>();
  let old = true;
  const world = await createWorld(runtime, (endpoint) => {
    if (endpoint === 'expert.avatar.get') return old ? oldAvatar.promise : ok(readyView(FRESH_DATA_URL));
    if (endpoint === 'expert.avatar.default.get') return old ? oldDefault.promise : ok(FRESH_DEFAULT_PREVIEW);
    return fail(`unexpected-${endpoint}`);
  });
  runtime.mount(world.api.GeneratedExpertAvatar, {
    ctx: world.ctx, t: world.t, name: 'quality-mentor', displayName: '质量导师', className: 'dsc-expert-list-avatar',
  });
  assert.equal(world.calls.length, 2);
  old = false;
  world.api.invalidateExpertAvatars();
  runtime.rerender();
  await settle(runtime);
  assert.equal(oneByClass(runtime.tree(), 'dsc-expert-list-avatar').props.src, FRESH_DATA_URL);
  oldAvatar.resolve(ok(readyView()));
  oldDefault.resolve(ok(DEFAULT_PREVIEW));
  await settle(runtime);
  assert.equal(oneByClass(runtime.tree(), 'dsc-expert-list-avatar').props.src, FRESH_DATA_URL,
    'late old UI completion must be ignored');
  const cached = await world.api.loadExpertAvatar(world.ctx, 'quality-mentor', '质量导师');
  assert.equal(cached.view.avatar.dataUrl, FRESH_DATA_URL);
  assert.equal(world.calls.filter((call) => call.endpoint === 'expert.avatar.get').length, 2,
    'late old completion neither removes new pending nor overwrites its cache');
});

test('打开选择目录与保存成功都会invalidate并重读头像', async () => {
  const pickerRuntime = createReactRuntime();
  let pickerReads = 0;
  const picker = await createWorld(pickerRuntime, pickerHandler([ITEMS[0]!], () => {
    pickerReads += 1;
    return ok(readyView(pickerReads === 1 ? DATA_URL : FRESH_DATA_URL));
  }));
  await picker.api.loadExpertAvatar(picker.ctx, 'quality-mentor', '质量导师');
  assert.equal(pickerReads, 1);
  mountPicker(pickerRuntime, picker);
  activate(button(pickerRuntime.tree(), picker.t('newExpertButton')));
  await settle(pickerRuntime);
  assert.equal(pickerReads, 2, 'opening the picker invalidates a previously cached avatar');
  assert.equal(oneByClass(candidate(pickerRuntime.tree(), 'quality-mentor'), 'dsc-generated-dialog-avatar').props.src,
    FRESH_DATA_URL);
  activate(button(pickerRuntime.tree(), picker.t('newExpertCancel')));
  activate(button(pickerRuntime.tree(), picker.t('newExpertButton')));
  await settle(pickerRuntime);
  assert.equal(pickerReads, 3, 'reopening the catalog performs another generation read');

  const managerRuntime = createReactRuntime();
  let managerReads = 0;
  const baseHandler = managerHandler([ITEMS[0]!], () => {
    managerReads += 1;
    return ok(readyView(managerReads === 1 ? DATA_URL : FRESH_DATA_URL));
  });
  const manager = await createWorld(managerRuntime, (endpoint, payload) => {
    if (endpoint === 'expert.creation.get') return ok({
      pluginJson: JSON.stringify(ITEMS[0]), agentMd: '# Role', revision: REVISION,
      avatar: readyView(), defaultAvatar: DEFAULT_PREVIEW,
    });
    if (endpoint === 'expert.creation.update') return ok({ revision: 'b'.repeat(64) });
    return baseHandler(endpoint, payload);
  });
  managerRuntime.mount(manager.api.ExpertCreationManager, { ctx: manager.ctx, t: manager.t });
  await settle(managerRuntime);
  assert.equal(managerReads, 1);
  activate(button(managerRuntime.tree(), manager.t('creationEdit')));
  await settle(managerRuntime);
  activate(button(managerRuntime.tree(), manager.t('creationEditSave')));
  await settle(managerRuntime);
  assert.equal(managerReads, 2, 'successful save invalidates the list avatar');
  assert.equal(oneByClass(managerRuntime.tree(), 'dsc-expert-list-avatar').props.src, FRESH_DATA_URL);
});

test('avatar.get/default.get失败时立即及最终默认回退，卡片class和unavailable计数不变', async () => {
  for (const failedEndpoint of ['expert.avatar.get', 'expert.avatar.default.get'] as const) {
    const runtime = createReactRuntime();
    const failureResponse = deferred<RpcResult>();
    const world = await createWorld(runtime, (endpoint, payload) => {
      if (endpoint === failedEndpoint) return failureResponse.promise;
      return managerHandler([ITEMS[0]!], () => ok(readyView()))(endpoint, payload);
    });
    runtime.mount(world.api.ExpertCreationManager, { ctx: world.ctx, t: world.t });
    // The list is visible while one avatar RPC remains pending: this is the immediate fallback.
    await settle(runtime);
    const row = oneByClass(runtime.tree(), 'dsc-expert-row');
    assert.equal(row.props.className, 'dsc-expert-row');
    const fallback = oneByClass(row, 'dsc-expert-list-avatar dsc-avatar-default');
    assert.equal(fallback.type, 'span');
    assert.equal(textContent(fallback), '质');
    assert.equal(fallback.props.role, undefined);
    assert.equal(fallback.props['aria-label'], undefined);
    assert.equal(fallback.props['aria-hidden'], true);
    assert.equal(byClass(runtime.tree(), 'dsc-error').filter((node) => textContent(node).includes('incomplete')).length, 0);
    assert.equal(nodes(runtime.tree()).some((node) => node.props.role === 'alert'
      && textContent(node).includes(world.t('creationInvalid').split('{count}')[0]!)), false,
    'avatar RPC failures never increase the expert unavailable count');
    failureResponse.resolve(fail('avatar_unavailable'));
    await settle(runtime);
    assert.equal(oneByClass(runtime.tree(), 'dsc-expert-row').props.className, 'dsc-expert-row');
    assert.equal(oneByClass(runtime.tree(), 'dsc-expert-list-avatar dsc-avatar-default').type, 'span');
  }
});

test('搜索、独立勾选、选用、更换、移除及图片文件文字顺序不回归，avatar不进入slash或RPC', async () => {
  const runtime = createReactRuntime();
  const world = await createWorld(runtime, pickerHandler(ITEMS));
  mountPicker(runtime, world);
  activate(button(runtime.tree(), world.t('newExpertButton')));
  await settle(runtime);
  search(runtime, '数据分析');
  assert.equal(byClass(runtime.tree(), 'dsc-generated-dialog-item').length, 1);
  assert.ok(candidate(runtime.tree(), 'data-analyst'));
  search(runtime, '不存在的头像关键词');
  assert.equal(byClass(runtime.tree(), 'dsc-generated-dialog-item').length, 0);
  assert.ok(nodes(runtime.tree()).some((node) => textContent(node) === world.t('newExpertNoMatch')));
  search(runtime, '');
  activate(candidate(runtime.tree(), 'quality-mentor'));
  assert.equal(candidate(runtime.tree(), 'quality-mentor').props['aria-pressed'], true);
  assert.equal(candidate(runtime.tree(), 'data-analyst').props['aria-pressed'], false);
  assert.equal(byClass(candidate(runtime.tree(), 'quality-mentor'), 'dsc-generated-dialog-check').length, 1);
  assert.equal(byClass(candidate(runtime.tree(), 'data-analyst'), 'dsc-generated-dialog-check').length, 0);
  assert.equal(textContent(oneByClass(candidate(runtime.tree(), 'quality-mentor'), 'dsc-generated-dialog-check')), '✓');
  const attachmentsBefore = world.composer.attachments.map((item) => item.id);
  activate(button(runtime.tree(), world.t('newExpertConfirm')));
  await settle(runtime);
  assert.equal(world.composer.chip?.source, EXPERT_SOURCE);
  assert.equal(world.composer.chip?.ref, `quality-mentor@${REVISION}`);
  assert.equal(Object.hasOwn(world.composer.chip ?? {}, 'avatar'), false);
  assert.equal(world.composer.text, '请分析截图和文件');
  assert.deepEqual(world.composer.attachments.map((item) => item.id), attachmentsBefore);

  activate(button(runtime.tree(), world.t('newExpertButton')));
  await settle(runtime);
  activate(candidate(runtime.tree(), 'data-analyst'));
  activate(button(runtime.tree(), world.t('newExpertConfirm')));
  await settle(runtime);
  assert.equal(world.composer.chip?.ref, `data-analyst@${REVISION}`);
  assert.deepEqual(world.composer.attachments.map((item) => item.id), attachmentsBefore);

  const source = world.api.generatedExpertReferenceSource(world.ctx, world.t);
  assert.equal(source.codec.clipboardText(), SENTINEL);
  await world.composer.submit(source);
  const prompt = world.composer.prompts[0];
  assert.deepEqual(prompt?.content.map((part) => [part.type,
    (part.attachment as { attachmentId?: string } | undefined)?.attachmentId]), [
    ['image', 'image-1'], ['file', 'file-1'], ['text', undefined],
  ]);
  const sentText = prompt?.content.at(-1)?.text;
  assert.equal(typeof sentText, 'string');
  assert.match(sentText as string, /^\/dshc-expert-data-analyst-a{12} /);
  assert.equal((sentText as string).includes(DATA_URL), false);
  assert.equal((sentText as string).includes('avatar'), false);
  for (const call of world.calls.filter((entry) => entry.endpoint === 'expert.invocation.check')) {
    assert.deepEqual(Object.keys(call.payload as Record<string, unknown>).sort(), ['name', 'revision']);
  }
  assert.equal(world.calls.some((call) => call.endpoint === 'expert.creation.start'), false);

  activate(button(runtime.tree(), world.t('newExpertButton')));
  await settle(runtime);
  activate(button(runtime.tree(), world.t('newExpertRemove')));
  await settle(runtime);
  assert.equal(world.composer.chip, null);
  assert.equal(world.composer.draft(), '请分析截图和文件');
  assert.deepEqual(world.composer.attachments.map((item) => item.id), attachmentsBefore);
  assert.equal(world.composer.persisted, 3);
});

test('候选限制50条，长名称职业描述保留，独立勾选和窄面板CSS存在', async () => {
  const longName = `超长专家名称${'命名空间'.repeat(20)}`;
  const longProfession = `跨学科质量与数据治理专家${'职业'.repeat(20)}`;
  const longDescription = `用于验证长描述不会挤占头像或操作区域。${'详细说明'.repeat(40)}`;
  const items: ExpertItem[] = Array.from({ length: 55 }, (_, index) => ({
    name: `expert-${index}`, displayName: index === 24 ? longName : `专家 ${index}`,
    profession: index === 24 ? longProfession : `职业 ${index}`,
    description: index === 24 ? longDescription : `描述 ${index}`,
  }));
  const runtime = createReactRuntime();
  const world = await createWorld(runtime, pickerHandler(items));
  mountPicker(runtime, world);
  activate(button(runtime.tree(), world.t('newExpertButton')));
  await settle(runtime);
  const visible = byClass(runtime.tree(), 'dsc-generated-dialog-item');
  assert.equal(visible.length, 50);
  assert.equal(visible.some((node) => node.props.key === 'expert-50'), false);
  const longCandidate = candidate(runtime.tree(), 'expert-24');
  assert.ok(textContent(longCandidate).includes(longName));
  assert.ok(textContent(longCandidate).includes(longProfession));
  assert.ok(textContent(longCandidate).includes(longDescription));
  activate(longCandidate);
  assert.equal(byClass(runtime.tree(), 'dsc-generated-dialog-check').length, 1);
  assert.equal(candidate(runtime.tree(), 'expert-24').props['aria-pressed'], true);
  assert.equal(candidate(runtime.tree(), 'expert-23').props['aria-pressed'], false);
  assert.match(world.api.css, /\.dsc-generated-dialog\{[^}]*width:min\(520px,calc\(100vw - 32px\)\)/);
  assert.match(world.api.css, /\.dsc-generated-dialog-text>span\{[^}]*-webkit-line-clamp:2/);
  assert.match(world.api.css, /\.dsc-generated-dialog-text strong\{[^}]*overflow-wrap:anywhere/);
  assert.ok(world.api.css.includes('@media(max-width:600px){.dsc-expert-grid{grid-template-columns:1fr}.dsc-expert-wide{grid-column:auto}.dsc-expert-row{flex-direction:column}'));
  assert.match(world.api.css, /@media\(max-width:420px\)\{\.dsc-generated-dialog-actions\{flex-direction:column;align-items:stretch\}/);
});
