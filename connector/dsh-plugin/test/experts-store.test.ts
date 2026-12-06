import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExpertDomain, ExpertDomainTable, Peer } from '../src/host-api.js';
import { expertLocalRpc } from '../src/lib/experts/local-rpc.js';
import type { ExpertRuntime } from '../src/lib/experts/runtime.js';
import { ExpertLocalStore, versionKey } from '../src/lib/experts/store.js';
import type { CatalogWatermark, InstalledExpert } from '../src/lib/experts/store.js';
import { freezePersonalDraft } from '../src/lib/experts/schema.js';

class Table<T> implements ExpertDomainTable<T> {
  readonly rows = new Map<string, T>();
  get(key: string) { return this.rows.get(key); }
  entries() { return this.rows.entries(); }
  async put(key: string, value: T) { this.rows.set(key, value); }
}
function domain(): ExpertDomain {
  const tables = new Map<string, Table<unknown>>();
  return {
    table<T>(name: string): ExpertDomainTable<T> {
      let table = tables.get(name); if (!table) { table = new Table(); tables.set(name, table); }
      return table as Table<T>;
    }, async close() {},
  };
}

const snapshot = freezePersonalDraft({ expertId: 'legacy', version: '1', title: 'PM', roleLabel: 'PM', summary: 'S',
  scenarios: [], instructions: 'Historical role', updatedAt: '2026-12-03T00:00:00.000Z' });

// Seed the in-memory domain with historical facts, never write real Profile storage.
function historicalStore(storage: ExpertDomain): ExpertLocalStore {
  const row: InstalledExpert = { ...snapshot.ref, manifestJson: snapshot.manifestJson, origin: 'catalog', status: 'ready',
    blockers: [], installedAt: '2026-12-03T00:00:00.000Z', releaseId: 'release-1' };
  void storage.table<InstalledExpert>('installed').put(versionKey(snapshot.ref), row);
  return new ExpertLocalStore(storage);
}

test('historical storage layout and parsers remain unchanged', async () => {
  let openedName = ''; let tableNames: string[] = [];
  await ExpertLocalStore.open({ open: async (spec) => {
    const value = spec as { name: string; tables: Record<string, unknown> };
    openedName = value.name; tableNames = Object.keys(value.tables);
    return domain();
  } });
  assert.equal(openedName, 'dsh_connect_experts');
  assert.deepEqual(tableNames.sort(), ['catalog_state', 'drafts', 'installed']);
});

test('historical exact snapshot supplies role, but withdrawal and mismatched digest fail closed', async () => {
  const storage = domain(); const store = historicalStore(storage);
  assert.equal(store.roleFor(snapshot.ref), 'Historical role');
  assert.throws(() => store.roleFor({ ...snapshot.ref, sha256: 'b'.repeat(64) }), { code: 'expert_version_conflict' });
  assert.match(versionKey({ expertId: 'a.b', version: 'v1@draft' }), /^[A-Za-z0-9_-]+$/);
  const watermark: CatalogWatermark = { ...snapshot.ref, releaseId: 'release-1', status: 'withdrawn',
    checkedAt: '2026-12-03T00:00:00.000Z' };
  await storage.table<CatalogWatermark>('catalog_state').put(versionKey(snapshot.ref), watermark);
  assert.equal(store.withdrawn(snapshot.ref), true);
  assert.throws(() => store.roleFor(snapshot.ref), { code: 'expert_revoked_known' });
  assert.throws(() => new ExpertLocalStore(storage).roleFor(snapshot.ref), { code: 'expert_revoked_known' });
});

test('retired local Expert writes reject before touching storage or Server', async () => {
  const runtime = new Proxy({} as ExpertRuntime, { get: () => { throw new Error('legacy runtime must not be used'); } });
  const owner = { principal: { kind: 'owner' } } as Peer;
  for (const endpoint of ['expert.personal.save', 'expert.draft.upsert', 'expert.draft.prepare',
    'expert.submission.submit', 'expert.catalog.list', 'expert.catalog.install', 'expert.local.list',
    'expert.session.prompt', 'expert.session.select', 'expert.session.wake', 'expert.session.reconcileMalformed'] as const) {
    const result = await expertLocalRpc(endpoint, {}, owner, new AbortController().signal, runtime);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'method_not_supported');
  }
});

test('historical draft listing remains read-only and local RPC is owner-only', async () => {
  const storage = domain(); const store = new ExpertLocalStore(storage);
  const draft = { expertId: 'legacy', version: '1', title: 'PM', roleLabel: 'PM', summary: 'S', scenarios: [],
    instructions: 'Historical role', updatedAt: '2026-12-03T00:00:00.000Z' };
  await storage.table('drafts').put('draft_legacy', draft);
  assert.deepEqual(store.drafts(), [draft]);
  const result = await expertLocalRpc('expert.draft.list', {}, { principal: { kind: 'member' } } as Peer,
    new AbortController().signal, null as unknown as ExpertRuntime);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'remote-access/denied');
});
