import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionListDiagnostics } from '../src/lib/session-list-diagnostics.js';

test('Owner diagnostics retain fixed session.list stages without raw command details', () => {
  const diagnostics = new SessionListDiagnostics();
  const hash = 'a0b1c2d3e4f50607';
  const line = (stage: string) => `DSH Connect session.list trace=1 requestHash=${hash} ${stage}`;
  diagnostics.record(line('command_received'));
  diagnostics.record(line('host_started'));
  diagnostics.record(line('host_timeout pending=true elapsedMs=15000'));
  assert.deepEqual(diagnostics.recent().map((entry) => [entry.requestHash, entry.stage, entry.hostTimedOut, entry.hostFinished, entry.hostElapsedMs]),
    [[hash, 'host_pending', true, false, 15000]]);
  diagnostics.record(line('host_finished outcome=error category=timeout elapsedMs=15001'));
  diagnostics.record(line('response_constructed outcome=error category=timeout'));
  assert.deepEqual(diagnostics.recent().map((entry) => [entry.stage, entry.hostTimedOut, entry.hostFinished, entry.outcome, entry.category]),
    [['response_constructed', true, true, 'error', 'timeout']]);
  assert.equal(JSON.stringify(diagnostics.recent()).includes('token'), false);
});

test('diagnostics distinguish oversized result and send failure from slow Host', () => {
  const diagnostics = new SessionListDiagnostics();
  const line = (stage: string) => `DSH Connect session.list trace=5 requestHash=abcdef1234567890 ${stage}`;
  diagnostics.record(line('command_received'));
  diagnostics.record(line('host_started'));
  diagnostics.record(line('host_finished outcome=success elapsedMs=200'));
  diagnostics.record(line('response_constructed outcome=success'));
  diagnostics.record(line('response_bytes value=90012'));
  diagnostics.record(line('send_failed category=payload_too_large'));
  assert.deepEqual(diagnostics.recent().map((entry) => [entry.stage, entry.hostElapsedMs, entry.responseBytes, entry.sendCategory]),
    [['send_failed', 200, 90012, 'payload_too_large']]);
  diagnostics.record(line('send_queued'));
  assert.equal(diagnostics.recent()[0]?.stage, 'send_queued');
});

test('diagnostics refuse arbitrary messages and retain only eight hashed requests', () => {
  const diagnostics = new SessionListDiagnostics();
  diagnostics.record('DSH Connect session.list trace=1 requestHash=secret command_received');
  diagnostics.record('DSH Connect session.list trace=1 requestHash=abcdef1234567890 host_finished outcome=error category=token=/secret elapsedMs=10');
  diagnostics.record('DSH Connect session.list trace=1 requestHash=abcdef1234567890 host_started /private/path');
  assert.deepEqual(diagnostics.recent(), []);
  for (let index = 0; index < 12; index += 1) {
    const hash = index.toString(16).padStart(16, '0');
    diagnostics.record(`DSH Connect session.list trace=${index} requestHash=${hash} command_received`);
  }
  assert.equal(diagnostics.recent().length, 8);
  assert.equal(diagnostics.recent()[0]?.requestHash, '000000000000000b');
  assert.equal(diagnostics.recent().at(-1)?.requestHash, '0000000000000004');
});

test('diagnostics reset a repeated request without carrying a stale timeout into the new run', () => {
  const diagnostics = new SessionListDiagnostics();
  const line = (stage: string) => `DSH Connect session.list trace=1 requestHash=abcdef1234567890 ${stage}`;
  diagnostics.record(line('command_received'));
  diagnostics.record(line('host_timeout pending=true elapsedMs=15000'));
  diagnostics.record(line('command_received'));
  assert.equal(diagnostics.recent()[0]?.hostTimedOut, false);
  assert.equal(diagnostics.recent()[0]?.hostElapsedMs, undefined);
});
