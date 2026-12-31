import { app, BaseWindow, WebContentsView } from 'electron'
import { spawn } from 'node:child_process'
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const children = new Set()
const directories = new Set()
let failed = false

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(condition, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await delay(50)
  }
  throw new Error('condition_timeout')
}

async function startDsh(home, port) {
  const logPath = join(home, 'startup.log')
  const output = createWriteStream(logPath)
  const child = spawn('dsh', ['--profile', 'web', '--no-open', '--port', String(port)], {
    env: { ...process.env, DSH_HOME: home, DEEPSEEK_API_KEY: 'dummy' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.add(child)
  child.stdout.pipe(output)
  child.stderr.pipe(output)
  let token = ''
  await waitFor(() => {
    try {
      token = /token=([A-Za-z0-9_-]+)/u.exec(readFileSync(logPath, 'utf8'))?.[1] ?? ''
      return token !== ''
    } catch {
      return false
    }
  })
  return { origin: `http://127.0.0.1:${port}`, token }
}

async function tokenLogin(origin, token) {
  const response = await fetch(`${origin}/?token=${token}`, { redirect: 'manual' })
  if (response.status !== 303) throw new Error(`token_login_failed_${response.status}`)
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  if (cookie === undefined) throw new Error('cookie_missing')
  return cookie
}

async function loadView(partition, origin, token) {
  const view = new WebContentsView({
    webPreferences: {
      partition,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      devTools: false,
      navigateOnDragDrop: false,
    },
  })
  await view.webContents.loadURL(`${origin}/?token=${token}`)
  return view
}

async function cleanup() {
  for (const child of children) child.kill('SIGTERM')
  for (const directory of directories) rmSync(directory, { recursive: true, force: true })
}

app.whenReady().then(async () => {
  const window = new BaseWindow({ show: false })
  try {
    const aHome = mkdtempSync(join(tmpdir(), 'dshc-webview-a-'))
    const bHome = mkdtempSync(join(tmpdir(), 'dshc-webview-b-'))
    directories.add(aHome)
    directories.add(bHome)
    const a = await startDsh(aHome, 37_000 + Math.floor(Math.random() * 500))
    const b = await startDsh(bHome, 37_500 + Math.floor(Math.random() * 500))
    const viewA = await loadView('persist:dshc-acceptance-a', a.origin, a.token)
    const viewB = await loadView('persist:dshc-acceptance-b', b.origin, b.token)
    window.contentView.addChildView(viewA)
    window.contentView.addChildView(viewB)

    await viewA.webContents.executeJavaScript("localStorage.setItem('dsh-p0-marker', 'A')")
    await viewB.webContents.executeJavaScript("localStorage.setItem('dsh-p0-marker', 'B')")
    const markerA = await viewA.webContents.executeJavaScript("localStorage.getItem('dsh-p0-marker')")
    const markerB = await viewB.webContents.executeJavaScript("localStorage.getItem('dsh-p0-marker')")
    if (markerA !== 'A' || markerB !== 'B') throw new Error('partition_storage_mismatch')

    const [cookiesA, cookiesB] = await Promise.all([
      viewA.webContents.session.cookies.get({}),
      viewB.webContents.session.cookies.get({}),
    ])
    console.log('webview_state', JSON.stringify({ urlA: viewA.webContents.getURL(), urlB: viewB.webContents.getURL(), cookiesA: cookiesA.length, cookiesB: cookiesB.length }))
    if (cookiesA.length === 0 || cookiesB.length === 0) throw new Error('cookie_missing')
    const valuesA = new Set(cookiesA.map((cookie) => cookie.value))
    const valuesB = new Set(cookiesB.map((cookie) => cookie.value))
    if ([...valuesA].some((value) => valuesB.has(value))) throw new Error('cookie_shared')

    await viewA.webContents.session.clearStorageData()
    const markerAfterClear = await viewB.webContents.executeJavaScript("localStorage.getItem('dsh-p0-marker')")
    if (markerAfterClear !== 'B') throw new Error('clear_storage_crossed_instance')

    viewA.webContents.close({ waitForBeforeUnload: false })
    viewB.webContents.close({ waitForBeforeUnload: false })
    window.close()
    process.stdout.write(`${JSON.stringify({ type: 'real_dsh_webview_ok', partitionIsolation: true, cookieIsolation: true })}\n`)
  } catch (error) {
    failed = true
    process.stderr.write(`real_dsh_webview_failed: ${error instanceof Error ? error.message : 'unknown'}\n`)
  } finally {
    await cleanup()
    app.exit(failed ? 1 : 0)
  }
}).catch(async (error) => {
  process.stderr.write(`real_dsh_webview_start_failed: ${error instanceof Error ? error.message : 'unknown'}\n`)
  await cleanup()
  app.exit(1)
})
