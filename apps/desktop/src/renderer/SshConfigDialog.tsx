import { useEffect, useRef, useState, type ReactNode } from 'react'
import type {
  SshConfigHostPreview,
  SshConfigImportItem,
  SshConfigImportResult,
  SshConfigPreview,
  SshConfigSelection,
} from '../shared/ssh-config.js'
import { desktopApi } from './api.js'

interface ImportForm {
  displayName: string
  sshPort: number
  remotePort: number
}

function isSshConfigTokenExpiredError(message: string): boolean {
  return message.includes('ssh_config_selection_expired') || message.includes('ssh_config_preview_expired')
}

export function SshConfigDialog({ onCancel, onSaved }: {
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const [selection, setSelection] = useState<SshConfigSelection>()
  const [preview, setPreview] = useState<SshConfigPreview>()
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [forms, setForms] = useState<Record<string, ImportForm>>({})
  const [results, setResults] = useState<SshConfigImportResult[]>()
  const [succeededAliases, setSucceededAliases] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string>()
  const busyRef = useRef(true)

  const updateBusy = (value: boolean): void => {
    busyRef.current = value
    setBusy(value)
  }

  // Capture Escape before App's bubble listener: while busy, closing is disabled and cannot cancel work.
  useEffect(() => {
    const handleKeyDownCapture = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || !busyRef.current) return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', handleKeyDownCapture, true)
    return () => window.removeEventListener('keydown', handleKeyDownCapture, true)
  }, [])

  const applySelection = (next: SshConfigSelection): void => {
    setSelection(next)
    setPreview(undefined)
    setResults(undefined)
    setSucceededAliases(new Set())
    setSelected(new Set())
    setForms({})
    setError(undefined)
  }

  useEffect(() => {
    let active = true
    void desktopApi().selectSshConfigHosts().then((result) => {
      if (!active) return
      if (result.canceled) onCancel()
      else applySelection(result)
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : 'ssh_config_selection_failed')
    }).finally(() => {
      if (active) updateBusy(false)
    })
    return () => { active = false }
  }, [])

  const reselectConfigFile = async (): Promise<void> => {
    if (busyRef.current) return
    updateBusy(true)
    setError(undefined)
    try {
      const result = await desktopApi().selectSshConfigHosts()
      if (!result.canceled) applySelection(result)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'ssh_config_selection_failed')
    } finally {
      updateBusy(false)
    }
  }

  const runPreflight = async (): Promise<void> => {
    if (selection === undefined || selected.size === 0 || busyRef.current) return
    updateBusy(true)
    setError(undefined)
    try {
      const result = await desktopApi().previewSshConfigHosts(selection.selectionToken, [...selected])
      setPreview(result)
      setResults(undefined)
      setSucceededAliases(new Set())
      const nextForms: Record<string, ImportForm> = {}
      for (const item of result.items) {
        if (item.supported) nextForms[item.alias] = { displayName: item.alias, sshPort: item.port, remotePort: 3080 }
      }
      setForms(nextForms)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'ssh_config_preview_failed')
    } finally {
      updateBusy(false)
    }
  }

  const importProfiles = async (): Promise<void> => {
    if (preview === undefined || busyRef.current) return
    const remaining = preview.items.filter((item) => item.supported && !succeededAliases.has(item.alias))
    if (remaining.length === 0) return
    const items: SshConfigImportItem[] = remaining.map((item) => {
      const form = forms[item.alias]
      return {
        alias: item.alias,
        displayName: form?.displayName ?? item.alias,
        sshPort: form?.sshPort ?? item.port,
        remotePort: form?.remotePort ?? 3080,
      }
    })
    updateBusy(true)
    setError(undefined)
    try {
      const imported = await desktopApi().importSshConfigHosts(preview.previewToken, items)
      const nextSucceeded = new Set(succeededAliases)
      for (const item of imported) {
        if (item.ok) nextSucceeded.add(item.alias)
      }
      setSucceededAliases(nextSucceeded)
      setResults((current) => {
        const merged = new Map<string, SshConfigImportResult>()
        for (const item of current ?? []) merged.set(item.alias, item)
        for (const item of imported) merged.set(item.alias, item)
        return preview.items.filter((item) => merged.has(item.alias)).map((item) => merged.get(item.alias) as SshConfigImportResult)
      })
      if (imported.some((item) => item.ok)) await onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'ssh_config_import_failed')
    } finally {
      updateBusy(false)
    }
  }

  const updateForm = (alias: string, patch: Partial<ImportForm>): void => {
    setForms((current) => ({
      ...current,
      [alias]: { displayName: '', sshPort: 22, remotePort: 3080, ...current[alias], ...patch },
    }))
  }

  const renderPreviewItem = (item: SshConfigHostPreview): ReactNode => {
    if (!item.supported) {
      return <li key={item.alias} className="transfer-item disabled"><strong>{item.alias}</strong><span className="error-code">{item.reasonCode ?? 'profile_invalid'}</span><p>此 Host 未通过安全预检，不能导入；其他 Host 不受影响。</p></li>
    }
    const form = forms[item.alias] ?? { displayName: item.alias, sshPort: item.port, remotePort: 3080 }
    return (
      <li key={item.alias} className="transfer-item">
        <div className="transfer-item-heading"><strong>{item.alias}</strong><span>{item.hostname}</span>{item.addressDuplicate && <span className="warning-chip">同地址实例已存在</span>}</div>
        {item.proxyJump !== undefined && <span className="warning-chip">仅预信任 Agent 单跳</span>}
        {item.user !== undefined && <p className="muted">生效用户：{item.user}（仅预览，不固化为 -l 覆盖）</p>}
        {item.proxyJump !== undefined && <p className="muted">经跳板 {item.proxyJump} 连接；跳板与目标主机密钥须已预先信任。</p>}
        <div className="form-grid">
          <label>实例名称<input aria-label={`名称 ${item.alias}`} disabled={busy} required value={form.displayName} onChange={(event) => updateForm(item.alias, { displayName: event.target.value })} /></label>
          <label>SSH 端口<input aria-label={`SSH 端口 ${item.alias}`} disabled={busy} type="number" min={1} max={65535} value={form.sshPort} onChange={(event) => updateForm(item.alias, { sshPort: Number(event.target.value) })} /></label>
          <label>远端 DSH 端口<input aria-label={`DSH 端口 ${item.alias}`} disabled={busy} type="number" min={1} max={65535} value={form.remotePort} onChange={(event) => updateForm(item.alias, { remotePort: Number(event.target.value) })} /></label>
        </div>
      </li>
    )
  }

  const remainingFormItems = preview === undefined
    ? []
    : preview.items.filter((item) => item.supported && !succeededAliases.has(item.alias))
  const displayItems = preview === undefined
    ? []
    : preview.items.filter((item) => !item.supported || !succeededAliases.has(item.alias))
  const failedResultCount = results?.filter((item) => !item.ok).length ?? 0

  return (
    <div className="modal-backdrop">
      <section className="profile-form transfer-dialog" role="dialog" aria-modal="true" aria-label="导入 SSH Config">
        <div className="form-heading"><div><span className="eyebrow">SSH CONFIG IMPORT</span><h2>导入 SSH Config</h2></div><button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onCancel}>×</button></div>
        {busy && <p className="muted" role="status">操作进行中，关闭与取消已暂时禁用；无法撤销已执行的操作。</p>}
        {selection === undefined && busy && <p className="muted">正在等待你选择配置文件…</p>}
        {selection !== undefined && (
          <>
            <div className="form-note"><span>所选文件</span><code>{selection.configPath}</code></div>
            <p className="muted">仅列出此文件中的显式 Host。{selection.hasIncludes ? '包含 Include：列表不递归展开，但 OpenSSH 预检和实际连接会按规则处理。' : ''} 配置求值可能包含该文件自己的 Match exec；不会读取或导出私钥内容。</p>
            {selection.truncated && <p className="warning-text">Host 数量超过上限，仅显示前 256 个，不能据此认为列表完整。</p>}
          </>
        )}
        {selection !== undefined && preview === undefined && results === undefined && (
          <>
            <fieldset className="host-selector" disabled={busy}>
              <legend>选择要预检的 Host（最多 32 个）</legend>
              {selection.hosts.map((host) => (
                <label key={host.alias}><input
                  type="checkbox"
                  checked={selected.has(host.alias)}
                  onChange={() => setSelected((current) => {
                    const next = new Set(current)
                    if (next.has(host.alias)) next.delete(host.alias)
                    else if (next.size < 32) next.add(host.alias)
                    return next
                  })}
                />{host.alias}<span className="line-number">第 {host.line} 行</span></label>
              ))}
              {selection.hosts.length === 0 && <p className="muted">文件中没有可导入的显式 Host；通配和 Match 块不会列出。</p>}
            </fieldset>
            <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={onCancel}>取消</button><button type="button" className="button secondary" disabled={busy} onClick={() => void reselectConfigFile()}>更换文件</button><button type="button" className="button primary" disabled={busy || selected.size === 0} onClick={() => void runPreflight()}>{busy ? '预检中…' : '预检所选 Host'}</button></div>
          </>
        )}
        {preview !== undefined && results === undefined && (
          <>
            <p className="muted">SSH 端口会作为实例的显式 -p 覆盖保存；远端 DSH 端口默认为 3080。导入只保存配置，不会自动连接。</p>
            <p className="muted">跳板连接采用“仅预信任 Agent 单跳”策略：主机密钥需预先写入受信 known_hosts，仅支持 SSH Agent 认证；密码、私钥口令和多跳跳板不支持。未预信任密钥时连接会安全失败（proxy_host_key_unverified），不会进入临时指纹确认。</p>
            {succeededAliases.size > 0 && <p className="warning-text">已成功导入 {succeededAliases.size} 个 Host（不会重复提交）；下方仅显示剩余 {remainingFormItems.length} 个未导入项，修改后可再次提交。已执行的写入无法撤销。</p>}
            <ul className="transfer-list">{displayItems.map(renderPreviewItem)}</ul>
            <div className="form-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={() => setPreview(undefined)}>返回选择</button>
              {succeededAliases.size > 0 && <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>完成</button>}
              <button type="button" className="button primary" disabled={busy || remainingFormItems.length === 0} onClick={() => void importProfiles()}>{busy ? '导入中…' : succeededAliases.size > 0 ? '重试未导入项' : '确认导入'}</button>
            </div>
          </>
        )}
        {results !== undefined && (
          <>
            <ul className="transfer-list">{results.map((result) => <li key={result.alias} className="transfer-item"><strong>{result.alias}</strong><span className={result.ok ? 'success-text' : 'error-code'}>{result.ok ? '已导入，保持断开' : result.errorCode}</span></li>)}</ul>
            {failedResultCount > 0 ? (
              <>
                <p className="warning-text">已成功导入 {succeededAliases.size} 个 Host（不会重复提交），{failedResultCount} 个 Host 未导入；已执行成功的写入无法撤销，可返回修改失败项后继续重试。</p>
                <div className="form-actions">
                  <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>完成</button>
                  <button type="button" className="button primary" disabled={busy} onClick={() => setResults(undefined)}>返回修改失败项</button>
                </div>
              </>
            ) : (
              <div className="form-actions"><button type="button" className="button primary" onClick={onCancel}>完成</button></div>
            )}
          </>
        )}
        {error !== undefined && (
          <div className="error-banner" role="alert">
            <div>{error}</div>
            {isSshConfigTokenExpiredError(error) && (
              <button type="button" className="button secondary" disabled={busy} onClick={() => void reselectConfigFile()}>重新选择文件</button>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
