import assert from 'node:assert/strict';
import test from 'node:test';
import { AttachmentDiagnostics } from '../src/lib/attachment-diagnostics.js';
import type { AttachmentDiagnosticEntry, AttachmentFetchDiagnostic } from '../src/lib/attachment-diagnostics.js';
import { AttachmentFetcher } from '../src/lib/attachment-fetch.js';
import { AttachmentIndex } from '../src/lib/attachment-index.js';
import type { StoredPathDeclaration } from '../src/lib/attachment-index.js';
import type { FileBaseline } from '../src/lib/attachment-policy.js';

const baseline: FileBaseline = { dev: 1, ino: 2, size: 3, mtimeNs: 4 };
const declaration: StoredPathDeclaration = {
  attachmentId: 'att_private', sessionId: 'session-private', workspaceId: 'workspace-private',
  source: 'deliverable', seq: 44, path: '/work/a/private.pdf', name: 'private.pdf', kind: 'file',
  mime: 'application/pdf', bytes: 3, baseline,
};

function setup(input: {
  readonly readBytes: () => Promise<Uint8Array>;
  readonly upload: () => Promise<void>;
  readonly diagnostics: AttachmentFetchDiagnostic[];
}) {
  const index = new AttachmentIndex();
  index.remember(declaration);
  const fetcher = new AttachmentFetcher({
    index,
    readBytes: input.readBytes,
    upload: input.upload,
    diagnostic: (diagnostic) => { input.diagnostics.push(diagnostic); },
    maxBytes: 20,
    resolveWorkspaceRoot: () => '/work/a',
    stat: async () => baseline,
  });
  return fetcher;
}

test('attachment read diagnostics retain safe error facts without paths or messages', async () => {
  const diagnostics: AttachmentFetchDiagnostic[] = [];
  const fetcher = setup({
    diagnostics,
    readBytes: async () => {
      throw Object.assign(new Error('could not read /work/a/private.pdf'), {
        name: 'HostReadError',
        code: 'workspace-file/host-unavailable',
        cause: Object.assign(new Error('socket /work/a/private.pdf'), { code: 'ECONNREFUSED' }),
      });
    },
    upload: async () => assert.fail('upload must not run after a read failure'),
  });

  await assert.rejects(fetcher.fetch(
    { sessionId: 'session-private', attachmentId: 'att_private' },
    { signal: new AbortController().signal },
  ), { code: 'attachment_unavailable' });

  assert.deepEqual(diagnostics.map(({ stage, outcome }) => ({ stage, outcome })), [
    { stage: 'read', outcome: 'started' },
    { stage: 'read', outcome: 'failed' },
  ]);
  assert.equal(diagnostics[1]?.errorName, 'HostReadError');
  assert.equal(diagnostics[1]?.errorCode, 'workspace-file/host-unavailable');
  assert.equal(diagnostics[1]?.causeCode, 'ECONNREFUSED');
  const serialized = JSON.stringify(diagnostics);
  assert.equal(serialized.includes('/work/a'), false);
  assert.equal(serialized.includes('private.pdf'), false);
  assert.equal(serialized.includes('could not read'), false);
});

test('attachment upload diagnostics preserve HTTP status and never leak error messages', async () => {
  const diagnostics: AttachmentFetchDiagnostic[] = [];
  const fetcher = setup({
    diagnostics,
    readBytes: async () => new Uint8Array([1, 2, 3]),
    upload: async () => {
      throw Object.assign(new Error('upload /work/a/private.pdf failed'), { name: 'UploadError', status: 503 });
    },
  });

  await assert.rejects(fetcher.fetch(
    { sessionId: 'session-private', attachmentId: 'att_private' },
    { signal: new AbortController().signal },
  ), { code: 'attachment_failed' });

  assert.deepEqual(diagnostics.map(({ stage, outcome }) => ({ stage, outcome })), [
    { stage: 'read', outcome: 'started' },
    { stage: 'read', outcome: 'succeeded' },
    { stage: 'upload', outcome: 'started' },
    { stage: 'upload', outcome: 'failed' },
  ]);
  assert.equal(diagnostics.at(-1)?.httpStatus, 503);
  assert.equal(diagnostics.at(-1)?.errorName, 'UploadError');
  assert.equal(JSON.stringify(diagnostics).includes('/work/a'), false);
});

test('attachment diagnostics report successful reads and uploads in order', async () => {
  const diagnostics: AttachmentFetchDiagnostic[] = [];
  const fetcher = setup({
    diagnostics,
    readBytes: async () => new Uint8Array([1, 2, 3]),
    upload: async () => {},
  });

  const result = await fetcher.fetch(
    { sessionId: 'session-private', attachmentId: 'att_private' },
    { signal: new AbortController().signal },
  );

  assert.equal(result.status, 'ready');
  assert.deepEqual(diagnostics.map(({ stage, outcome }) => ({ stage, outcome })), [
    { stage: 'read', outcome: 'started' },
    { stage: 'read', outcome: 'succeeded' },
    { stage: 'upload', outcome: 'started' },
    { stage: 'upload', outcome: 'succeeded' },
  ]);
});

test('attachment diagnostics stay bounded and expose newest entries first', () => {
  const diagnostics = new AttachmentDiagnostics();
  for (let index = 0; index < 70; index += 1) {
    diagnostics.record({
      stage: 'read', outcome: 'started', attachmentId: `att_${index}`, source: 'deliverable', bytes: index,
    });
  }

  const entries: readonly AttachmentDiagnosticEntry[] = diagnostics.recent();
  assert.equal(entries.length, 64);
  assert.equal(entries[0]?.attachmentId, 'att_69');
  assert.equal(entries.at(-1)?.attachmentId, 'att_6');
  assert.ok(entries.every((entry) => typeof entry.observedAt === 'string'));
});
