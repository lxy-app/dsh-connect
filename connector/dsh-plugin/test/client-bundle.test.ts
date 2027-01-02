import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('generated expert dialog inserts a short semantic chip with revision-bound slash serialization', async () => {
  const [client, host] = await Promise.all([
    readFile(new URL('../../src/client.ts', import.meta.url), 'utf8'),
    readFile(new URL('../../src/index.ts', import.meta.url), 'utf8'),
  ]);
  const chooser = client.split('function GeneratedExpertQuickPick(')[1]?.split('function ExpertInvocationNotice(')[0];
  assert.ok(chooser);
  assert.match(chooser, /expert\.creation\.list/);
  assert.match(chooser, /expert\.creation\.get/);
  assert.match(chooser, /inputActions\.captureInsertion\(\)/);
  assert.match(chooser, /slash\/input-insert-reference/);
  assert.match(chooser, /GENERATED_EXPERT_SENTINEL/);
  assert.match(chooser, /dialogRef\.current\?\.showModal\(\)/);
  assert.match(chooser, /dsc-generated-dialog-risk-\$\{sessionId\}/);
  assert.match(chooser, /slash\/input-insert-text/);
  assert.match(chooser, /focusComposerOnClose\.current = true/);
  assert.match(chooser, /newExpertSearch/);
  assert.match(client, /newExpertButton: '＋ 专家'/);
  assert.match(client, /newExpertSelected: '专家 · \{name\}'/);
  assert.doesNotMatch(client, /newExpertButton: '＋ 专家（本条）'/);
  assert.match(chooser, /inputActions\.persistDraft\(\)/);
  assert.match(client, /return `\/dshc-expert-\$\{name\}-\$\{revision\.slice\(0, 12\)\} `/);
  assert.match(client, /clipboardText\(\) \{ return GENERATED_EXPERT_SENTINEL; \}/);
  assert.doesNotMatch(chooser, /inputActions\.insertText\(|h\('select'/);
  assert.doesNotMatch(chooser, /inputActions\.submit\(|expert\.session\.prompt|onClick: .*send/);
  assert.match(client, /id: 'dsh-connect-generated-expert-picker'/);
  // The picker renders no inline hint: long copy inside the tool row reflowed the composer.
  assert.doesNotMatch(chooser, /h\('small'/);
  assert.match(chooser, /\.notify\?\.\('error', message\)/);
  assert.match(client, /\.dsc-generated-quick-pick\{[^}]*flex-wrap:nowrap/);
  assert.doesNotMatch(client, /\.dsc-generated-quick-pick small/);
  assert.match(host, /GeneratedExpertSkillProvider/);
  assert.match(host, /generatedExpertPromptVerdict/);
});

test('generated expert selection admits attachments, keeps its own pre-send gate, and explains what still blocks', async () => {
  const [client, host] = await Promise.all([
    readFile(new URL('../../src/client.ts', import.meta.url), 'utf8'),
    readFile(new URL('../../src/index.ts', import.meta.url), 'utf8'),
  ]);
  const chooser = client.split('function GeneratedExpertQuickPick(')[1]?.split('function ExpertInvocationNotice(')[0];
  const notice = client.split('function ExpertInvocationNotice(')[1]?.split('const DICTS')[0];
  assert.ok(chooser && notice);
  // Attachments are never a blocker; references, another command, quotes and a busy composer are.
  const blocker = client.split('function draftBlocker(')[1]?.split('/** A one-message insertion control')[0];
  assert.ok(blocker);
  assert.match(chooser, /draftBlocker\(live\.state, live\.semantic\)/);
  assert.doesNotMatch(blocker, /attachmentIds/);
  for (const reason of ['busy', 'reference', 'command', 'quote']) assert.match(blocker, new RegExp(`'${reason}'`));
  for (const key of ['newExpertBlocked_busy', 'newExpertBlocked_reference', 'newExpertBlocked_command', 'newExpertBlocked_quote',
    'newExpertSendChanged', 'newExpertSendUnavailable', 'expertRejectedTitle', 'expertRejected_not-injected']) {
    assert.ok(client.includes(key), `missing copy: ${key}`);
  }
  assert.doesNotMatch(client, /newExpertOnlyBlank/);
  // The codec asks the Host for a pre-send verdict and never sends on its own.
  assert.match(client, /await call\(ctx, 'expert\.invocation\.check', \{ name, revision \}\)/);
  assert.doesNotMatch(client, /expert\.session\.prompt/);
  assert.match(host, /case 'expert\.invocation\.check'/);
  assert.match(host, /case 'expert\.invocation\.status'/);
  assert.match(host, /case 'expert\.invocation\.dismiss'/);
  assert.match(notice, /expert\.invocation\.status/);
  assert.match(notice, /expert\.invocation\.dismiss/);
  assert.match(client, /id: 'dsh-connect-expert-rejected'/);
  // The model-boundary guard is registered whenever the plugin can listen, ahead of DSH skill injection.
  assert.match(host, /\{ prepend: true \}/);
  assert.match(host, /generatedExpertSkillName\(name, revision\)/);
});

test('AI expert creation previews editable files and never uses legacy installation', async () => {
  const [client, host] = await Promise.all([
    readFile(new URL('../../src/client.ts', import.meta.url), 'utf8'),
    readFile(new URL('../../src/index.ts', import.meta.url), 'utf8'),
  ]);
  const manager = client.split('function ExpertCreationManager(')[1]?.split('function AssetInventoryPanel(')[0];
  assert.ok(manager);
  for (const method of ['expert.creation.model', 'expert.creation.start', 'expert.creation.status', 'expert.creation.save', 'expert.creation.list',
    'expert.creation.get', 'expert.creation.update']) {
    assert.ok(manager.includes(method), `missing creation flow: ${method}`);
    assert.ok(host.includes(`case '${method}'`), `missing Owner RPC: ${method}`);
  }
  assert.match(manager, /expectedRevision: editing\.revision/);
  assert.match(manager, /creationEdit/);
  assert.match(client, /CREATION_PENDING_KEY/);
  assert.match(client, /persistCreationResume\(\)/);
  assert.match(manager, /creationJson/);
  assert.match(manager, /creationMarkdown/);
  assert.match(manager, /creationIntro/);
  assert.match(manager, /h\('select', \{ id: 'dsc-creation-model'/);
  assert.match(manager, /creationModelKey\(option\)/);
  assert.match(manager, /result\.options\.find\(\(option\) => option\.available\) \?\? defaultOption \?\? null/);
  assert.match(manager, /creationModelSelected/);
  assert.match(manager, /disabled: busy \|\| Boolean\(jobId\)/);
  assert.match(manager, /!model\?\.available/);
  assert.match(manager, /result\.errorMessage/);
  assert.match(manager, /code === 'outcome_unknown'/);
  assert.match(manager, /setBusy\(false\); setUncertain\(true\)/);
  assert.match(manager, /if \(!jobId \|\| uncertain\) return/);
  assert.match(manager, /t\('creationCheckAgain'\)/);
  assert.match(manager, /creationFailureMessage\(t, code\)/);
  assert.match(manager, /modelLoading &&/);
  assert.match(manager, /setModelRevision/);
  assert.match(manager, /creationTechnicalDetails/);
  assert.match(client, /creationError_invalid_draft/);
  assert.match(client, /creationError_invalid_request/);
  assert.match(client, /creationError_model_unavailable/);
  assert.match(client, /\.dsc-expert-row>\.dsc-button\{flex:0 0 auto;min-width:104px;white-space:nowrap\}/);
  assert.match(client, /\.dsc-expert-meta\{flex:1;min-width:0\}/);
  assert.match(client, /请先到「专家」页创建/);
  assert.match(client, /生成过程会创建可留在会话历史中的独立会话/);
  assert.doesNotMatch(manager, /expert\.personal\.save|expert\.submission\.submit|expert\.session\.prompt|expert\.catalog\.install/);
  assert.doesNotMatch(manager, /ExpertPicker|inputTriggers\.registerSource/);
});

test('creation failure recovery stays explicit, bounded and safe for unknown outcomes', async () => {
  const client = await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8');
  const manager = client.split('function ExpertCreationManager(')[1]?.split('function AssetInventoryPanel(')[0];
  assert.ok(manager);
  assert.match(manager, /new TextEncoder\(\)\.encode\(description\)\.byteLength > 4096/);
  assert.match(manager, /descriptionTooLarge \|\| busy \|\| jobId/);
  assert.match(manager, /'request_in_flight'\]\.includes\(code\)/);
  assert.match(manager, /setJobId\(creationResume\.jobId\); setBusy\(false\); setUncertain\(true\)/);
  assert.match(manager, /creationError_status_unavailable/);
  assert.doesNotMatch(manager, /creationStatusPending.*describeError/);
  assert.match(manager, /if \(busy \|\| jobId\) return/);
  assert.match(manager, /disabled: busy \|\| Boolean\(jobId\), onClick: \(\) => void editExisting/);
  assert.match(manager, /error\?\.code !== 'outcome_unknown'/);
  assert.match(manager, /creationExistingSessionUnknown/);
  assert.match(manager, /setJobId\(''\); setUncertain\(false\)/);
  assert.match(client, /\.dsc-expert-row>\.dsc-expert-meta\{width:100%\}/);
  assert.match(client, /creationDescriptionTooLarge: '需求描述超过 4096 字节/);
  assert.match(client, /creationDescriptionTooLarge: 'The description exceeds 4096 bytes/);
});

test('desktop main tab uses Experts without renaming the read-only asset inventory', async () => {
  const client = await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8');
  const tabs = client.split("h('div', { className: 'dsc-panel-tabs', role: 'group'")[1]?.split("\n        panelSection === 'assets' ?")[0];
  assert.ok(tabs);
  assert.match(tabs, /'aria-label': t\('experts'\)/);
  assert.match(tabs, /onClick: \(\) => setPanelSection\('assets'\) \}, t\('experts'\)\)/);
  assert.doesNotMatch(tabs, /t\('assetInventory'\)/);
  assert.match(client, /assetInventory: 'AI 资产'/);
  assert.match(client, /assetInventoryTab: '本机资源盘点'/);
});
test('legacy expert runtime is absent while new generated Skill remains registered', async () => {
  const [host, client] = await Promise.all([
    readFile(new URL('../../dist/index.js', import.meta.url), 'utf8'),
    readFile(new URL('../../dist/client.js', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(host, /ExpertRuntime|expert\.session\.(get|reconcile)/);
  assert.match(host, /GeneratedExpertSkillProvider/);
  assert.match(client, /dsh-connect-generated-expert-ref/);
  assert.doesNotMatch(client, /isRetiredNamespace/);
});

test('AI asset inventory stays in a separate read-only Owner panel', async () => {
  const [client, host] = await Promise.all([
    readFile(new URL('../../dist/client.js', import.meta.url), 'utf8'),
    readFile(new URL('../../dist/index.js', import.meta.url), 'utf8'),
  ]);
  assert.match(client, /asset\.local\.list/);
  assert.match(client, /旧专家不纳入此资产盘点，原数据仍保留/);
  assert.doesNotMatch(client, /onClick: \(\) => setPanelSection\('experts'\)/);
  assert.match(client, /panelSection === 'assets'/);
  assert.match(client, /assetFilterEmpty/);
  assert.match(client, /assetWorkspaceLoading/);
  assert.match(client, /assetRetryWorkspaces/);
  assert.match(client, /assetStart/);
  assert.match(client, /role: 'group', 'aria-label': t\('experts'\)/);
  assert.match(client, /assetDiscoveryIncomplete/);
  assert.match(client, /不上传、不发布、不下载安装/);
  assert.doesNotMatch(client, /\['all', 'expert', 'skill', 'mcp'\]/);
  assert.doesNotMatch(client, /asset\.release\.publish|asset\.release\.download/);
  assert.match(host, /case 'asset\.local\.list'/);
  assert.match(host, /peer\.principal\.kind !== 'owner'/);
});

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

test('Desktop panel uses silver-white brand tokens and the standard reactive theme prop', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  for (const token of [
    '--dsc-brand:#4B5563', '--dsc-brand-soft:#E8EDF2', '--dsc-on-brand:#FFFFFF',
    '--dsc-brand:#F4F6F8', '--dsc-brand-soft:#353B43', '--dsc-on-brand:#171A1F',
  ]) {
    assert.ok(source.includes(token), `missing Connector brand token: ${token}`);
  }
  assert.doesNotMatch(source, /--dsw-alias-brand-primary/);
  assert.equal(source.split('useTheme(snapshot => snapshot.active.colorScheme)').length - 1, 2);
  assert.match(source, /inject: \['slots', 'locale', 'connection', 'inputTriggers', 'sessions', 'conversation', 'theme'\]/);
  assert.doesNotMatch(source, /hostIsDark|getComputedStyle\(document\.body\)|prefers-color-scheme: dark/);
  assert.doesNotMatch(source, /require\('@deepseek-ai\/dsh-client-ui-primitives/);
});

test('Desktop panel can still change its own grants after pairing', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  // Only the post-pairing grant editor calls this RPC; pairing itself uses
  // pair.authorize. Losing the call would silently make grants read-only again.
  assert.match(source, /pair\.updateGrants/);
});

test('Desktop action failures refresh status so a stale challenge cannot be resubmitted', async () => {
  const source = await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8');
  const run = source.split('const run = async')[1]?.split('const confirmServerChange')[0];
  assert.ok(run, 'desktop action runner must exist');
  const failure = run.split('} catch (reason) {')[1]?.split('// The action is committed')[0];
  assert.ok(failure, 'desktop action failure path must exist');
  assert.match(failure, /setError\(describeError\(reason\)\)/);
  assert.match(failure, /await refresh\(\)/);
});

test('First pairing uses plain-language control levels without weakening explicit desktop grants', async () => {
  const source = await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8');
  assert.match(source, /const \[selected, setSelected\] = useState<string\[\]>\(\[\]\)/);
  assert.match(source, /useState<Record<ConnectorScope, boolean>>\(\{ read: true, prompt: true, approve: false, cancel: true, speech: false \}\)/);

  const selectAccessLevel = source.split('const selectAccessLevel =')[1]?.split('// The post-pairing editor')[0];
  assert.ok(selectAccessLevel, 'first-pairing access-level handler must exist');
  assert.match(selectAccessLevel, /read: true/);
  assert.equal(selectAccessLevel.split("prompt: level === 'control'").length - 1, 1);
  assert.equal(selectAccessLevel.split("cancel: level === 'control'").length - 1, 1);
  assert.doesNotMatch(selectAccessLevel, /approve: true|speech: true/);

  const challenge = source.split('} else if (status.challenge) {')[1]?.split('      } else {')[0];
  assert.ok(challenge, 'first-pairing challenge panel must exist');
  for (const token of [
    "pairingControl: '查看并推进'", "pairingReadOnly: '仅查看'", "pairingApprove: '允许远程审批'",
    "pairingControl: 'View and control'", "pairingReadOnly: 'View only'", "pairingApprove: 'Allow remote approvals'",
  ]) {
    assert.ok(source.includes(token), `missing localized pairing copy: ${token}`);
  }
  assert.match(challenge, /role: 'radiogroup'/);
  assert.match(challenge, /onChange: \(\) => selectAccessLevel\('control'\)/);
  assert.match(challenge, /onChange: \(\) => selectAccessLevel\('read'\)/);
  assert.match(challenge, /onChange: \(\) => toggleScope\('approve'\)/);
  assert.match(challenge, /challenge\.ownerAccount/);
  assert.match(source, /setSelected\(\[\]\);\s+setScopes\(\{ read: true, prompt: true, approve: false, cancel: true, speech: false \}\)/);
  assert.doesNotMatch(challenge, /SCOPE_OPTIONS\.map/);
  assert.doesNotMatch(challenge, /setSelected\(workspaces|selectAllWorkspaces/);
  assert.match(source, /call\(ctx, 'pair\.authorize', \{ workspaces: grants, scopes: actions \}\)/);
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
  assert.match(source, /h\(SessionApprovalDock, \{ key: sessionId, ctx, t, sessionId, colorScheme \}\)/);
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
  assert.match(dock, /fixedApprovalReady/);
  assert.match(dock, /question\.intent\?\.kind !== 'approval'/);
  assert.match(dock, /decision === 'allow-once' \? 'decisionAllowed' : 'decisionRejected'/);
  assert.match(dock, /item\.kind === 'question' \? 'questionAnswered'/);
  assert.match(dock, /Date\.parse\(item\.expiresAt\) <= Date\.now\(\)/);
  assert.match(dock, /'aria-busy': busy\?\.sessionId === sessionId/);
  assert.match(dock, /seconds === 0 \? t\('pendingExpired'\)/);
  assert.match(dock, /busy\?\.id === item\.interactionId \? t\('deciding'\)/);
  assert.match(dock, /decisionUnconfirmed/);
});

test('legacy Expert session warnings, recovery and status reconciliation are absent', async () => {
  const source = await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /dsh-connect-expert-recovery|dsh-connect-expert-warning/);
  assert.doesNotMatch(source, /expert\.session\.(get|reconcile)|requireFreshSession|newExpertOldSession/);
  assert.doesNotMatch(source, /expertStatusChecking|expertFrozenBackup|legacyExpertRetired|legacyExpertAttachments/);
  assert.doesNotMatch(source, /function ExpertManager\(|function privateClaim\(/);
  assert.doesNotMatch(source, /'expert\.personal\.save'|'expert\.submission\.submit'/);
});

test('Connector no longer polls retired expert catalog on reconnect', async () => {
  const source = await readFile(new URL('../../dist/lib/runtime.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /#startCatalogSync|syncInstalledExpertCatalog|callExpertServer/);
});

test('Background status polling does not erase authorization errors', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  const refresh = source.split('const refresh = useCallback')[1]?.split('useEffect')[0];
  assert.ok(refresh, 'refresh callback must remain in the client bundle');
  assert.doesNotMatch(refresh, /setError\(''\)/);
  assert.match(source, /DSH Connect authorization submitted/);
});
