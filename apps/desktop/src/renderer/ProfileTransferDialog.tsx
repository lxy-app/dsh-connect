import { useEffect, useRef, useState } from 'react'
import type {
  ProfileTransferDecision,
  ProfileTransferDecisionMap,
  ProfileTransferImportResult,
} from '../shared/profile-transfer.js'
import type {
  LocalFileReferenceKind,
  LocalFileReferenceSelection,
  ProfileImportPreviewResult,
} from '../shared/profile-transfer-shell.js'
import { desktopApi } from './api.js'

const decisionLabels: Record<ProfileTransferDecision, string> = {
  add: '新增',
  reassign: '分配新端口',
  skip: '跳过',
  update: '更新本机实例',
  keep_both: '保留两者',
}

function resultCounts(result: ProfileTransferImportResult): string {
  return `新增 ${result.added.length} · 更新 ${result.updated.length} · 复制 ${result.copied.length} · 跳过 ${result.skippedConnectionIds.length}`
}

function isImportTokenExpiredError(message: string): boolean {
  return message.includes('profile_import_expired')
}

export function ProfileTransferDialog({ onCancel, onSaved }: {
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const [preview, setPreview] = useState<ProfileImportPreviewResult>()
  const [decisions, setDecisions] = useState<ProfileTransferDecisionMap>({})
  const [references, setReferences] = useState<Record<string, LocalFileReferenceSelection>>({})
  const [result, setResult] = useState<ProfileTransferImportResult>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string>()
  const busyRef = useRef(true)

  const updateBusy = (value: boolean): void => {
    busyRef.current = value
    setBusy(value)
  }

  const applyPreviewResult = (value: ProfileImportPreviewResult): void => {
    setPreview(value)
    const defaults: Record<string, ProfileTransferDecision> = {}
    for (const item of value.preview.items) {
      if (item.defaultDecision !== undefined) defaults[item.connectionId] = item.defaultDecision
    }
    setDecisions(defaults)
    setReferences({})
    setResult(undefined)
    setError(undefined)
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

  useEffect(() => {
    let active = true
    void desktopApi().previewConnectionProfileImport().then((value) => {
      if (!active) return
      if (value.canceled) {
        onCancel()
        return
      }
      applyPreviewResult(value)
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : 'profile_import_failed')
    }).finally(() => {
      if (active) updateBusy(false)
    })
    return () => { active = false }
  }, [])

  const reselectImportPackage = async (): Promise<void> => {
    if (busyRef.current) return
    updateBusy(true)
    setError(undefined)
    try {
      const value = await desktopApi().previewConnectionProfileImport()
      if (!value.canceled) applyPreviewResult(value)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'profile_import_failed')
    } finally {
      updateBusy(false)
    }
  }

  const selectReference = async (sourceConnectionId: string, kind: LocalFileReferenceKind): Promise<void> => {
    if (busyRef.current) return
    try {
      const selected = await desktopApi().selectLocalFileReference(kind)
      if (!selected.canceled) {
        setReferences((current) => ({ ...current, [`${sourceConnectionId}:${kind}`]: selected }))
        setError(undefined)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'local_file_reference_invalid')
    }
  }

  const apply = async (): Promise<void> => {
    if (preview === undefined || busyRef.current) return
    for (const item of preview.preview.items) {
      if (decisions[item.connectionId] === undefined) {
        setError('transfer_decision_required')
        return
      }
      if (decisions[item.connectionId] === 'skip') continue
      for (const requirement of preview.requiredReferences) {
        if (requirement.sourceConnectionId === item.connectionId && references[`${item.connectionId}:${requirement.kind}`] === undefined) {
          setError('local_file_reference_required')
          return
        }
      }
    }
    updateBusy(true)
    setError(undefined)
    try {
      const referenceTokens: Record<string, string> = {}
      for (const [key, selection] of Object.entries(references)) referenceTokens[key] = selection.referenceToken
      const imported = await desktopApi().applyConnectionProfileImport({
        importToken: preview.importToken,
        decisions,
        references: referenceTokens,
      })
      setResult(imported)
      if (imported.changed) await onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'profile_import_failed')
    } finally {
      updateBusy(false)
    }
  }

  const osPortConflictPorts = new Map<string, number>()
  for (const conflict of preview?.osPortConflicts ?? []) {
    osPortConflictPorts.set(conflict.sourceConnectionId, conflict.localPort)
  }

  return (
    <div className="modal-backdrop">
      <section className="profile-form transfer-dialog" role="dialog" aria-modal="true" aria-label="导入配置包">
        <div className="form-heading"><div><span className="eyebrow">PROFILE TRANSFER</span><h2>导入配置包</h2></div><button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onCancel}>×</button></div>
        {busy && <p className="muted" role="status">操作进行中，关闭与取消已暂时禁用；无法撤销已执行的操作。</p>}
        {preview === undefined && busy && <p className="muted">正在等待你选择配置包…</p>}
        {preview !== undefined && result === undefined && (
          <>
            <p className="muted">整批校验后原子写入，不会自动连接。同 ID 默认跳过；同地址仅提醒。配置包不含密码、Token、Cookie、私钥内容或 Web 数据，但可能包含本机路径引用。</p>
            <ul className="transfer-list">
              {preview.envelope.profiles.map((profile, index) => {
                const item = preview.preview.items[index]
                if (item === undefined) return null
                const decision = decisions[item.connectionId]
                const osConflictPort = osPortConflictPorts.get(item.connectionId)
                const clearedReferences = preview.clearedLocalReferences.filter(
                  (reference) => reference.sourceConnectionId === item.connectionId,
                )
                return (
                  <li key={item.connectionId} className="transfer-item">
                    <div className="transfer-item-heading"><strong>{profile.displayName}</strong><span>{profile.ssh.target}:{profile.ssh.port} → :{profile.remote.port}</span></div>
                    <div className="transfer-categories">
                      {item.isNew ? <span>新实例</span> : <span>同 ID 重复</span>}
                      {item.sameAddress && <span className="warning-chip">同地址重复</span>}
                      {item.portConflict && <span className="warning-chip">本地端口冲突</span>}
                      {osConflictPort !== undefined && <span className="warning-chip">系统端口占用 :{osConflictPort}</span>}
                    </div>
                    <label>处理方式<select
                      aria-label={`决策 ${profile.displayName}`}
                      disabled={busy}
                      value={decision ?? ''}
                      onChange={(event) => setDecisions((current) => ({
                        ...current,
                        [item.connectionId]: event.target.value as ProfileTransferDecision,
                      }))}
                    >
                      <option value="" disabled>请选择</option>
                      {item.allowedDecisions.map((candidate) => <option key={candidate} value={candidate}>{decisionLabels[candidate]}</option>)}
                    </select></label>
                    {osConflictPort !== undefined && (
                      <p className="warning-text">
                        本地端口 {osConflictPort} 已被系统其他进程占用，建议选择「分配新端口」（reassign）避免监听失败。
                        {decision === 'add' ? '当前仍选择「新增」，导入提交时会失败关闭。' : ''}
                        端口探测与正式连接监听之间存在时间差（TOCTOU），连接时以真实端口绑定结果为准。
                      </p>
                    )}
                    {decision !== 'skip' && preview.requiredReferences.filter((requirement) => requirement.sourceConnectionId === item.connectionId).map((requirement) => {
                      const key = `${item.connectionId}:${requirement.kind}`
                      const selected = references[key]
                      return (
                        <div className="reference-row" key={key}>
                          <span>{requirement.kind === 'ssh_config' ? 'SSH Config 路径已变化' : '私钥路径需要重新授权'}</span>
                          <code>{selected?.path ?? requirement.originalPath}</code>
                          <button type="button" className="button secondary" disabled={busy} onClick={() => void selectReference(item.connectionId, requirement.kind)}>
                            {selected === undefined ? (requirement.kind === 'ssh_config' ? '重新选择 Config' : '重新选择私钥') : '已选择，重新选择'}
                          </button>
                        </div>
                      )
                    })}
                    {decision === 'update' && clearedReferences.length > 0 && (
                      <div className="warning-text" role="status">
                        {clearedReferences.map((reference) => (
                          <p key={reference.kind}>
                            警告：选择「更新本机实例」将清除本机当前的{reference.kind === 'ssh_config' ? ' SSH Config 路径 ' : ' 私钥路径 '}
                            <code>{reference.localPath}</code>（导入包未包含该项）。如仍需使用请保留本机配置或改选其他处理方式。
                          </p>
                        ))}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={onCancel}>取消</button><button type="button" className="button primary" disabled={busy} onClick={() => void apply()}>{busy ? '导入中…' : '确认整批导入'}</button></div>
          </>
        )}
        {result !== undefined && (
          <>
            <div className="hibernation-banner"><strong>导入完成</strong><p>{resultCounts(result)}</p></div>
            <div className="form-actions"><button type="button" className="button primary" onClick={onCancel}>完成</button></div>
          </>
        )}
        {error !== undefined && (
          <div className="error-banner" role="alert">
            <div>{error}</div>
            {error.includes('local_port_unavailable') && <p>本地回环端口已被系统其他进程占用，请将对应实例的处理方式改为「分配新端口」后重试。</p>}
            {isImportTokenExpiredError(error) && (
              <button type="button" className="button secondary" disabled={busy} onClick={() => void reselectImportPackage()}>重新选择配置包</button>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
