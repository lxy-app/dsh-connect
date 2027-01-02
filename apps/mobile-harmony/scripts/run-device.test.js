'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const script = path.join(__dirname, 'run-device.sh');
function run(targets, selected = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-device-'));
  const signing = path.join(dir, 'signing.json');
  const log = path.join(dir, 'calls');
  fs.writeFileSync(signing, '{}');
  fs.writeFileSync(path.join(dir, 'hdc'), ['#!/bin/sh', 'echo hdc >> "$MOCK_CALLS"', 'if [ "$1" = list ]; then echo "$MOCK_TARGETS"; fi'].join('\n'));
  fs.writeFileSync(path.join(dir, 'npm'), ['#!/bin/sh', 'echo npm >> "$MOCK_CALLS"', 'exit 1'].join('\n'));
  fs.chmodSync(path.join(dir, 'hdc'), 0o755);
  fs.chmodSync(path.join(dir, 'npm'), 0o755);
  try {
    const env = { ...process.env, PATH: dir + ':' + process.env.PATH, EXPO_HARMONY_SIGNING_CONFIG_FILE: signing, HDC_TARGET: selected, MOCK_TARGETS: targets, MOCK_CALLS: log };
    const result = spawnSync('bash', [script], { env, encoding: 'utf8' });
    return { result, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
test('no device stops before native build', () => {
  const { result, calls } = run('[Empty]');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /未发现鸿蒙设备/);
  assert.doesNotMatch(calls, /npm/);
});
test('multiple devices require explicit selection', () => {
  const { result, calls } = run('device-a\ndevice-b');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HDC_TARGET/);
  assert.doesNotMatch(calls, /npm/);
});
test('failed native setup does not install', () => {
  const { result, calls } = run('device-a\ndevice-b', 'device-b');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /原生工程生成失败/);
  assert.match(calls, /npm/);
  assert.equal((calls.match(/hdc/g) || []).length, 1);
});
