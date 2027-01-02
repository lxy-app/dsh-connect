import assert from 'node:assert/strict';
import test from 'node:test';

import { buildSessionCatalogUrl, CATALOG_SESSION_ID, openSessionCatalogStream, type SessionCatalogSocketFactory } from '@shared/lib/session-catalog-stream';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  closed = false;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  emit(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  close(): void { this.closed = true; this.onclose?.(); }
}

test('catalog stream uses the dedicated catalog route and forwards only summary events', () => {
  const url = buildSessionCatalogUrl({ serverUrl: 'https://connect.example.com', accessToken: 'secret', deviceId: 'dev-1', workspaceId: 'ws-1' }, true);
  assert.match(url, /\/v1\/mobile\/session-catalog\/ws/);
  assert.match(url, new RegExp(`sessionId=${CATALOG_SESSION_ID}`));
  assert.match(url, /accessToken=secret/);
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  try {
    let opened = 0;
    let summaries = 0;
    let closed = 0;
    const errors: unknown[] = [];
    const socket = openSessionCatalogStream({
      serverUrl: 'https://connect.example.com',
      accessToken: 'secret',
      deviceId: 'dev-1',
      workspaceId: 'ws-1',
    }, {
      onOpen: () => { opened += 1; },
      onClose: () => { closed += 1; },
      onSummary: () => { summaries += 1; },
      onError: (error) => { errors.push(error); },
    }, true, FakeSocket as unknown as SessionCatalogSocketFactory);
    const fake = FakeSocket.instances.at(-1)!;
    fake.onopen?.();
    fake.emit({ type: 'event', kind: 'session.event', data: { type: 'turn/end' } });
    fake.emit({ type: 'event', kind: 'session.summary', data: { type: 'tool/start' } });
    fake.emit({ type: 'event', kind: 'session.summary', data: { type: 'turn/end' } });
    fake.emit({ type: 'error', error: { code: 'unauthorized', message: 'revoked', retryable: false } });
    assert.equal(opened, 1);
    assert.equal(summaries, 1);
    assert.deepEqual(errors, [{ code: 'unauthorized', message: 'revoked', retryable: false }]);
    socket.close();
    assert.equal(fake.closed, true);
    assert.equal(closed, 1, 'revocation closes the peer socket and caller-owned close() must not emit a duplicate callback');
  } finally {
    globalThis.WebSocket = previous;
  }
});

test('catalog stream reconnects retryable close and stops after revocation', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  FakeSocket.instances = [];
  const errors: { code: string; retryable: boolean }[] = [];
  const stream = openSessionCatalogStream({
    serverUrl: 'https://connect.example.com',
    accessToken: 'secret',
    deviceId: 'dev-1',
    workspaceId: 'ws-1',
  }, {
    onOpen: () => undefined,
    onClose: () => undefined,
    onSummary: () => undefined,
    onError: (error) => { errors.push(error); },
  }, true, FakeSocket as unknown as SessionCatalogSocketFactory);
  const first = FakeSocket.instances[0]!;
  first.emit({ type: 'error', error: { code: 'device_offline', message: 'offline', retryable: true } });
  first.close();
  context.mock.timers.tick(999);
  assert.equal(FakeSocket.instances.length, 1);
  context.mock.timers.tick(1);
  assert.equal(FakeSocket.instances.length, 2);
  const second = FakeSocket.instances[1]!;
  second.emit({ type: 'error', error: { code: 'unauthorized', message: 'revoked', retryable: false } });
  assert.equal(second.closed, true);
  context.mock.timers.tick(30_000);
  assert.equal(FakeSocket.instances.length, 2);
  assert.deepEqual(errors.map((error) => error.code), ['device_offline', 'unauthorized']);
  stream.close();
});
