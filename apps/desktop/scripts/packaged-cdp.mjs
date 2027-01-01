import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await new Promise((resolvePromise) => server.once('listening', resolvePromise))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('cdp_port_missing')
  await new Promise((resolvePromise) => server.close(resolvePromise))
  return address.port
}

async function waitFor(condition, timeoutMs, code) {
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
    socket.once('error', () => reject(new Error('cdp_websocket_failed')))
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
    if (message.error !== undefined) entry.reject(new Error('cdp_command_failed'))
    else entry.resolve(message.result)
  })
  return async (method, params = {}) => {
    const id = ++nextId
    const response = new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('cdp_command_timeout'))
      }, 20_000)
      pending.set(id, { resolve: resolvePromise, reject, timer })
    })
    socket.send(JSON.stringify({ id, method, params }))
    return response
  }
}

export async function launchPackagedCdp(appPath) {
  const app = resolve(appPath)
  const root = mkdtempSync('/tmp/dshc-cdp-')
  const home = join(root, 'home')
  const temporary = join(root, 'tmp')
  const userData = join(root, 'user-data')
  for (const directory of [home, temporary, userData]) mkdirSync(directory, { mode: 0o700 })
  const port = await freePort()
  const executable = join(app, 'Contents', 'MacOS', 'DSH Connect')
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temporary,
    DSH_SSH_SUPERVISOR_PATH: undefined,
    DSH_SSH_ASKPASS_PATH: undefined,
    DSHC_DESKTOP_SMOKE: undefined,
    ELECTRON_RUN_AS_NODE: undefined,
    NODE_OPTIONS: undefined,
  }
  const child = spawn(executable, [
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userData}`,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-65_536) })
  child.stdout.resume()
  let pageSocket
  let browserSocket
  try {
    const page = await waitFor(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('packaged_app_exited_before_cdp')
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`)
        const pages = await response.json()
        return pages.find((candidate) => candidate.type === 'page' && (candidate.url.startsWith('file:') || candidate.url.startsWith('dsh-shell:')))
      } catch {
        return undefined
      }
    }, 30_000, 'cdp_shell_page_timeout')
    pageSocket = await connectSocket(page.webSocketDebuggerUrl)
    const pageCommand = cdpClient(pageSocket)
    const evaluate = async (expression) => {
      const result = await pageCommand('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true, userGesture: true,
      })
      if (result.exceptionDetails !== undefined) {
        const description = result.exceptionDetails.exception?.description
        const normalized = typeof description === 'string' ? description.split('Error: ').at(-1) : undefined
        const code = normalized === undefined ? undefined : /^([a-z][a-z0-9_]+)/u.exec(normalized)?.[1]
        throw new Error(`cdp_evaluation_failed_${code ?? 'unknown'}`)
      }
      return result.result?.value
    }
    await waitFor(async () => {
      const bridge = await evaluate('typeof window.dshcDesktop')
      return bridge === 'object' ? bridge : undefined
    }, 15_000, 'cdp_shell_bridge_unavailable')
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
    browserSocket = await connectSocket(version.webSocketDebuggerUrl)
    const browserCommand = cdpClient(browserSocket)
    const targets = async () => {
      const result = await browserCommand('Target.getTargets')
      return result.targetInfos.map((target) => ({ type: target.type, url: target.url }))
    }
    const exited = new Promise((resolvePromise) => child.once('exit', (code, signal) => resolvePromise({ code, signal })))
    const dispose = () => {
      pageSocket.close()
      browserSocket.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
    const close = async () => {
      try {
        const request = browserCommand('Browser.close').catch(() => undefined)
        let result = await Promise.race([request, exited, delay(10_000).then(() => undefined)])
        if (result === undefined) {
          child.kill('SIGTERM')
          result = await Promise.race([exited, delay(2_000).then(() => undefined)])
        }
        if (result === undefined) child.kill('SIGKILL')
      } finally {
        dispose()
      }
    }
    return { child, root, home, temporary, userData, evaluate, targets, close, dispose, exited, stderr: () => stderr }
  } catch (error) {
    pageSocket?.close()
    browserSocket?.close()
    child.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    throw error
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const defaultAppPath = existsSync('release/mac/DSH Connect.app') ? 'release/mac/DSH Connect.app' : 'release/mac-arm64/DSH Connect.app'
  const appPath = process.argv[2] ?? process.env.DSHC_PACKAGED_APP_PATH ?? defaultAppPath
  const session = await launchPackagedCdp(appPath)
  try {
    const profiles = await session.evaluate('window.dshcDesktop.listConnections().then((items) => items.length)')
    process.stdout.write(`${JSON.stringify({ type: 'packaged_cdp_preflight_ok', profiles })}\n`)
  } finally {
    await session.close()
  }
}
