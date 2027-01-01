import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import electronPath from 'electron'
import WebSocket from 'ws'

const A = '00000000-0000-4000-8000-000000000001'
const B = '00000000-0000-4000-8000-000000000002'
const userData = resolve('.tmp/desktop-ui-review')
const outputDirectory = resolve('.tmp/workspace-visual')
const delay = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

function fixtureProfile(connectionId, displayName, color, localPort) {
  return {
    connectionId,
    profileRevision: 1,
    displayName,
    color,
    favorite: connectionId === A,
    group: connectionId === A ? '个人' : '工作',
    ssh: { target: `192.0.2.${connectionId.at(-1)}`, user: 'demo', port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: 3080 },
    local: { host: '127.0.0.1', port: localPort },
    partitionKey: `persist:dshc-instance-${connectionId}`,
    reconnect: { enabled: true, maxAttempts: 5 },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  }
}

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await new Promise((resolvePromise) => server.once('listening', resolvePromise))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('visual_smoke_port_missing')
  await new Promise((resolvePromise) => server.close(resolvePromise))
  return address.port
}

async function freePorts(count) {
  const ports = new Set()
  while (ports.size < count) ports.add(await freePort())
  return [...ports]
}

async function waitFor(condition, code, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await condition()
    if (value !== undefined) return value
    await delay(100)
  }
  throw new Error(code)
}

function connectSocket(url) {
  const socket = new WebSocket(url)
  return new Promise((resolvePromise, reject) => {
    socket.once('open', () => resolvePromise(socket))
    socket.once('error', () => reject(new Error('visual_smoke_socket_failed')))
  })
}

function cdpClient(socket) {
  let nextId = 0
  const pending = new Map()
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString())
    if (typeof message.id !== 'number') return
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error !== undefined) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  })
  return async (method, params = {}) => {
    const id = ++nextId
    const response = new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`visual_smoke_timeout_${method}`))
      }, 20_000)
      pending.set(id, { resolve: resolvePromise, reject, timer })
    })
    socket.send(JSON.stringify({ id, method, params }))
    return response
  }
}

mkdirSync(outputDirectory, { recursive: true })
rmSync(userData, { recursive: true, force: true })
mkdirSync(userData, { recursive: true })
const [port, localPortA, localPortB] = await freePorts(3)
writeFileSync(resolve(userData, 'profiles.json'), JSON.stringify({
  schemaVersion: 1,
  profiles: [
    fixtureProfile(A, 'Home Demo', '#4176e6', localPortA),
    fixtureProfile(B, 'Remote Demo', '#55C798', localPortB),
  ],
}, null, 2))
const child = spawn(electronPath, [
  '.',
  '--remote-debugging-address=127.0.0.1',
  `--remote-debugging-port=${port}`,
], {
  env: {
    ...process.env,
    DSHC_DESKTOP_USER_DATA: userData,
    SSH_AUTH_SOCK: resolve(userData, 'no-agent.sock'),
    SSH_AGENT_PID: '',
    ELECTRON_RUN_AS_NODE: undefined,
    NODE_OPTIONS: undefined,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let stderr = ''
const browserEvents = []
child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-65_536) })
child.stdout.resume()
let pageSocket
let browserSocket
let failed = false

try {
  const page = await waitFor(async () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('visual_smoke_app_exited')
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      const pages = await response.json()
      return pages.find((candidate) => candidate.type === 'page' && candidate.url.startsWith('dsh-shell:'))
    } catch {
      return undefined
    }
  }, 'visual_smoke_shell_timeout', 30_000)
  pageSocket = await connectSocket(page.webSocketDebuggerUrl)
  const pageCommand = cdpClient(pageSocket)
  pageSocket.on('message', (data) => {
    const message = JSON.parse(data.toString())
    if (message.method === 'Runtime.exceptionThrown' || message.method === 'Runtime.consoleAPICalled' || message.method === 'Log.entryAdded') {
      browserEvents.push(message.params)
    }
  })
  await pageCommand('Runtime.enable')
  await pageCommand('Log.enable')
  const evaluate = async (expression) => {
    const result = await pageCommand('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    })
    if (result.exceptionDetails !== undefined) {
      throw new Error(result.exceptionDetails.exception?.description ?? 'visual_smoke_evaluation_failed')
    }
    return result.result?.value
  }
  await waitFor(async () => await evaluate('typeof window.dshcDesktop === "object" ? true : undefined'), 'visual_smoke_bridge_timeout')
  await delay(1000)
  await waitFor(async () => await evaluate('document.querySelectorAll(\'[role="tab"]\').length === 1 ? true : undefined'), 'visual_smoke_initial_tab_timeout')
  await evaluate('document.querySelector(\'[title^="Remote Demo"]\').click()')
  await waitFor(async () => await evaluate('document.querySelectorAll(\'[role="tab"]\').length === 2 ? true : undefined'), 'visual_smoke_tabs_timeout')

  const capture = async (name, clip) => {
    const result = await pageCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip })
    const path = resolve(outputDirectory, name)
    writeFileSync(path, Buffer.from(result.data, 'base64'))
    return path
  }
  const click = async (selector) => {
    const point = await evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)})
      if (!(element instanceof HTMLElement)) return undefined
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const rect = element.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return undefined
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })()`)
    if (point === undefined) throw new Error(`visual_smoke_click_target_missing_${selector}`)
    await pageCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await pageCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
    await pageCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
  }

  await click('[title="编辑或删除当前实例"]')
  await waitFor(async () => await evaluate(`document.querySelector('[role="menu"][aria-label="管理实例 Remote Demo"]') !== null ? true : undefined`), 'visual_smoke_management_menu_timeout')
  const menuPath = await capture('instance-management-menu.png')
  await click('[role="menu"][aria-label="管理实例 Remote Demo"] [role="menuitem"]')
  await waitFor(async () => await evaluate(`document.querySelector('[role="dialog"][aria-label="编辑实例"]') !== null ? true : undefined`), 'visual_smoke_editor_timeout')
  const editorName = await evaluate(`document.querySelector('[role="dialog"][aria-label="编辑实例"] input')?.value`)
  if (editorName !== 'Remote Demo') throw new Error('visual_smoke_wrong_editor_target')
  const colorEditorReady = await evaluate(`document.querySelectorAll('[role="dialog"][aria-label="编辑实例"] [role="radiogroup"][aria-label="实例标识颜色"] [role="radio"]').length === 9 && document.querySelector('[role="dialog"][aria-label="编辑实例"] [role="group"][aria-label="实例颜色预览"]') !== null`)
  if (!colorEditorReady) throw new Error('visual_smoke_color_editor_missing')
  const colorEditorPath = await capture('instance-color-editor.png')
  await click('.profile-form [aria-label="关闭"]')
  await waitFor(async () => await evaluate(`document.querySelector('[role="dialog"][aria-label="编辑实例"]') === null ? true : undefined`), 'visual_smoke_editor_close_timeout')

  await click('.sidebar-add > button')
  await waitFor(async () => await evaluate("document.querySelector('.sidebar-add .sidebar-popup')?.textContent.includes('导入 SSH Config') || undefined"), 'visual_smoke_add_menu_timeout')
  await click('.sidebar-more > button')
  await waitFor(async () => await evaluate("document.querySelector('.sidebar-more .sidebar-popup')?.textContent.includes('导出配置') || undefined"), 'visual_smoke_more_menu_timeout')
  await click('.sidebar-more > button')
  await click('.catalog-filter button:last-child')
  await waitFor(async () => await evaluate("document.querySelectorAll('.instance-row input').length === 2 || undefined"), 'visual_smoke_select_timeout')
  await click('.instance-item')
  await waitFor(async () => await evaluate("document.querySelectorAll('.instance-row input:checked').length === 1 || undefined"), 'visual_smoke_selection_timeout')
  const sidebarClip = await evaluate("({ x: 0, y: 0, width: document.querySelector('.sidebar').offsetWidth, height: innerHeight, scale: 1 })")
  const selectionPath = await capture('sidebar-selection.png', sidebarClip)
  await click('.batch-meta button:last-child')
  await click('.sidebar-theme > button')
  await click('.sidebar-theme .sidebar-popup button:last-child')
  await waitFor(async () => await evaluate("document.documentElement.dataset.theme === 'dark' || undefined"), 'visual_smoke_theme_timeout')
  const expandedPath = await capture('tabs-expanded.png')
  const sidebarPath = await capture('sidebar-grouped.png', sidebarClip)
  await evaluate('document.querySelector(\'[aria-label="收起实例栏"]\').click()')
  await waitFor(async () => await evaluate('document.querySelector(\'.sidebar-rail\') !== null ? true : undefined'), 'visual_smoke_rail_timeout')
  const railPath = await capture('tabs-rail.png')

  await evaluate('document.querySelector(\'[aria-label="关闭 Remote Demo 页签并断开"]\').click()')
  await waitFor(async () => await evaluate('document.querySelectorAll(\'[role="tab"]\').length === 1 ? true : undefined'), 'visual_smoke_close_timeout')
  const activeName = await evaluate('document.querySelector(\'[role="tab"]\').textContent')
  if (typeof activeName !== 'string' || !activeName.includes('Home Demo')) throw new Error('visual_smoke_wrong_active_tab')
  const finalPath = await capture('tabs-after-close.png')

  await click('[aria-label="展开实例栏"]')
  await waitFor(async () => await evaluate(`document.querySelector('[aria-label="收起实例栏"]') !== null ? true : undefined`), 'visual_smoke_expand_timeout')
  await click('.instance-menu-button[aria-label="管理实例 Remote Demo"]')
  await waitFor(async () => await evaluate(`document.querySelector('[role="menu"][aria-label="管理实例 Remote Demo"]') !== null ? true : undefined`), 'visual_smoke_card_menu_timeout')
  await click('[role="menu"][aria-label="管理实例 Remote Demo"] .danger')
  await waitFor(async () => await evaluate(`document.querySelector('[role="dialog"][aria-label="删除实例 Remote Demo"]') !== null ? true : undefined`), 'visual_smoke_delete_dialog_timeout')
  const deletePath = await capture('instance-delete-confirm.png')
  await click('.delete-instance-dialog .button.danger')
  await waitFor(async () => await evaluate(`document.querySelector('[role="dialog"][aria-label="删除实例 Remote Demo"]') === null && document.querySelector('[title^="Remote Demo"]') === null ? true : undefined`), 'visual_smoke_delete_timeout')

  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
  browserSocket = await connectSocket(version.webSocketDebuggerUrl)
  const browserCommand = cdpClient(browserSocket)
  await browserCommand('Browser.close').catch(() => undefined)
  const exited = await Promise.race([
    new Promise((resolvePromise) => child.once('exit', resolvePromise)),
    delay(10_000).then(() => undefined),
  ])
  if (exited === undefined && child.exitCode === null && child.signalCode === null) throw new Error('visual_smoke_exit_timeout')
  if (browserEvents.some((event) => event.exceptionDetails !== undefined)) throw new Error('visual_smoke_renderer_exception')
  process.stdout.write(`${JSON.stringify({ type: 'workspace_visual_smoke_ok', openedSecondTab: true, rail: true, closePreservedActive: true, managementEntry: true, colorEditor: true, deletedProfile: true, screenshots: [menuPath, colorEditorPath, selectionPath, sidebarPath, expandedPath, railPath, finalPath, deletePath] })}\n`)
} catch (error) {
  failed = true
  process.stderr.write(`workspace_visual_smoke_failed: ${error instanceof Error ? error.stack : 'unknown'}\n${stderr}\n${JSON.stringify(browserEvents)}\n`)
} finally {
  pageSocket?.close()
  browserSocket?.close()
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolvePromise) => child.once('exit', resolvePromise)),
    delay(2_000),
  ])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  process.exitCode = failed ? 1 : 0
}
