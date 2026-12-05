import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Client bundle is a classic script accepted by the DSH module loader', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  assert.match(source, /window\.__ModuleLoader__\.load\(/);
  assert.doesNotMatch(source, /^\s*(?:export|import)\b/m);
});
test('Owner panel renders only bounded hashed session-list diagnostics', async () => {
  const [client, host, runtime] = await Promise.all([
    readFile(new URL('../../dist/client.js', import.meta.url), 'utf8'),
    readFile(new URL('../../dist/index.js', import.meta.url), 'utf8'),
    readFile(new URL('../../dist/lib/runtime.js', import.meta.url), 'utf8'),
  ]);
  assert.match(client, /status\.sessionListDiagnostics\?\.slice\(0, 5\)/);
  assert.match(client, /listDiagnosticTitle/);
  assert.match(host, /peer\.principal\.kind !== 'owner'/);
  assert.match(host, /sessionListDiagnostics: runtime\?\.sessionListDiagnostics\(\) \?\? \[\]/);
  assert.match(runtime, /this\.#sessionListDiagnostics\.record\(message\)/);
});


test('Desktop panel uses silver-white brand tokens with contrasting foregrounds', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  for (const token of [
    '--dsc-brand:#4B5563', '--dsc-brand-soft:#E8EDF2', '--dsc-on-brand:#FFFFFF',
    '--dsc-brand:#F4F6F8', '--dsc-brand-soft:#353B43', '--dsc-on-brand:#171A1F',
  ]) {
    assert.ok(source.includes(token), `missing Connector brand token: ${token}`);
  }
  assert.doesNotMatch(source, /--dsw-alias-brand-primary/);
  assert.match(source, /hostIsDark\(\) \? 'dark' : 'light'/);
});

test('Desktop panel can still change its own grants after pairing', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  // Only the post-pairing grant editor calls this RPC; pairing itself uses
  // pair.authorize. Losing the call would silently make grants read-only again.
  assert.match(source, /pair\.updateGrants/);
});

test('Desktop panel no longer exposes per-phone access management', async () => {
  const [clientSource, hostSource, runtimeSource] = await Promise.all([
    readFile(new URL('../../dist/client.js', import.meta.url), 'utf8'),
    readFile(new URL('../../dist/index.js', import.meta.url), 'utf8'),
    readFile(new URL('../../dist/lib/runtime.js', import.meta.url), 'utf8'),
  ]);
  for (const source of [clientSource, hostSource, runtimeSource]) {
    assert.doesNotMatch(source, /mobile\.access\.(?:list|decide)/);
  }
  for (const token of ['mobileAccess', 'accessSection', 'allowAccess', 'revokeAccess']) {
    assert.ok(!clientSource.includes(token), `removed phone access UI remains in client bundle: ${token}`);
  }
  // Desktop grants, including the explicit remote-approval scope, remain editable.
  assert.match(clientSource, /pair\.updateGrants/);
  assert.match(clientSource, /approve: 'Remote approvals'/);
  assert.match(runtimeSource, /interaction\.audience/);
});

test('Desktop grant editor supports bounded search, selected-only review and global select all', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  for (const token of [
    '.dsc-grant-workspace-list{max-height:326px;overflow-y:auto',
    'grantWorkspaceQuery', 'grantOnlySelected', 'grantWorkspaceListRef',
    'noWorkspaceMatches', 'clearWorkspaceFilter', 'grantsInvalid',
    'Search workspace names or paths', 'Selected only',
  ]) {
    assert.ok(source.includes(token), `missing workspace grant editor capability: ${token}`);
  }
  const selectAll = source.split('const toggleAllGrantWorkspaces')[1]?.split('const toggleGrantScope')[0];
  assert.ok(selectAll, 'select-all handler must remain in the client bundle');
  assert.match(selectAll, /workspaces\.map\(\(workspace\) => workspace\.id\)/);
  assert.doesNotMatch(selectAll, /visibleGrantWorkspaces|normalizedGrantWorkspaceQuery|grantOnlySelected/);
  const filter = source.split('const visibleGrantWorkspaces')[1]?.split('const grantSelectionValid')[0];
  assert.ok(filter, 'workspace filter must remain in the client bundle');
  assert.match(filter, /workspace\.title/);
  assert.match(filter, /workspace\.path/);
  assert.match(source, /input\.indeterminate = selectedWorkspaceCount > 0/);
  assert.match(source, /!grantDirty \|\| !grantSelectionValid/);
});

test('Desktop panel shows the shared pending card and sends an explicit Owner decision', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  assert.match(source, /call\(ctx, 'interaction\.pending'\)/);
  assert.match(source, /call\(ctx, 'interaction\.decide', \{/);
  assert.match(source, /call\(ctx, 'interaction\.takeover', \{ interactionId \}\)/);
  assert.match(source, /pendingInteractions\.map\(\(item\) =>/);
  assert.match(source, /onClick: \(\) => decide\(item, 'allow-once'\)/);
  assert.match(source, /onClick: \(\) => decide\(item, 'reject'\)/);
  assert.match(source, /item\.questions\?\.map\(\(question\) =>/);
});

test('Session dock mirrors the chat scroll padding and centered content column', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  const axisStyles = source.split('.dsc-session-dock-axis{')[1]?.split('}')[0];
  const dockStyles = source.split('.dsc-session-dock{')[1]?.split('}')[0];
  assert.ok(axisStyles, 'session dock layout axis must exist');
  assert.ok(dockStyles, 'session dock styles must exist');
  for (const token of [
    'box-sizing:border-box',
    'width:100%',
    'padding-inline:calc(var(--dsh-composer-side-clearance,16px) + 16px)',
  ]) {
    assert.ok(axisStyles.includes(token), `session dock axis must mirror the chat scroller: ${token}`);
  }
  for (const token of [
    'box-sizing:border-box',
    'width:100%',
    'max-width:var(--dsh-chat-content-width,920px)',
    'margin:0 auto 12px',
  ]) {
    assert.ok(dockStyles.includes(token), `session dock must follow the host content column: ${token}`);
  }
  const dock = source.split('function SessionApprovalDock')[1]?.split('function Connector(')[0];
  assert.ok(dock, 'session-scoped dock must exist');
  assert.match(dock, /visible && h\('div', \{ className: 'dsc-session-dock-axis' \}, h\('section', \{ className: 'dsc-session-dock'/);
});

test('Session dock registers a list entry and filters one Host session before rendering or deciding', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  const dock = source.split('function SessionApprovalDock')[1]?.split('function Connector(')[0];
  assert.ok(dock, 'session-scoped dock must exist');
  assert.match(source, /ctx\.slots\.inject\('conversation\.input\.dock'/);
  assert.match(source, /name: 'conversation\.input\.dock', id: 'dsh-connect-approval', order: 5/);
  assert.doesNotMatch(source, /name: 'conversation\.input\.dock', key:/);
  assert.match(dock, /item\.sessionId === sessionId/);
  assert.match(dock, /snapshot\.sessionId === sessionId \? snapshot\.items : \[\]/);
  assert.match(dock, /activeSession\.current !== sessionId/);
  assert.match(source, /h\(SessionApprovalDock, \{ key: sessionId, ctx, t, sessionId \}\)/);
  assert.match(dock, /request !== generation/);
  assert.match(dock, /inflightDecision\.current = item\.interactionId/);
  assert.match(dock, /remote-access\/denied/);
  assert.match(dock, /accessDenied\.current = true/);
  assert.match(dock, /setFetchError\(null\)/);
  assert.match(dock, /uncertainIds\.current\.has\(item\.interactionId\)/);
  assert.match(dock, /!uncertainIds\.current\.has\(item\.interactionId\)/);
  assert.match(dock, /announcedIds\.current\.has\(item\.interactionId\)/);
  assert.match(dock, /'aria-live': 'polite'/);
  assert.match(dock, /h\('fieldset'/);
  assert.match(dock, /h\('legend'/);
  assert.match(dock, /'aria-label': `\$\{question\.question\}/);
  assert.match(source, /max-height:min\(45vh,420px\);overflow-y:auto;overscroll-behavior:contain/);
  assert.match(dock, /clearInterval\(poll\); clearInterval\(tick\)/);
  assert.match(dock, /interaction\.decide/);
  assert.match(dock, /interaction\.takeover/);
  assert.match(dock, /question\.options\?\.map/);
  assert.match(dock, /decision === 'allow-once' \? 'decisionAllowed' : 'decisionRejected'/);
  assert.match(dock, /item\.kind === 'question' \? 'questionAnswered'/);
  assert.match(dock, /Date\.parse\(item\.expiresAt\) <= Date\.now\(\)/);
  assert.match(dock, /'aria-busy': busy\?\.sessionId === sessionId/);
  assert.match(dock, /seconds === 0 \? t\('pendingExpired'\)/);
  assert.match(dock, /busy\?\.id === item\.interactionId \? t\('deciding'\)/);
  assert.match(dock, /decisionUnconfirmed/);
});

test('Background status polling does not erase authorization errors', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  const refresh = source.split('const refresh = useCallback')[1]?.split('useEffect')[0];
  assert.ok(refresh, 'refresh callback must remain in the client bundle');
  assert.doesNotMatch(refresh, /setError\(''\)/);
  assert.match(source, /DSH Connect authorization submitted/);
});
