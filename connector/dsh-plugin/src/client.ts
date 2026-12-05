import type * as ReactTypes from 'react';
import type {
  ConnectorScope,
  ConnectorStatus,
  PublicChallenge,
  WorkspaceGrant,
  WorkspaceInfo,
} from './types.js';

type ReactApi = typeof ReactTypes;
type Translate = (key: string) => string;
type Disposable = () => void;

interface PendingDesktopInteraction {
  readonly interactionId: string;
  readonly kind: 'approval' | 'question';
  readonly sessionId: string;
  readonly title: string;
  readonly toolName?: string;
  readonly reason?: string;
  readonly questions?: readonly {
    readonly id: string; readonly question: string; readonly detail?: string; readonly header?: string;
    readonly multiSelect?: boolean; readonly options?: readonly { readonly label: string; readonly description?: string }[];
  }[];
  readonly expiresAt: string;
}

interface RpcSuccess<T = unknown> {
  readonly ok: true;
  readonly value: T;
}

interface RpcFailure {
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string };
}

interface ClientContext {
  readonly connection: {
    readonly rpc: {
      call(channel: string, endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcSuccess | RpcFailure>;
    };
  };
  readonly locale: {
    register(namespace: string, locale: string, dictionary: Record<string, string>): Disposable;
    bind(namespace: string): Translate;
    subscribe(listener: () => void): Disposable;
  };
  readonly slots: {
    inject(key: string, callback: () => Disposable): void;
    register<Props extends object>(options: Readonly<Record<string, unknown>>, component: ReactTypes.ComponentType<Props>): Disposable;
  };
  effect(register: () => void | Disposable): void;
}

interface ClientModule {
  readonly inject: readonly string[];
  apply(ctx: ClientContext): void;
}

interface ModuleDefinition {
  readonly id: string;
  factory(require: (id: 'react') => ReactApi): ClientModule;
}

declare global {
  interface Window {
    __ModuleLoader__: {
      load(definition: ModuleDefinition): void;
    };
  }
}

window.__ModuleLoader__.load({
  id: '@lxyapp/dsh-connect',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const NS = 'dsh-connect';
    const PANEL = 'dsh-connect';
    // Single source for action order and labels; the pairing screen and the
    // post-pairing grant editor must offer exactly the same vocabulary.
    const SCOPE_OPTIONS: ReadonlyArray<readonly [ConnectorScope, string]> = [
      ['read', 'read'], ['prompt', 'prompt'], ['approve', 'approve'], ['cancel', 'cancelRun'],
    ];
    const scopeLabel = (t: Translate, scope: ConnectorScope): string => t(scope === 'cancel' ? 'cancelRun' : scope);

    const DICTS: Record<'zh' | 'en', Record<string, string>> = {
      zh: {
        appName: 'DSH Connect', title: '桌面 Connector', subtitle: '将此 DSH 桌面安全接入远程控制',
        server: 'Server 地址', code: '一次性桌面配对码', deviceName: '桌面名称',
        connect: '连接 Server', connecting: '正在连接…', authorize: '确认授权并上线', authorizing: '正在授权…',
        settings: 'Server 配置', settingsCopy: '配置仅保存在此桌面。输入时不会中断当前连接。',
        save: '保存配置', savePair: '保存并配对', saving: '正在保存…', saved: '配置已保存',
        loadFailed: '无法读取 Connector 状态，请检查插件 RPC 后重试。',
        changeServerConfirm: '更换 Server 将断开当前连接、清除本机设备凭据，并要求重新配对授权。是否继续？',
        cancel: '取消', back: '返回', retry: '重新连接', disconnect: '断开连接', rePair: '重新配对',
        challengeTitle: '核对设备并选择授权范围', challengeCopy: '当前尚未配对完成。请核对指纹并选择工作区；点击“确认授权并上线”后才会完成配对，此前 Server 不能读取任何会话。',
        workspace: '工作区授权', scopes: '允许的动作', read: '查看会话', prompt: '发送指令', approve: '远程审批', cancelRun: '取消 Turn',
        listDiagnosticTitle: '最近会话列表诊断', listDiagnosticEmpty: '尚无列表请求。',
        listReceived: '已收到', listHostStarted: '正在读取 Host 列表', listHostPending: 'Host 超时仍未结束',
        listHostFinished: 'Host 已结束', listResponseConstructed: '已构造响应', listElapsed: 'Host 耗时 {ms} 毫秒', listTimedOut: '曾触发超时',
        listSendQueued: '已交给传输层', listSendFailed: '发送失败', listSendTooLarge: '响应超过帧上限', listBytes: '响应 {bytes} 字节',
        connected: '已连接', offline: '已离线', fingerprint: '设备指纹', deviceId: '设备 ID', version: 'Connector 版本',
        grantedWorkspaces: '已授权工作区', grantedScopes: '已授权动作', outbound: '仅主动出站 WSS · 不开放桌面公网入站端口',
        warning: '远程发送指令可间接修改文件或执行工具。请只授权必要工作区，并保留 DSH 原有审批。',
        pairHelp: '在 Server 管理端生成一次性配对码。配对码短时有效且只能使用一次。',
        noWorkspace: '请至少选择一个工作区', noScope: '请至少选择一个动作', paired: '桌面已授权并上线',
        cancelled: '已取消本次配对', disconnected: 'Connector 已断开', loading: '正在读取 Connector 状态…',
        grantTitle: '桌面授权范围', grantCopy: '可随时增减此桌面开放的工作区与动作，保存后立即生效，无需重新配对。手机有效权限由 Server 用户访问策略与这里的开放范围共同决定。',
        saveGrants: '保存授权', resetGrants: '撤销更改', grantsSaved: '桌面授权已更新', grantsOffline: '桌面当前离线，无法提交授权变更；恢复连接后重试。',
        grantWarning: '移除工作区或动作会立即收紧此桌面的远程能力，手机权限始终取用户访问策略与当前开放范围的交集。不会删除 DSH 本地会话。',
        grantDirty: '有未保存的授权变更',
        grantSaved: '已保存', selectAllWorkspaces: '全选', clearAllWorkspaces: '取消全选',
        selectAllWorkspacesHint: '始终选择全部工作区；搜索和筛选不会缩小全选范围。',
        searchWorkspaces: '搜索工作区名称或路径', selectedOnly: '仅看已选', selected: '已选',
        noWorkspaceMatches: '没有匹配的工作区', clearWorkspaceFilter: '查看全部工作区',
        workspaceListSummary: '显示 {visible} / {total} 个', workspaceListScroll: '列表内滚动',
        selectedWorkspaceSummary: '已选 {count} 个', filterKeepsSelection: '筛选不影响其他已选项',
        grantsInvalid: '至少保留 1 个工作区和 1 个动作后才能保存。',
        grantSaveDirty: '变更尚未生效，保存后无需重新配对。', grantSaveClean: '当前授权已保存；调整后先进入未保存状态。',
        pendingTitle: '跨端待处理', pendingCopy: '两端展示同一项请求。可在此直接决定，也可转到 DSH 原生审批界面；先提交的一端生效，另一端随即不可再答。',
        pendingApproval: '工具审批', pendingQuestion: '用户提问', pendingRemaining: '剩余约 {seconds} 秒', takeover: '转到 DSH 会话处理', takingOver: '正在转交…',
        allowOnce: '允许一次', rejectOnce: '拒绝', sendAnswers: '提交回答', deciding: '正在提交…', questionCustom: '自定义回答（可选）',
        takeoverStarted: '已撤回手机处理权，请在 DSH 桌面会话中继续处理。',
        decisionRecorded: '处理结果已提交；其他设备的待处理项将同步关闭。',
        decisionAllowed: '已允许一次，桌面将继续执行', decisionRejected: '已拒绝，本次操作不会执行', questionAnswered: '回答已提交，桌面将继续处理',
        handledElsewhere: '此卡已不在待处理列表，可能已在其他设备处理或被撤回；请核对状态', pendingExpired: '此卡已过期，请在桌面查看后续状态',
        pendingLoadFailed: '暂时无法同步审批状态；为安全起见，已停用本页操作。',
        decisionUnconfirmed: '提交结果待确认，请核对状态，不要重复批准。',
        pendingArrived: '本会话有 {count} 条待处理请求，请查看输入框上方的审批卡。',
      },
      en: {
        appName: 'DSH Connect', title: 'Desktop Connector', subtitle: 'Securely connect this DSH desktop for remote control',
        server: 'Server URL', code: 'One-time desktop pairing code', deviceName: 'Desktop name',
        connect: 'Connect to Server', connecting: 'Connecting…', authorize: 'Authorize and go online', authorizing: 'Authorizing…',
        settings: 'Server settings', settingsCopy: 'Settings are stored only on this desktop. Editing does not interrupt the current connection.',
        save: 'Save settings', savePair: 'Save and pair', saving: 'Saving…', saved: 'Settings saved',
        loadFailed: 'Connector status could not be loaded. Check the plugin RPC and retry.',
        changeServerConfirm: 'Changing the Server will disconnect this desktop, remove its local device credential, and require pairing and authorization again. Continue?',
        cancel: 'Cancel', back: 'Back', retry: 'Reconnect', disconnect: 'Disconnect', rePair: 'Pair again',
        challengeTitle: 'Verify this device and choose grants', challengeCopy: 'Pairing is not complete yet. Verify the fingerprint and choose workspaces; it completes only after you select Authorize and go online. The Server cannot read sessions before then.',
        workspace: 'Workspace grants', scopes: 'Allowed actions', read: 'Read sessions', prompt: 'Send prompts', approve: 'Remote approvals', cancelRun: 'Cancel turns',
        listDiagnosticTitle: 'Recent session-list diagnostics', listDiagnosticEmpty: 'No list request yet.',
        listReceived: 'Received', listHostStarted: 'Reading Host list', listHostPending: 'Host still pending after timeout',
        listHostFinished: 'Host finished', listResponseConstructed: 'Response constructed', listElapsed: 'Host time {ms} ms', listTimedOut: 'Timed out earlier',
        listSendQueued: 'Queued for transport', listSendFailed: 'Send failed', listSendTooLarge: 'Response exceeds frame limit', listBytes: 'Response {bytes} bytes',
        connected: 'Connected', offline: 'Offline', fingerprint: 'Device fingerprint', deviceId: 'Device ID', version: 'Connector version',
        grantedWorkspaces: 'Authorized workspaces', grantedScopes: 'Authorized actions', outbound: 'Outbound WSS only · no public inbound desktop port',
        warning: 'Remote prompts can indirectly modify files or run tools. Grant only required workspaces and keep DSH approvals enabled.',
        pairHelp: 'Generate a one-time code in the Server admin console. It expires shortly and can be used only once.',
        noWorkspace: 'Select at least one workspace', noScope: 'Select at least one action', paired: 'Desktop authorized and online',
        cancelled: 'Pairing cancelled', disconnected: 'Connector disconnected', loading: 'Loading Connector status…',
        grantTitle: 'Desktop grants', grantCopy: 'Add or remove the workspaces and actions exposed by this desktop at any time. Changes apply immediately without re-pairing. Effective phone access combines Server user policies with these grants.',
        saveGrants: 'Save grants', resetGrants: 'Discard changes', grantsSaved: 'Desktop grants updated', grantsOffline: 'The desktop is offline; grant changes cannot be saved until it reconnects.',
        grantWarning: 'Removing a workspace or action immediately narrows what this desktop offers. Phone access is always the intersection of user policies and these current grants. DSH local sessions are not deleted.',
        grantDirty: 'Unsaved grant changes',
        grantSaved: 'Saved', selectAllWorkspaces: 'Select all', clearAllWorkspaces: 'Clear all',
        selectAllWorkspacesHint: 'Always selects every workspace; search and filters never narrow the select-all scope.',
        searchWorkspaces: 'Search workspace names or paths', selectedOnly: 'Selected only', selected: 'Selected',
        noWorkspaceMatches: 'No matching workspaces', clearWorkspaceFilter: 'Show all workspaces',
        workspaceListSummary: 'Showing {visible} / {total}', workspaceListScroll: 'Scroll within the list',
        selectedWorkspaceSummary: '{count} selected', filterKeepsSelection: 'Filters do not change other selections',
        grantsInvalid: 'Keep at least one workspace and one action selected before saving.',
        grantSaveDirty: 'Changes are not active yet. Save to apply them without re-pairing.', grantSaveClean: 'Grants are saved. Edits enter an unsaved draft first.',
        pendingTitle: 'Cross-device requests', pendingCopy: 'Both devices show this request. Decide here or hand it to the native DSH prompt. The first decision wins; the other device becomes read-only.',
        pendingApproval: 'Tool approval', pendingQuestion: 'User question', pendingRemaining: 'About {seconds}s remaining', takeover: 'Open native DSH prompt', takingOver: 'Transferring…',
        allowOnce: 'Allow once', rejectOnce: 'Reject', sendAnswers: 'Submit answers', deciding: 'Submitting…', questionCustom: 'Custom answer (optional)',
        takeoverStarted: 'Phone access withdrawn. Continue in the DSH desktop session.',
        decisionRecorded: 'Decision submitted. Other devices will close this pending request.',
        decisionAllowed: 'Allowed once; the desktop will continue', decisionRejected: 'Rejected; this operation will not run', questionAnswered: 'Answers submitted; the desktop will continue',
        handledElsewhere: 'No longer pending; another device may have handled it or it may have been withdrawn. Verify its state.', pendingExpired: 'This card expired; check the desktop for its subsequent state',
        pendingLoadFailed: 'Could not refresh approvals. Actions here are disabled until the status recovers.',
        decisionUnconfirmed: 'Result unconfirmed. Verify its state; do not approve again.',
        pendingArrived: '{count} pending requests in this session. Review the card above the composer.',
      },
    };

    const CSS = `
      .dsc-root{--dsc-brand:#4B5563;--dsc-brand-soft:#E8EDF2;--dsc-on-brand:#FFFFFF;height:100%;min-height:0;overflow:auto;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
      .dsc-root[data-theme="dark"]{--dsc-brand:#F4F6F8;--dsc-brand-soft:#353B43;--dsc-on-brand:#171A1F}
      .dsc-root *{box-sizing:border-box}.dsc-root button,.dsc-root input{font:inherit}.dsc-wrap{width:min(780px,100%);margin:0 auto;padding:36px 28px 48px}
      .dsc-brand{display:flex;align-items:center;gap:12px;margin-bottom:28px}.dsc-logo{width:40px;height:40px;border-radius:12px;display:grid;place-items:center;color:var(--dsc-brand);background:var(--dsc-brand-soft)}
      .dsc-title{font-size:20px;font-weight:720;letter-spacing:-.3px}.dsc-sub{color:var(--dsw-alias-label-secondary);font-size:12px;margin-top:2px}
      .dsc-card{border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);padding:22px;box-shadow:0 10px 30px color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent)}
      .dsc-card+.dsc-card{margin-top:14px}.dsc-heading{font-size:16px;font-weight:680;margin:0 0 6px}.dsc-copy{color:var(--dsw-alias-label-secondary);font-size:12px;margin:0 0 18px}
      .dsc-field{margin-bottom:16px}.dsc-field label{display:block;font-size:11px;font-weight:650;margin-bottom:6px}.dsc-input{width:100%;height:40px;padding:0 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);outline:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
      .dsc-input:focus{border-color:var(--dsc-brand)}.dsc-button{min-height:38px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);padding:8px 15px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;font-weight:620}
      .dsc-button:hover{border-color:var(--dsc-brand)}.dsc-button:disabled{opacity:.45;cursor:not-allowed}.dsc-primary{background:var(--dsc-brand);border-color:var(--dsc-brand);color:var(--dsc-on-brand)}
      .dsc-actions{display:flex;justify-content:flex-end;gap:9px;margin-top:20px}.dsc-badge{display:inline-flex;align-items:center;gap:6px;border-radius:8px;padding:4px 9px;font-size:11px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
      .dsc-badge:before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}.dsc-online{color:var(--dsw-alias-state-success-primary)}.dsc-offline{color:var(--dsw-alias-state-warn-primary)}
      .dsc-row{display:flex;justify-content:space-between;gap:20px;padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}.dsc-row:last-child{border-bottom:0}.dsc-row>span:first-child{color:var(--dsw-alias-label-secondary)}
      .dsc-value{font-family:"SFMono-Regular",Consolas,monospace;font-size:11px;text-align:right;overflow-wrap:anywhere}.dsc-section{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--dsw-alias-label-secondary);margin:20px 0 9px}
      .dsc-check{display:flex;gap:10px;align-items:flex-start;padding:11px 0;border-bottom:1px solid var(--dsw-alias-border-l1);cursor:pointer}.dsc-check:last-child{border-bottom:0}.dsc-check input{margin-top:3px;accent-color:var(--dsc-brand)}
      .dsc-check-title{font-weight:620}.dsc-check-copy{font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.dsc-scopes{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.dsc-scopes .dsc-check{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px}
      .dsc-grant-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:18px 0 9px}.dsc-grant-section-head .dsc-section{display:flex;align-items:center;gap:8px;margin:0}
      .dsc-grant-count{display:inline-flex;align-items:center;min-height:21px;padding:2px 7px;border-radius:7px;background:var(--dsc-brand-soft);color:var(--dsc-brand);font-size:10px;font-weight:700;letter-spacing:0;text-transform:none}
      .dsc-select-all{display:inline-flex;align-items:center;gap:7px;min-height:30px;padding:4px 8px;border-radius:8px;color:var(--dsc-brand);font-size:11px;font-weight:650;cursor:pointer}.dsc-select-all:hover{background:var(--dsc-brand-soft)}.dsc-select-all input{margin:0;accent-color:var(--dsc-brand)}
      .dsc-grant-tools{display:flex;align-items:center;gap:9px;margin-bottom:9px}.dsc-grant-search{flex:1;min-width:0;height:38px;font-size:12px}
      .dsc-selected-only{flex:0 0 auto;min-height:38px;padding:8px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:11px;font-weight:620;white-space:nowrap}.dsc-selected-only:hover{border-color:var(--dsc-brand);color:var(--dsc-brand)}.dsc-selected-only.dsc-on{border-color:var(--dsc-brand);background:var(--dsc-brand-soft);color:var(--dsc-brand)}
      .dsc-grant-workspace-list{max-height:326px;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base)}
      .dsc-grant-workspace{min-height:64px;padding:11px 12px;background:transparent}.dsc-grant-workspace:hover{background:var(--dsw-alias-bg-layer-2)}.dsc-grant-workspace.dsc-on{background:var(--dsc-brand-soft)}.dsc-grant-workspace>div{flex:1;min-width:0}.dsc-grant-workspace .dsc-check-copy{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dsc-grant-selected{flex:0 0 auto;margin-left:auto;color:var(--dsc-brand);font-size:10px;font-weight:650}
      .dsc-grant-list-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 2px 0;color:var(--dsw-alias-label-secondary);font-size:10px;line-height:1.5}.dsc-grant-list-foot>span:last-child{text-align:right}
      .dsc-grant-empty{padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:11px}.dsc-grant-empty .dsc-button{margin-top:10px;min-height:32px;padding:5px 11px;font-size:11px}
      .dsc-grant-validation{margin:12px 0 0}
      .dsc-grant-scopes{grid-template-columns:repeat(4,minmax(0,1fr))}.dsc-grant-scopes .dsc-check.dsc-on{border-color:var(--dsc-brand);background:var(--dsc-brand-soft);color:var(--dsc-brand)}
      .dsc-grant-save-bar{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:16px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}.dsc-grant-save-copy{color:var(--dsw-alias-label-secondary);font-size:10px;line-height:1.55}.dsc-grant-save-actions{flex:0 0 auto;display:flex;gap:8px}.dsc-grant-save-actions .dsc-button{min-height:36px;padding:7px 12px;font-size:11px}
      @media(max-width:700px){.dsc-grant-scopes{grid-template-columns:repeat(2,minmax(0,1fr))}.dsc-grant-save-bar{align-items:flex-start;flex-direction:column}.dsc-grant-save-actions{align-self:flex-end}}
      @media(max-width:480px){.dsc-grant-tools{align-items:stretch;flex-direction:column}.dsc-selected-only{align-self:flex-end}.dsc-grant-selected{display:none}.dsc-grant-list-foot{align-items:flex-start;flex-direction:column;gap:3px}.dsc-grant-list-foot>span:last-child{text-align:left}}
      .dsc-warning{padding:12px 14px;border-radius:11px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);color:var(--dsw-alias-state-warn-primary);font-size:11px;margin-top:16px}
      .dsc-error{padding:11px 13px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary);margin-bottom:14px;white-space:pre-wrap}
      .dsc-notice{padding:11px 13px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);color:var(--dsw-alias-state-success-primary);margin-bottom:14px}
      .dsc-pending-item{display:flex;flex-direction:column;align-items:stretch;gap:10px;padding:12px 0;border-top:1px solid var(--dsw-alias-border-l1)}.dsc-pending-detail{min-width:0}.dsc-pending-title{font-weight:650;overflow-wrap:anywhere}.dsc-pending-meta{font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.dsc-pending-actions{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}.dsc-pending-reason{white-space:pre-wrap;overflow-wrap:anywhere}.dsc-pending-question{margin:10px 0;padding:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px}.dsc-pending-question label{display:block;margin:6px 0}.dsc-pending-question input[type=text]{width:100%;margin-top:6px}
      @media(max-width:600px){.dsc-pending-actions{justify-content:flex-start}}
      /* Mirror ChatView's scroll padding and centered column, including narrow and embedded layouts. */
      .dsc-session-dock-axis{box-sizing:border-box;width:100%;padding-inline:calc(var(--dsh-composer-side-clearance,16px) + 16px)}
      .dsc-session-dock{--dsc-brand:#4B5563;--dsc-brand-soft:#E8EDF2;--dsc-on-brand:#FFFFFF;box-sizing:border-box;display:grid;gap:12px;width:100%;max-width:var(--dsh-chat-content-width,920px);max-height:min(45vh,420px);overflow-y:auto;overscroll-behavior:contain;margin:0 auto 12px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:13px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
      .dsc-session-dock[data-theme="dark"]{--dsc-brand:#F4F6F8;--dsc-brand-soft:#353B43;--dsc-on-brand:#171A1F}
      .dsc-session-dock *{box-sizing:border-box}.dsc-session-dock button,.dsc-session-dock input{font:inherit}.dsc-session-dock .dsc-pending-item:first-of-type{border-top:0}.dsc-session-dock .dsc-pending-reason{margin:0}.dsc-session-dock .dsc-input{height:auto;min-height:38px}.dsc-session-dock .dsc-pending-question{min-width:0;overflow-wrap:anywhere}.dsc-session-dock .dsc-pending-question legend{font-weight:650;max-width:100%}.dsc-session-dock .dsc-pending-actions{flex-wrap:wrap}
      .dsc-session-dock-heading{font-size:14px;font-weight:680}.dsc-session-dock-alert{color:var(--dsw-alias-state-warn-primary);font-size:12px}.dsc-session-dock-result{color:var(--dsw-alias-label-secondary);font-size:12px}.dsc-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
      .dsc-foot{text-align:center;color:var(--dsw-alias-label-secondary);font-size:11px;margin-top:18px}.dsc-empty{color:var(--dsw-alias-label-secondary);padding:14px 0}
      @media(max-width:600px){.dsc-wrap{padding:22px 14px}.dsc-card{padding:17px}.dsc-scopes{grid-template-columns:1fr}.dsc-row{flex-direction:column;gap:3px}.dsc-value{text-align:left}}
    `;

    interface IconProps {
      readonly size?: number;
    }

    function Icon({ size = 22 }: IconProps): ReactTypes.ReactElement {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 3, y: 4, width: 18, height: 13, rx: 2 }), h('path', { d: 'M8 21h8M12 17v4M7 9l2 2-2 2M11 13h5' }));
    }

    type ButtonProps = ReactTypes.ButtonHTMLAttributes<HTMLButtonElement> & { readonly primary?: boolean };

    function Button({ children, primary = false, ...props }: ButtonProps): ReactTypes.ReactElement {
      return h('button', { type: 'button', className: `dsc-button ${primary ? 'dsc-primary' : ''}`, ...props }, children);
    }

    type FieldProps = ReactTypes.InputHTMLAttributes<HTMLInputElement> & { readonly label: string };

    function Field({ label, ...props }: FieldProps): ReactTypes.ReactElement {
      return h('div', { className: 'dsc-field' }, h('label', null, label), h('input', { className: 'dsc-input', ...props }));
    }

    async function call<T = unknown>(ctx: ClientContext, endpoint: string, payload?: unknown): Promise<T> {
      const result = await ctx.connection.rpc.call('/dsh-connect', endpoint, payload, AbortSignal.timeout(20_000));
      if (!result.ok) {
        throw Object.assign(new Error(result.error.message), { code: result.error.code });
      }
      return result.value as T;
    }

    /** A per-session projection of the same Connector pending map as the phone and main panel. */
    function SessionApprovalDock({ ctx, t, sessionId }: ConnectorProps & { readonly sessionId: string }): ReactTypes.ReactElement | null {
      const activeSession = useRef(sessionId);
      activeSession.current = sessionId;
      const inflightDecision = useRef<string | null>(null);
      const accessDenied = useRef(false);
      const mounted = useRef(true);
      const snapshotRef = useRef<{ sessionId: string; items: readonly PendingDesktopInteraction[] }>({ sessionId: '', items: [] });
      const announcedIds = useRef(new Set<string>());
      const [announcement, setAnnouncement] = useState('');
      const lockedIds = useRef(new Set<string>());
      const uncertainIds = useRef(new Set<string>());
      const [snapshot, setSnapshot] = useState(snapshotRef.current);
      const [draft, setDraft] = useState<Record<string, { selected: string[]; custom: string }>>({});
      const [busy, setBusy] = useState<{ sessionId: string; id: string } | null>(null);
      const [uncertain, setUncertain] = useState<{ sessionId: string; ids: readonly string[] }>({ sessionId: '', ids: [] });
      const [feedback, setFeedback] = useState<{ sessionId: string; items: readonly { id: string; text: string; until: number }[] }>({ sessionId: '', items: [] });
      const [fetchError, setFetchError] = useState<{ sessionId: string; text: string } | null>(null);
      const [clock, setClock] = useState(Date.now());
      const currentItems = snapshot.sessionId === sessionId ? snapshot.items : [];
      const currentFeedback = feedback.sessionId === sessionId ? feedback.items.filter((item) => item.until > clock) : [];
      const currentUncertain = uncertain.sessionId === sessionId ? uncertain.ids : [];

      const showResult = (id: string, text: string, until = Date.now() + 6_000): void => {
        if (!mounted.current || activeSession.current !== sessionId) return;
        setFeedback((current) => ({ sessionId, items: [
          ...(current.sessionId === sessionId ? current.items.filter((item) => item.id !== id && item.until > Date.now()) : []),
          { id, text, until },
        ] }));
      };
      const removePending = (id: string): void => {
        lockedIds.current.add(id);
        const updated = { sessionId, items: snapshotRef.current.sessionId === sessionId
          ? snapshotRef.current.items.filter((item) => item.interactionId !== id) : [] };
        snapshotRef.current = updated;
        if (activeSession.current === sessionId) setSnapshot(updated);
      };
      useEffect(() => {
        mounted.current = true;
        accessDenied.current = false;
        let active = true;
        let generation = 0;
        let polling = false;
        lockedIds.current.clear();
        uncertainIds.current.clear();
        announcedIds.current.clear();
        const load = async (): Promise<void> => {
          if (polling || accessDenied.current) return;
          polling = true;
          const request = ++generation;
          try {
            const all = await call<PendingDesktopInteraction[]>(ctx, 'interaction.pending');
            if (!active || request !== generation || activeSession.current !== sessionId) return;
            const items = all.filter((item) => item.sessionId === sessionId && !lockedIds.current.has(item.interactionId));
            const arrived = items.filter((item) => !announcedIds.current.has(item.interactionId));
            for (const item of arrived) announcedIds.current.add(item.interactionId);
            if (arrived.length > 0) setAnnouncement(t('pendingArrived').replace('{count}', String(arrived.length)));
            else setAnnouncement('');
            const previous = snapshotRef.current;
            if (previous.sessionId === sessionId) {
              for (const item of previous.items) {
                if (!items.some((candidate) => candidate.interactionId === item.interactionId)
                  && !lockedIds.current.has(item.interactionId)
                  && !uncertainIds.current.has(item.interactionId)) {
                  showResult(item.interactionId, Date.parse(item.expiresAt) <= Date.now()
                    ? t('pendingExpired') : t('handledElsewhere'));
                }
              }
            }
            const updated = { sessionId, items };
            snapshotRef.current = updated;
            setSnapshot(updated);
            setFetchError(null);
          } catch (reason) {
            if (active && request === generation && activeSession.current === sessionId) {
              const code = typeof reason === 'object' && reason !== null && 'code' in reason ? String(reason.code) : '';
              if (code === 'remote-access/denied' || code === 'forbidden') {
                accessDenied.current = true;
                snapshotRef.current = { sessionId, items: [] };
                setSnapshot(snapshotRef.current);
                setFeedback({ sessionId, items: [] });
                setAnnouncement('');
                setFetchError(null);
              } else {
                setFetchError({ sessionId, text: `${t('pendingLoadFailed')} ${describeError(reason)}` });
              }
            }
          } finally {
            polling = false;
          }
        };
        void load();
        const poll = setInterval(() => void load(), 2_000);
        const tick = setInterval(() => setClock(Date.now()), 1_000);
        return () => { mounted.current = false; active = false; generation += 1; clearInterval(poll); clearInterval(tick); };
      }, [ctx, sessionId, t]);

      const updateQuestion = (key: string, selected: string[], custom?: string): void => {
        setDraft((current) => ({ ...current, [key]: { selected, custom: custom ?? current[key]?.custom ?? '' } }));
      };
      const submit = async (item: PendingDesktopInteraction, decision?: 'allow-once' | 'reject', takeover = false): Promise<void> => {
        if (!mounted.current || activeSession.current !== sessionId || inflightDecision.current !== null
          || lockedIds.current.has(item.interactionId) || fetchError?.sessionId === sessionId
          || Date.parse(item.expiresAt) <= Date.now()
          || uncertainIds.current.has(item.interactionId)) return;
        inflightDecision.current = item.interactionId;
        const answers = item.questions?.map((question) => {
          const answer = draft[`${item.interactionId}:${question.id}`];
          return { id: question.id, selected: answer?.selected ?? [], ...(answer?.custom.trim() ? { custom: answer.custom.trim() } : {}) };
        });
        setBusy({ sessionId, id: item.interactionId });
        try {
          if (takeover) await call(ctx, 'interaction.takeover', { interactionId: item.interactionId });
          else await call(ctx, 'interaction.decide', {
            interactionId: item.interactionId, kind: item.kind,
            ...(item.kind === 'approval' ? { decision } : { answers }),
          });
          removePending(item.interactionId);
          showResult(item.interactionId, t(takeover ? 'takeoverStarted'
            : item.kind === 'question' ? 'questionAnswered'
              : decision === 'allow-once' ? 'decisionAllowed' : 'decisionRejected'));
        } catch (reason) {
          if (!mounted.current || activeSession.current !== sessionId) return;
          const code = typeof reason === 'object' && reason !== null && 'code' in reason ? String(reason.code) : '';
          if (code === 'remote-access/denied' || code === 'forbidden') {
            accessDenied.current = true;
            snapshotRef.current = { sessionId, items: [] };
            setSnapshot(snapshotRef.current);
            setFeedback({ sessionId, items: [] });
            setAnnouncement('');
            setFetchError(null);
          } else if (code === 'interaction_not_found' || code === 'interaction_decided' || code === 'interaction_expired') {
            removePending(item.interactionId);
            showResult(item.interactionId, t(code === 'interaction_expired' ? 'pendingExpired' : 'handledElsewhere'));
          } else {
            uncertainIds.current.add(item.interactionId);
            setUncertain((current) => ({ sessionId, ids: [...new Set([...(current.sessionId === sessionId ? current.ids : []), item.interactionId])] }));
            const deadline = Date.parse(item.expiresAt);
            showResult(item.interactionId, t('decisionUnconfirmed'),
              Math.max(Date.now(), Number.isFinite(deadline) ? deadline : Date.now()) + 6_000);
          }
        } finally {
          inflightDecision.current = null;
          if (mounted.current && activeSession.current === sessionId) setBusy(null);
        }
      };

      const visible = currentItems.length > 0 || currentFeedback.length > 0 || fetchError?.sessionId === sessionId;
      return h(React.Fragment, null,
        h('div', { className: 'dsc-sr-only', role: 'status', 'aria-live': 'polite' }, announcement),
        visible && h('div', { className: 'dsc-session-dock-axis' }, h('section', { className: 'dsc-session-dock', 'data-theme': hostIsDark() ? 'dark' : 'light',
        'aria-label': t('pendingTitle'), 'data-session-id': sessionId },
      h('div', { className: 'dsc-session-dock-heading' }, t('pendingTitle')),
      fetchError?.sessionId === sessionId && h('div', { className: 'dsc-session-dock-alert', role: 'status' }, fetchError.text),
      currentItems.map((item) => {
        const seconds = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - clock) / 1_000));
        const blocked = seconds === 0 || !!busy && busy.sessionId === sessionId || currentUncertain.includes(item.interactionId)
          || fetchError?.sessionId === sessionId;
        return h('div', { className: 'dsc-pending-item', key: item.interactionId,
          'aria-busy': busy?.sessionId === sessionId && busy.id === item.interactionId },
          h('div', { className: 'dsc-pending-detail' },
            h('div', { className: 'dsc-pending-title' }, item.title),
            h('div', { className: 'dsc-pending-meta' }, `${t(item.kind === 'approval' ? 'pendingApproval' : 'pendingQuestion')} · ${seconds === 0 ? t('pendingExpired') : t('pendingRemaining').replace('{seconds}', String(seconds))}`),
            item.reason && h('p', { className: 'dsc-pending-reason' }, item.reason)),
          item.kind === 'question' && item.questions?.map((question) => {
            const key = `${item.interactionId}:${question.id}`;
            const answer = draft[key] ?? { selected: [], custom: '' };
            return h('fieldset', { className: 'dsc-pending-question', key, disabled: blocked },
              h('legend', null, question.header ? `${question.header} · ${question.question}` : question.question),
              question.detail && h('p', { className: 'dsc-copy' }, question.detail),
              question.options?.map((option) => h('label', { key: option.label },
                h('input', { type: question.multiSelect ? 'checkbox' : 'radio', name: key,
                  checked: answer.selected.includes(option.label), disabled: blocked,
                  onChange: () => updateQuestion(key, question.multiSelect
                    ? answer.selected.includes(option.label)
                      ? answer.selected.filter((label) => label !== option.label)
                      : [...answer.selected, option.label]
                    : [option.label]),
                }), ` ${option.label}`, option.description && h('small', null, ` — ${option.description}`))),
              h('input', { type: 'text', className: 'dsc-input', value: answer.custom, disabled: blocked,
                maxLength: 4096, placeholder: t('questionCustom'), 'aria-label': `${question.question} — ${t('questionCustom')}`,
                onChange: (event) => updateQuestion(key, answer.selected, event.target.value) }));
          }),
          h('div', { className: 'dsc-pending-actions' },
            item.kind === 'approval'
              ? h(React.Fragment, null,
                h(Button, { disabled: blocked, onClick: () => void submit(item, 'reject') }, busy?.id === item.interactionId ? t('deciding') : t('rejectOnce')),
                h(Button, { primary: true, disabled: blocked, onClick: () => void submit(item, 'allow-once') }, busy?.id === item.interactionId ? t('deciding') : t('allowOnce')))
              : h(Button, { primary: true, disabled: blocked, onClick: () => void submit(item) }, busy?.id === item.interactionId ? t('deciding') : t('sendAnswers')),
            h(Button, { disabled: blocked, onClick: () => void submit(item, undefined, true) }, busy?.id === item.interactionId ? t('takingOver') : t('takeover'))));
      }),
      currentFeedback.map((item) => h('div', { key: item.id, className: 'dsc-session-dock-result', role: 'status' }, item.text)))));
    }

    interface ConnectorProps {
      readonly ctx: ClientContext;
      readonly t: Translate;
    }

    function Connector({ ctx, t }: ConnectorProps): ReactTypes.ReactElement {
      const [status, setStatus] = useState<ConnectorStatus | null>(null);
      const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
      const [pendingInteractions, setPendingInteractions] = useState<readonly PendingDesktopInteraction[]>([]);
      const [questionDraft, setQuestionDraft] = useState<Record<string, { selected: string[]; custom: string }>>({});
      const [serverUrl, setServerUrl] = useState('');
      const [pairingCode, setPairingCode] = useState('');
      const [deviceName, setDeviceName] = useState('DSH Desktop');
      const [selected, setSelected] = useState<string[]>([]);
      const [scopes, setScopes] = useState<Record<ConnectorScope, boolean>>({ read: true, prompt: false, approve: false, cancel: false });
      // null means "no pending edit": the card then mirrors the persisted grant.
      const [grantDraft, setGrantDraft] = useState<{ workspaces: string[]; scopes: ConnectorScope[] } | null>(null);
      const [grantWorkspaceQuery, setGrantWorkspaceQuery] = useState('');
      const [grantOnlySelected, setGrantOnlySelected] = useState(false);
      const grantWorkspaceListRef = useRef<HTMLDivElement | null>(null);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [showPairing, setShowPairing] = useState(false);
      const initialized = useRef(false);
      const refreshGeneration = useRef(0);

      const refresh = useCallback(async (): Promise<void> => {
        const generation = ++refreshGeneration.current;
        const [nextStatus, nextWorkspaces, nextPending] = await Promise.all([
          call<ConnectorStatus>(ctx, 'status.get'), call<WorkspaceInfo[]>(ctx, 'workspace.list'),
          call<PendingDesktopInteraction[]>(ctx, 'interaction.pending'),
        ]);
        if (generation !== refreshGeneration.current) return;
        setStatus(nextStatus);
        setWorkspaces(nextWorkspaces);
        setPendingInteractions(nextPending);
        if (!initialized.current) {
          setServerUrl(nextStatus.serverUrl ?? 'http://127.0.0.1:8787');
          setDeviceName(nextStatus.deviceName ?? 'DSH Desktop');
          initialized.current = true;
        }
      }, [ctx]);

      useEffect(() => {
        let active = true;
        const load = (): void => {
          void refresh().catch((reason: unknown) => { if (active) setError(describeError(reason)); });
        };
        load();
        const timer = setInterval(load, 2_000);
        return () => { active = false; refreshGeneration.current += 1; clearInterval(timer); };
      }, [refresh]);

      useEffect(() => {
        if (grantWorkspaceListRef.current) grantWorkspaceListRef.current.scrollTop = 0;
      }, [grantWorkspaceQuery, grantOnlySelected]);

      const run = async (name: string, action: () => unknown | Promise<unknown>, successMessage?: string): Promise<void> => {
        setBusy(name); setError(''); setNotice('');
        try {
          await action();
        } catch (reason) {
          console.warn(`DSH Connect ${name} failed`, reason);
          setError(describeError(reason));
          setBusy('');
          return;
        }
        // The action is committed; a later polling failure is not an action failure.
        try { await refresh(); } catch (reason) { console.warn('DSH Connect status refresh failed', reason); }
        if (successMessage) setNotice(successMessage);
        setBusy('');
      };

      const confirmServerChange = (): boolean => {
        if (!status?.deviceId || !status.serverUrl) return true;
        const current = status.serverUrl.trim().replace(/\/+$/, '');
        const next = serverUrl.trim().replace(/\/+$/, '');
        return current === next || window.confirm(t('changeServerConfirm'));
      };
      const saveSettings = (): void => {
        if (!confirmServerChange()) return;
        void run('settings', () => call(ctx, 'settings.update', {
          serverUrl, deviceName, confirmServerChange: true,
        }), t('saved'));
      };
      const startPairing = (): void => {
        if (!confirmServerChange()) return;
        void run('pair', async () => {
          setShowPairing(false);
          await call(ctx, 'pair.start', { serverUrl, pairingCode, deviceName });
          setPairingCode('');
        });
      };
      const authorize = (): void => {
        const grants: WorkspaceGrant[] = workspaces.filter((workspace) => selected.includes(workspace.id))
          .map((workspace) => ({ id: workspace.id, name: workspace.title, path: workspace.path }));
        const actions = SCOPE_OPTIONS.map(([scope]) => scope).filter((scope) => scopes[scope]);
        if (!grants.length) { setError(t('noWorkspace')); return; }
        if (!actions.length) { setError(t('noScope')); return; }
        console.info('DSH Connect authorization submitted', { workspaceCount: grants.length, scopes: actions });
        void run('authorize', () => call(ctx, 'pair.authorize', { workspaces: grants, scopes: actions }), t('paired'));
      };
      const toggleWorkspace = (id: string): void => setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
      const toggleScope = (scope: ConnectorScope): void => setScopes((current) => ({ ...current, [scope]: !current[scope] }));

      // The post-pairing editor edits a draft instead of the persisted status so
      // the 2s status poll never overwrites half-finished selections. A null
      // draft always mirrors whatever the Server currently has.
      const baseGrant = (): { workspaces: string[]; scopes: ConnectorScope[] } => ({
        workspaces: status ? status.workspaces.map((workspace) => workspace.id) : [],
        scopes: status ? [...status.scopes] : [],
      });
      const toggleGrantWorkspace = (id: string): void => {
        setGrantDraft((current) => {
          const base = current ?? baseGrant();
          return {
            ...base,
            workspaces: base.workspaces.includes(id)
              ? base.workspaces.filter((item) => item !== id)
              : [...base.workspaces, id],
          };
        });
      };
      const toggleAllGrantWorkspaces = (): void => {
        setGrantDraft((current) => {
          const base = current ?? baseGrant();
          const allSelected = workspaces.length > 0 && workspaces.every((workspace) => base.workspaces.includes(workspace.id));
          // Search and filters only change visibility. Bulk selection always
          // operates on the complete workspace list, never just visible rows.
          return { ...base, workspaces: allSelected ? [] : workspaces.map((workspace) => workspace.id) };
        });
      };
      const toggleGrantScope = (scope: ConnectorScope): void => {
        setGrantDraft((current) => {
          const base = current ?? baseGrant();
          return {
            ...base,
            scopes: base.scopes.includes(scope)
              ? base.scopes.filter((item) => item !== scope)
              : [...base.scopes, scope],
          };
        });
      };
      const saveGrants = (): void => {
        if (!status) return;
        const chosen = grantDraft ?? baseGrant();
        // The Server refuses an empty grant, so fail here with a precise reason.
        const grants: WorkspaceGrant[] = workspaces
          .filter((workspace) => chosen.workspaces.includes(workspace.id))
          .map((workspace) => ({ id: workspace.id, name: workspace.title, path: workspace.path }));
        if (!grants.length) { setError(t('noWorkspace')); return; }
        const actions = SCOPE_OPTIONS.map(([scope]) => scope).filter((scope) => chosen.scopes.includes(scope));
        if (!actions.length) { setError(t('noScope')); return; }
        void run('grants', async () => {
          await call(ctx, 'pair.updateGrants', { workspaces: grants, scopes: actions });
          setGrantDraft(null);
        }, t('grantsSaved'));
      };

      const decide = (item: PendingDesktopInteraction, decision?: 'allow-once' | 'reject'): void => {
        const answers = item.questions?.map((question) => {
          const draft = questionDraft[`${item.interactionId}:${question.id}`];
          return { id: question.id, selected: draft?.selected ?? [], ...(draft?.custom.trim() ? { custom: draft.custom.trim() } : {}) };
        });
        void run('decide', async () => {
          await call(ctx, 'interaction.decide', {
            interactionId: item.interactionId, kind: item.kind,
            ...(item.kind === 'approval' ? { decision } : { answers }),
          });
          setPendingInteractions((current) => current.filter((pending) => pending.interactionId !== item.interactionId));
        }, t('decisionRecorded'));
      };
      const updateQuestion = (key: string, selected: string[], custom?: string): void => {
        setQuestionDraft((draft) => ({ ...draft, [key]: { selected, custom: custom ?? draft[key]?.custom ?? '' } }));
      };
      const takeOver = (interactionId: string): void => {
        void run('takeover', async () => {
          await call(ctx, 'interaction.takeover', { interactionId });
          setPendingInteractions((current) => current.filter((item) => item.interactionId !== interactionId));
        }, t('takeoverStarted'));
      };

      const currentGrant = grantDraft ?? baseGrant();
      const selectedWorkspaceSet = new Set(currentGrant.workspaces);
      const selectedWorkspaceCount = workspaces.filter((workspace) => selectedWorkspaceSet.has(workspace.id)).length;
      const allGrantWorkspacesSelected = workspaces.length > 0 && selectedWorkspaceCount === workspaces.length;
      const normalizedGrantWorkspaceQuery = grantWorkspaceQuery.trim().toLowerCase();
      const visibleGrantWorkspaces = workspaces.filter((workspace) => {
        if (grantOnlySelected && !selectedWorkspaceSet.has(workspace.id)) return false;
        return !normalizedGrantWorkspaceQuery
          || `${workspace.title} ${workspace.path}`.toLowerCase().includes(normalizedGrantWorkspaceQuery);
      });
      const grantSelectionValid = selectedWorkspaceCount > 0 && currentGrant.scopes.length > 0;
      const workspaceListSummary = t('workspaceListSummary')
        .replace('{visible}', String(visibleGrantWorkspaces.length))
        .replace('{total}', String(workspaces.length));
      const selectedWorkspaceSummary = t('selectedWorkspaceSummary').replace('{count}', String(selectedWorkspaceCount));
      const grantDirty = Boolean(status && grantDraft
        && (!sameSet(grantDraft.workspaces, status.workspaces.map((workspace) => workspace.id))
          || !sameSet(grantDraft.scopes, status.scopes)));
      const settingsCard = h('section', { className: 'dsc-card' },
        h('h2', { className: 'dsc-heading' }, t('settings')),
        h('p', { className: 'dsc-copy' }, t('settingsCopy')),
        h(Field, { label: t('server'), value: serverUrl, onChange: (event) => setServerUrl(event.target.value), placeholder: 'https://connect.example.com', autoComplete: 'url' }),
        h(Field, { label: t('deviceName'), value: deviceName, onChange: (event) => setDeviceName(event.target.value), maxLength: 256 }),
        h('div', { className: 'dsc-actions' },
          h(Button, { disabled: Boolean(busy) || !serverUrl.trim() || !deviceName.trim(), onClick: saveSettings }, busy === 'settings' ? t('saving') : t('save'))));

      let content: ReactTypes.ReactNode;
      if (!status) {
        content = h('section', { className: 'dsc-card' }, error
          ? h(React.Fragment, null,
            h('p', { className: 'dsc-copy' }, t('loadFailed')),
            h('div', { className: 'dsc-actions' }, h(Button, {
              onClick: () => { setError(''); void refresh().catch((reason: unknown) => setError(describeError(reason))); },
            }, t('retry'))))
          : t('loading'));
      } else if (status.deviceId && !showPairing && !status.challenge) {
        content = h(React.Fragment, null,
          h('section', { className: 'dsc-card' },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 } },
              h('h2', { className: 'dsc-heading', style: { margin: 0 } }, status.deviceName ?? deviceName),
              h('span', { className: `dsc-badge ${status.connected ? 'dsc-online' : 'dsc-offline'}` }, status.connected ? t('connected') : t('offline'))),
            h('div', { className: 'dsc-row' }, h('span', null, t('server')), h('span', { className: 'dsc-value' }, status.serverUrl)),
            h('div', { className: 'dsc-row' }, h('span', null, t('fingerprint')), h('span', { className: 'dsc-value' }, status.fingerprint)),
            h('div', { className: 'dsc-row' }, h('span', null, t('deviceId')), h('span', { className: 'dsc-value' }, status.deviceId)),
            h('div', { className: 'dsc-section' }, t('listDiagnosticTitle')),
            (status.sessionListDiagnostics?.length ?? 0) === 0
              ? h('div', { className: 'dsc-empty' }, t('listDiagnosticEmpty'))
              : status.sessionListDiagnostics?.slice(0, 5).map((entry) => {
                const stage = entry.hostTimedOut && !entry.hostFinished ? t('listHostPending')
                  : entry.stage === 'host_started' ? t('listHostStarted')
                    : entry.stage === 'host_finished' ? t('listHostFinished')
                      : entry.stage === 'response_constructed' ? t('listResponseConstructed')
                        : entry.stage === 'send_queued' ? t('listSendQueued')
                          : entry.stage === 'send_failed' ? t(entry.sendCategory === 'payload_too_large' ? 'listSendTooLarge' : 'listSendFailed')
                            : entry.stage === 'response_bytes' ? t('listResponseConstructed') : t('listReceived');
                const duration = entry.hostElapsedMs === undefined ? '' : ` · ${t('listElapsed').replace('{ms}', String(entry.hostElapsedMs))}`;
                const bytes = entry.responseBytes === undefined ? '' : ` · ${t('listBytes').replace('{bytes}', String(entry.responseBytes))}`;
                return h('div', { className: 'dsc-row', key: entry.requestHash },
                  h('span', null, `${entry.observedAt} · ${entry.requestHash}`),
                  h('span', { className: 'dsc-value' }, `${stage}${entry.hostTimedOut && entry.hostFinished ? ` · ${t('listTimedOut')}` : ''}${duration}${bytes}`));
              }),
            h('div', { className: 'dsc-row' }, h('span', null, t('version')), h('span', { className: 'dsc-value' }, status.connectorVersion)),
            h('div', { className: 'dsc-actions' },
              h(Button, { onClick: () => setShowPairing(true) }, t('rePair')),
              status.connected
                ? h(Button, { disabled: Boolean(busy), onClick: () => void run('disconnect', () => call(ctx, 'connection.disconnect'), t('disconnected')) }, t('disconnect'))
                : h(Button, { primary: true, disabled: Boolean(busy), onClick: () => void run('connect', () => call(ctx, 'connection.connect')) }, t('retry')))),
          pendingInteractions.length > 0 && h('section', { className: 'dsc-card', 'aria-label': t('pendingTitle') },
            h('h2', { className: 'dsc-heading' }, t('pendingTitle')),
            h('p', { className: 'dsc-copy' }, t('pendingCopy')),
            pendingInteractions.map((item) => {
              const remaining = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - Date.now()) / 1_000));
              const blocked = Boolean(busy) || remaining === 0;
              return h('div', { className: 'dsc-pending-item', key: item.interactionId },
                h('div', { className: 'dsc-pending-detail' },
                  h('div', { className: 'dsc-pending-title' }, item.title),
                  h('div', { className: 'dsc-pending-meta' },
                    `${t(item.kind === 'approval' ? 'pendingApproval' : 'pendingQuestion')} · ${item.sessionId} · ${t('pendingRemaining').replace('{seconds}', String(remaining))}`),
                  item.reason && h('p', { className: 'dsc-pending-reason' }, item.reason)),
                item.kind === 'question' && item.questions?.map((question) => {
                  const key = `${item.interactionId}:${question.id}`;
                  const draft = questionDraft[key] ?? { selected: [], custom: '' };
                  return h('div', { className: 'dsc-pending-question', key },
                    question.header && h('strong', null, question.header),
                    h('div', null, question.question),
                    question.detail && h('p', { className: 'dsc-copy' }, question.detail),
                    question.options?.map((option) => h('label', { key: option.label },
                      h('input', {
                        type: question.multiSelect ? 'checkbox' : 'radio', name: key,
                        checked: draft.selected.includes(option.label), disabled: blocked,
                        onChange: () => updateQuestion(key, question.multiSelect
                          ? draft.selected.includes(option.label)
                            ? draft.selected.filter((label) => label !== option.label)
                            : [...draft.selected, option.label]
                          : [option.label]),
                      }), ` ${option.label}`, option.description && h('small', null, ` — ${option.description}`))),
                    h('input', { type: 'text', className: 'dsc-input', value: draft.custom,
                      placeholder: t('questionCustom'), disabled: blocked, maxLength: 4096,
                      onChange: (event) => updateQuestion(key, draft.selected, event.target.value) }));
                }),
                h('div', { className: 'dsc-pending-actions' },
                  item.kind === 'approval'
                    ? h(React.Fragment, null,
                      h(Button, { disabled: blocked, onClick: () => decide(item, 'reject') }, t('rejectOnce')),
                      h(Button, { primary: true, disabled: blocked, onClick: () => decide(item, 'allow-once') }, busy === 'decide' ? t('deciding') : t('allowOnce')))
                    : h(Button, { primary: true, disabled: blocked, onClick: () => decide(item) }, busy === 'decide' ? t('deciding') : t('sendAnswers')),
                  h(Button, { disabled: blocked, onClick: () => takeOver(item.interactionId) }, busy === 'takeover' ? t('takingOver') : t('takeover'))));
            })),
          settingsCard,
          h('section', { className: 'dsc-card dsc-grant-card' },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 } },
              h('h2', { className: 'dsc-heading', style: { margin: 0 } }, t('grantTitle')),
              h('span', { className: `dsc-badge ${grantDirty ? 'dsc-offline' : 'dsc-online'}` }, grantDirty ? t('grantDirty') : t('grantSaved'))),
            h('p', { className: 'dsc-copy' }, t('grantCopy')),
            h('div', { className: 'dsc-grant-section-head' },
              h('div', { className: 'dsc-section' }, t('grantedWorkspaces'),
                h('span', { className: 'dsc-grant-count' }, `${selectedWorkspaceCount} / ${workspaces.length}`)),
              h('label', { className: 'dsc-select-all', title: t('selectAllWorkspacesHint') },
                h('input', {
                  type: 'checkbox', checked: allGrantWorkspacesSelected,
                  disabled: Boolean(busy) || workspaces.length === 0,
                  'aria-checked': allGrantWorkspacesSelected ? 'true' : selectedWorkspaceCount > 0 ? 'mixed' : 'false',
                  'aria-label': t(allGrantWorkspacesSelected ? 'clearAllWorkspaces' : 'selectAllWorkspaces'),
                  ref: (input: HTMLInputElement | null) => {
                    if (input) input.indeterminate = selectedWorkspaceCount > 0 && !allGrantWorkspacesSelected;
                  },
                  onChange: toggleAllGrantWorkspaces,
                }),
                h('span', null, t(allGrantWorkspacesSelected ? 'clearAllWorkspaces' : 'selectAllWorkspaces')))),
            h('div', { className: 'dsc-grant-tools' },
              h('input', {
                className: 'dsc-input dsc-grant-search', type: 'search', value: grantWorkspaceQuery,
                disabled: Boolean(busy) || workspaces.length === 0,
                onChange: (event) => setGrantWorkspaceQuery(event.target.value),
                placeholder: t('searchWorkspaces'), 'aria-label': t('searchWorkspaces'), autoComplete: 'off',
              }),
              h('button', {
                type: 'button', className: `dsc-selected-only ${grantOnlySelected ? 'dsc-on' : ''}`,
                disabled: Boolean(busy) || workspaces.length === 0,
                onClick: () => setGrantOnlySelected((current) => !current), 'aria-pressed': grantOnlySelected,
              }, t('selectedOnly'))),
            h('div', { className: 'dsc-grant-workspace-list', role: 'group', 'aria-label': t('grantedWorkspaces'), ref: grantWorkspaceListRef },
              workspaces.length === 0
                ? h('div', { className: 'dsc-empty' }, '—')
                : visibleGrantWorkspaces.length
                  ? visibleGrantWorkspaces.map((workspace) => {
                    const on = selectedWorkspaceSet.has(workspace.id);
                    return h('label', { className: `dsc-check dsc-grant-workspace ${on ? 'dsc-on' : ''}`, key: workspace.id },
                      h('input', {
                        type: 'checkbox', checked: on, disabled: Boolean(busy),
                        onChange: () => toggleGrantWorkspace(workspace.id),
                      }),
                      h('div', null,
                        h('div', { className: 'dsc-check-title' }, workspace.title),
                        h('div', { className: 'dsc-check-copy', title: workspace.path }, workspace.path)),
                      on && h('span', { className: 'dsc-grant-selected' }, t('selected')));
                  })
                  : h('div', { className: 'dsc-grant-empty' },
                    h('div', null, t('noWorkspaceMatches')),
                    h(Button, {
                      onClick: () => { setGrantWorkspaceQuery(''); setGrantOnlySelected(false); },
                    }, t('clearWorkspaceFilter')))),
            workspaces.length > 0 && h('div', { className: 'dsc-grant-list-foot' },
              h('span', null, workspaceListSummary + (workspaces.length > 5 ? ` · ${t('workspaceListScroll')}` : '')),
              h('span', null, `${grantWorkspaceQuery || grantOnlySelected ? `${t('filterKeepsSelection')} · ` : ''}${selectedWorkspaceSummary}`)),
            h('div', { className: 'dsc-grant-section-head' },
              h('div', { className: 'dsc-section' }, t('grantedScopes'),
                h('span', { className: 'dsc-grant-count' }, `${currentGrant.scopes.length} / ${SCOPE_OPTIONS.length}`))),
            h('div', { className: 'dsc-scopes dsc-grant-scopes' }, SCOPE_OPTIONS.map(([scope]) =>
              h('label', { className: `dsc-check ${currentGrant.scopes.includes(scope) ? 'dsc-on' : ''}`, key: scope },
                h('input', {
                  type: 'checkbox', checked: currentGrant.scopes.includes(scope), disabled: Boolean(busy),
                  onChange: () => toggleGrantScope(scope),
                }),
                h('span', { className: 'dsc-check-title' }, scopeLabel(t, scope))))),
            !grantSelectionValid && h('div', { className: 'dsc-error dsc-grant-validation', role: 'alert' }, t('grantsInvalid')),
            !status.connected && h('div', { className: 'dsc-empty' }, t('grantsOffline')),
            h('div', { className: 'dsc-warning' }, t('grantWarning')),
            h('div', { className: 'dsc-grant-save-bar' },
              h('div', { className: 'dsc-grant-save-copy' }, t(grantDirty ? 'grantSaveDirty' : 'grantSaveClean')),
              h('div', { className: 'dsc-grant-save-actions' },
                grantDirty && h(Button, { disabled: Boolean(busy), onClick: () => setGrantDraft(null) }, t('resetGrants')),
                h(Button, {
                  primary: true,
                  disabled: Boolean(busy) || !status.connected || !grantDirty || !grantSelectionValid,
                  onClick: saveGrants,
                }, busy === 'grants' ? t('saving') : t('saveGrants'))))),
        );
      } else if (status.challenge) {
        const challenge: PublicChallenge = status.challenge;
        content = h('section', { className: 'dsc-card' },
          h('h2', { className: 'dsc-heading' }, t('challengeTitle')), h('p', { className: 'dsc-copy' }, t('challengeCopy')),
          h('div', { className: 'dsc-row' }, h('span', null, t('server')), h('span', { className: 'dsc-value' }, status.serverUrl)),
          h('div', { className: 'dsc-row' }, h('span', null, t('fingerprint')), h('span', { className: 'dsc-value' }, challenge.fingerprint)),
          h('div', { className: 'dsc-row' }, h('span', null, t('deviceId')), h('span', { className: 'dsc-value' }, challenge.deviceId)),
          h('div', { className: 'dsc-section' }, t('workspace')),
          workspaces.length
            ? workspaces.map((workspace) => h('label', { className: 'dsc-check', key: workspace.id },
              h('input', { type: 'checkbox', checked: selected.includes(workspace.id), onChange: () => toggleWorkspace(workspace.id) }),
              h('div', null, h('div', { className: 'dsc-check-title' }, workspace.title), h('div', { className: 'dsc-check-copy' }, workspace.path))))
            : h('div', { className: 'dsc-empty' }, '—'),
          h('div', { className: 'dsc-section' }, t('scopes')),
          h('div', { className: 'dsc-scopes' }, SCOPE_OPTIONS.map(([scope]) =>
            h('label', { className: 'dsc-check', key: scope }, h('input', { type: 'checkbox', checked: scopes[scope], onChange: () => toggleScope(scope) }), h('span', { className: 'dsc-check-title' }, scopeLabel(t, scope))))),
          error && h('div', { className: 'dsc-error', role: 'alert' }, error),
          h('div', { className: 'dsc-warning' }, t('warning')),
          h('div', { className: 'dsc-actions' },
            h(Button, { disabled: Boolean(busy), onClick: () => void run('cancel', () => call(ctx, 'pair.cancel'), t('cancelled')) }, t('cancel')),
            h(Button, { primary: true, disabled: Boolean(busy), onClick: authorize }, busy === 'authorize' ? t('authorizing') : t('authorize'))));
      } else {
        content = h(React.Fragment, null,
          settingsCard,
          h('section', { className: 'dsc-card' },
            h('h2', { className: 'dsc-heading' }, t('connect')), h('p', { className: 'dsc-copy' }, t('pairHelp')),
            h(Field, { label: t('code'), value: pairingCode, onChange: (event) => setPairingCode(event.target.value), placeholder: 'DC-XXXX-XXXX', autoComplete: 'off' }),
            h('div', { className: 'dsc-actions' },
              status.deviceId && h(Button, { onClick: () => setShowPairing(false) }, t('back')),
              h(Button, {
                primary: true,
                disabled: Boolean(busy) || !serverUrl.trim() || !pairingCode.trim() || !deviceName.trim(),
                onClick: startPairing,
              }, busy === 'pair' ? t('connecting') : t('savePair')))));
      }

      return h('div', { className: 'dsc-root', 'data-theme': hostIsDark() ? 'dark' : 'light' }, h('main', { className: 'dsc-wrap' },
        h('header', { className: 'dsc-brand' }, h('div', { className: 'dsc-logo' }, h(Icon)), h('div', null, h('div', { className: 'dsc-title' }, t('title')), h('div', { className: 'dsc-sub' }, t('subtitle')))),
        error && !status?.challenge && h('div', { className: 'dsc-error', role: 'alert' }, error),
        notice && h('div', { className: 'dsc-notice', role: 'status' }, notice),
        content,
        h('div', { className: 'dsc-foot' }, t('outbound'))));
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, 'zh', DICTS.zh));
        ctx.effect(() => ctx.locale.register(NS, 'en', DICTS.en));
        const style = document.createElement('style');
        style.textContent = CSS;
        document.head.appendChild(style);
        ctx.effect(() => () => style.remove());
        const t = ctx.locale.bind(NS);
        function Root(): ReactTypes.ReactElement {
          const [, revision] = useState(0);
          useEffect(() => ctx.locale.subscribe(() => revision((value) => value + 1)), []);
          return h(Connector, { ctx, t });
        }
        function SessionRoot({ sessionId }: { readonly sessionId: string }): ReactTypes.ReactElement | null {
          return h(SessionApprovalDock, { key: sessionId, ctx, t, sessionId });
        }
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-connect-approval', order: 5, locale: NS,
        }, SessionRoot));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL, order: 6, label: () => t('appName'), locale: NS,
        }, Icon));
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, locale: NS }, Root));
      },
    };
  },
});

/** Follow the host's selected theme, which can differ from the OS preference. */
function hostIsDark(): boolean {
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(getComputedStyle(document.body).backgroundColor);
  if (!match) return window.matchMedia('(prefers-color-scheme: dark)').matches;
  return 0.299 * Number(match[1]) + 0.587 * Number(match[2]) + 0.114 * Number(match[3]) < 128;
}

/** Order-insensitive comparison so reordered grants are not "dirty". */
function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

function describeError(reason: unknown): string {
  if (typeof reason === 'object' && reason !== null) {
    const code = 'code' in reason && typeof reason.code === 'string' ? `${reason.code}: ` : '';
    const message = reason instanceof Error
      ? reason.message
      : 'message' in reason && typeof reason.message === 'string' ? reason.message : String(reason);
    return `${code}${message}`;
  }
  return String(reason);
}
