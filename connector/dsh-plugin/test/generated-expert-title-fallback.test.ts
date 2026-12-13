import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GeneratedExpertTitleFallback,
  generatedExpertFallbackTitle,
} from '../src/lib/generated-expert-title-fallback.js';
import type { GeneratedExpertDisplay } from '../src/lib/generated-expert-presentation.js';

const command = `/dshc-expert-quality-mentor-${'a'.repeat(12)}`;

type TitleSource = { readonly kind: 'fallback' } | { readonly kind: 'user' } | {
  readonly kind: 'provider';
  readonly provider: string;
};
type Event = { readonly type: string; readonly seq: number; readonly data: unknown };

class FakeSession {
  readonly events: Event[] = [];
  readonly #listener: (session: unknown, event: unknown) => void;
  #publishing = false;

  constructor(listener: (session: unknown, event: unknown) => void) {
    this.#listener = listener;
  }

  addUser(text: string): void {
    this.events.push({ type: 'user/message', seq: this.events.length + 1, data: {
      role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
    } });
  }

  eventAt(seq: number): Event | undefined {
    return this.events.find((event) => event.seq === seq);
  }

  snapshotEvents(): readonly Event[] {
    return this.events;
  }

  append(type: 'session/title', data: { title: string; messageSeqs: readonly number[]; source: TitleSource }): Event {
    if (this.#publishing) throw new Error('session append cannot reenter while another append is being published');
    const event = { type, seq: this.events.length + 1, data };
    this.events.push(event);
    this.#publishing = true;
    try {
      this.#listener(this, event);
    } finally {
      this.#publishing = false;
    }
    return event;
  }

  titleData(): { title: string; messageSeqs: readonly number[]; source: TitleSource } {
    const event = this.events.findLast((item) => item.type === 'session/title');
    assert.ok(event);
    return event.data as { title: string; messageSeqs: readonly number[]; source: TitleSource };
  }

  titleEvents(): Event[] {
    return this.events.filter((event) => event.type === 'session/title');
  }
}

function fixture(display: () => Promise<GeneratedExpertDisplay> = async () => ({ status: 'unavailable' })) {
  const fallback = new GeneratedExpertTitleFallback({ display }, () => {});
  const session = new FakeSession(fallback.handle);
  return { fallback, session };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test('raw expert fallback is replaced after the publication boundary without recursion', async () => {
  const { session } = fixture();
  const body = 'DSH 目前的知名度还不够，请给出相应的方案。';
  const original = `${command} ${body}`;
  session.addUser(original);
  session.append('session/title', {
    title: original, messageSeqs: [1], source: { kind: 'fallback' },
  });
  assert.equal(session.titleData().title, original);
  await flush();

  assert.deepEqual(session.titleData(), {
    title: body, messageSeqs: [1], source: { kind: 'fallback' },
  });
  assert.equal(session.titleEvents().length, 2);
  assert.equal((session.events[0]?.data as { content: { text: string }[] }).content[0]?.text, original);
});

test('only raw automatic expert fallbacks are eligible; user and provider titles stay pinned', () => {
  const { fallback, session } = fixture();
  session.addUser(`${command} 正文`);
  for (const source of [{ kind: 'user' } as const, { kind: 'provider', provider: 'first-prompt' } as const]) {
    session.append('session/title', { title: command, messageSeqs: [1], source });
  }
  assert.equal(session.titleEvents().length, 2);

  const oldRaw = { type: 'session/title', seq: 2, data: {
    title: command, messageSeqs: [1], source: { kind: 'fallback' },
  } };
  fallback.handle(session, oldRaw);
  assert.equal(session.titleEvents().length, 2);
});

test('attachment-only invocation gets an immediate generic title and an asynchronous expert label', async () => {
  let resolveDisplay: (value: GeneratedExpertDisplay) => void = () => {};
  const pending = new Promise<GeneratedExpertDisplay>((resolve) => { resolveDisplay = resolve; });
  const { session } = fixture(() => pending);
  session.addUser(command);
  session.append('session/title', { title: command, messageSeqs: [1], source: { kind: 'fallback' } });
  await flush();
  assert.equal(session.titleData().title, '专家会话');

  resolveDisplay({ status: 'ready', displayName: '质量导师' });
  await flush();
  assert.equal(session.titleData().title, '专家 · 质量导师');
  assert.deepEqual(session.titleData().source, { kind: 'fallback' });
  assert.equal(session.titleEvents().length, 3);
});

test('late expert presentation cannot overwrite a user rename or survive disposal', async () => {
  for (const mode of ['rename', 'dispose'] as const) {
    let resolveDisplay: (value: GeneratedExpertDisplay) => void = () => {};
    const pending = new Promise<GeneratedExpertDisplay>((resolve) => { resolveDisplay = resolve; });
    const { fallback, session } = fixture(() => pending);
    session.addUser(command);
    session.append('session/title', { title: command, messageSeqs: [1], source: { kind: 'fallback' } });
    await flush();
    if (mode === 'rename') {
      session.append('session/title', { title: '我的标题', messageSeqs: [], source: { kind: 'user' } });
    } else fallback.dispose();

    resolveDisplay({ status: 'ready', displayName: '质量导师' });
    await flush();
    assert.equal(session.titleData().title, mode === 'rename' ? '我的标题' : '专家会话');
  }
});

test('unavailable expert and malformed messages retain a safe readable fallback', async () => {
  const { session } = fixture();
  session.addUser(command);
  session.append('session/title', { title: command, messageSeqs: [1], source: { kind: 'fallback' } });
  await flush();
  assert.equal(session.titleData().title, '专家会话');

  const clean = fixture();
  clean.session.addUser('/dshc-expert-invalid 正文');
  clean.session.append('session/title', {
    title: '/dshc-expert-invalid 正文', messageSeqs: [1], source: { kind: 'fallback' },
  });
  assert.equal(clean.session.titleData().title, '/dshc-expert-invalid 正文');
});

test('fallback normalization bounds words and UTF-8 bytes without splitting code points', () => {
  assert.equal(generatedExpertFallbackTitle('\u001B]0;stolen\u0007 Hello \u001B[31mworld\u001B[0m', command), 'Hello world');
  assert.equal(generatedExpertFallbackTitle('one two three four five six seven eight nine ten', command),
    'one two three four five six seven eight');
  const title = generatedExpertFallbackTitle(`  你\u200B好 `.repeat(100), command);
  assert.ok(Buffer.byteLength(title, 'utf8') <= Buffer.byteLength(command, 'utf8'));
  assert.equal(title.includes('\uFFFD'), false);
  assert.equal(title.includes('\u200B'), false);
});
