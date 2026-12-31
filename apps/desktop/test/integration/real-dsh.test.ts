import { randomBytes, randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ENABLED = process.env.DSHC_TEST_REAL_DSH === '1'
const children = new Set<ChildProcess>()
const tempDirs = new Set<string>()
const modelUrl = { current: '' }

interface DshInstance {
  origin: string
  token: string
  home: string
  process: ChildProcess
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await delay(50)
  }
  throw new Error('condition_timeout')
}

function track(child: ChildProcess): void {
  children.add(child)
}

function makeTempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.add(directory)
  return directory
}

async function startMessagesFixture(): Promise<void> {
  const fixturePath = fileURLToPath(new URL('../fixtures/messages/server.mjs', import.meta.url))
  const child = spawn(process.execPath, [fixturePath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  track(child)
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
    if (output.includes('\n')) {
      const line = output.trim().split('\n')[0]
      if (line === undefined) return
      const parsed = JSON.parse(line) as { baseUrl: string }
      modelUrl.current = parsed.baseUrl
    }
  })
  await waitFor(() => modelUrl.current !== '')
}

async function startDsh(home: string, port: number): Promise<DshInstance> {
  const logPath = join(home, 'startup.log')
  const output = createWriteStream(logPath)
  const child = spawn('dsh', ['--profile', 'web', '--no-open', '--port', String(port)], {
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_BASE_URL: modelUrl.current,
      DEEPSEEK_API_KEY: 'dummy',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  track(child)
  child.stdout.pipe(output)
  child.stderr.pipe(output)
  const origin = `http://127.0.0.1:${port}`
  let token = ''
  await waitFor(() => {
    try {
      const text = readFileSync(logPath, 'utf8')
      token = /token=([A-Za-z0-9_-]+)/u.exec(text)?.[1] ?? ''
      return token !== ''
    } catch {
      return false
    }
  })
  return { origin, token, home, process: child }
}

async function tokenLogin(origin: string, token: string): Promise<string> {
  const response = await fetch(`${origin}/?token=${token}`, { redirect: 'manual' })
  if (response.status !== 303) throw new Error(`token_login_failed_${response.status}`)
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  if (cookie === undefined) throw new Error('cookie_missing')
  return cookie
}

async function rpc<T = any>(origin: string, cookie: string, method: string, args: unknown): Promise<T> {
  const response = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
  })
  const body = await response.json() as any
  if (body.result?.ok !== true) {
    throw new Error(`${method}:${body.result?.error?.code ?? response.status}:${body.result?.error?.message ?? 'failed'}`)
  }
  return body.result.value as T
}

async function sessionList(origin: string, cookie: string): Promise<any> {
  return rpc(origin, cookie, 'session/list', { _request: {} })
}

async function currentDeviceId(origin: string, cookie: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const current = await rpc(origin, cookie, 'deviceHub/list', {})
    const id = current.currentDeviceId as string | null
    if (id !== null) return id
    await delay(50)
  }
  throw new Error('device_id_missing')
}

async function openPresence(origin: string, cookie: string): Promise<WebSocket> {
  const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/api/remote.mux`, { headers: { cookie } })
  await new Promise<void>((resolve) => ws.once('open', resolve))
  const ready = new Promise<void>((resolve) => {
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString())
      if (frame.type === 'item' && frame.value?.hostId !== undefined) resolve()
    })
  })
  ws.send(JSON.stringify({ type: 'open', streamId: randomUUID(), endpoint: 'deviceHub/presence', payload: { args: {} } }))
  await ready
  await rpc(origin, cookie, 'deviceHub/reportBrowserDetails', {
    details: { platform: 'macOS', platformVersion: '14', browser: { name: 'Chrome', version: '45.8.2' } },
  })
  await rpc(origin, cookie, 'deviceHub/reportRecognition', { source: 'browser-profile', evidence: randomUUID() })
  return ws
}

beforeAll(async () => {
  if (!ENABLED) return
  await startMessagesFixture()
}, 60_000)

afterAll(async () => {
  for (const child of children) child.kill('SIGTERM')
  await Promise.allSettled([...children].map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
  }))
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true })
}, 30_000)

describe.skipIf(!ENABLED)('real DSH dual-instance acceptance', () => {
  it('completes Token login, streamed turn, upload receipt and binary file read', async () => {
    const home = makeTempDir('dshc-real-dsh-a-')
    const instance = await startDsh(home, 34_000 + Math.floor(Math.random() * 1_000))
    const cookie = await tokenLogin(instance.origin, instance.token)
    const session = await rpc(instance.origin, cookie, 'session/create', {
      request: { cwd: join(home, 'workspace') },
    })
    const sessionId = session.sessionId as string
    const ws = new WebSocket(`${instance.origin.replace('http:', 'ws:')}/api/remote.mux`, { headers: { cookie } })
    const frameTypes = new Set<string>()
    let turnEnded = false
    const turnDone = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('stream_turn_timeout')), 45_000)
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString())
        if (frame.type === 'error') {
          clearTimeout(timer)
          reject(new Error(JSON.stringify(frame.error ?? { code: 'stream_failed' })))
          return
        }
        if (frame.type !== 'item') return
        const value = frame.value
        frameTypes.add(value.type)
        if (value.type === 'event' && value.event?.type === 'turn/end') {
          turnEnded = true
          clearTimeout(timer)
          ws.close()
          resolve()
        }
      })
      ws.on('error', reject)
    })
    await new Promise<void>((resolve) => ws.once('open', resolve))
    ws.send(JSON.stringify({
      type: 'open', streamId: randomUUID(), endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId }, assistantStream: true } } },
    }))
    await rpc(instance.origin, cookie, 'session/prompt', {
      request: {
        requestId: randomUUID(), sessionId, mode: 'queue',
        content: [{ type: 'text', text: 'Reply with DSH fixture reply' }], clientTimeZone: 'Asia/Shanghai',
      },
    })
    await turnDone
    expect(turnEnded).toBe(true)
    expect(frameTypes.has('snapshot')).toBe(true)
    expect(frameTypes.has('assistant-stream')).toBe(true)
    expect(frameTypes.has('event')).toBe(true)

    const upload = await fetch(`${instance.origin}/api/session/uploadFileBinary?sessionId=${sessionId}&name=fixture.txt`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', cookie }, body: 'fixture upload body',
    })
    const receipt = await upload.json() as any
    expect(receipt.ok).toBe(true)
    const accepted = await rpc(instance.origin, cookie, 'session/prompt', {
      request: {
        requestId: randomUUID(), sessionId, mode: 'queue',
        content: [{ type: 'file', receiptId: receipt.value.receiptId }, { type: 'text', text: 'Use uploaded fixture' }],
        clientTimeZone: 'Asia/Shanghai',
      },
    })
    expect(accepted.accepted).toBe(true)

    const filePath = join(home, 'workspace', 'fixture.txt')
    writeFileSync(filePath, 'fixture-file-content\n', 'utf8')
    const response = await fetch(`${instance.origin}/api/workspaceFiles/readBytes`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        type: 'client-request', rpcId: randomUUID(), method: 'workspaceFiles/readBytes',
        payload: { args: { workspaceFileScopeId: sessionId, location: { path: filePath }, options: {} } },
      }),
    })
    const form = await response.formData()
    const binary = form.get('bytes-0')
    if (binary === null) throw new Error('binary_response_missing')
    const text = typeof binary === 'string' ? binary : await binary.text()
    expect(text).toBe('fixture-file-content\n')
  }, 120_000)

  it('completes same-host pairing with an independent remote Cookie', async () => {
    const home = makeTempDir('dshc-real-dsh-b-')
    const instance = await startDsh(home, 35_000 + Math.floor(Math.random() * 1_000))
    const ownerCookie = await tokenLogin(instance.origin, instance.token)
    const credential = { id: randomUUID(), secret: randomBytes(32).toString('base64url') }
    const created = await fetch(`${instance.origin}/pairing/request`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credential),
    })
    const ticket = await created.json() as any
    const decision = await rpc(instance.origin, ownerCookie, 'remoteConnection/decidePairing', { id: ticket.id, decision: 'allow' })
    expect(decision).toBe('approved')
    let remoteCookie = ''
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await fetch(`${instance.origin}/pairing/status`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credential),
      })
      if (response.status === 200) {
        remoteCookie = response.headers.get('set-cookie')?.split(';')[0] ?? ''
        break
      }
      await delay(250)
    }
    expect(remoteCookie.startsWith('dsh-remote-')).toBe(true)
    const sessions = await sessionList(instance.origin, remoteCookie)
    expect(Array.isArray(sessions.items)).toBe(true)
  }, 120_000)

  it('keeps independent browser logins and revokes only the selected login', async () => {
    const home = makeTempDir('dshc-real-dsh-a-')
    const instance = await startDsh(home, 36_000 + Math.floor(Math.random() * 1_000))
    const first = await tokenLogin(instance.origin, instance.token)
    const second = await tokenLogin(instance.origin, instance.token)
    const other = await tokenLogin(instance.origin, instance.token)
    const firstPresence = await openPresence(instance.origin, first)
    const secondPresence = await openPresence(instance.origin, second)
    const otherPresence = await openPresence(instance.origin, other)
    const firstId = await currentDeviceId(instance.origin, first)
    const secondId = await currentDeviceId(instance.origin, second)
    const otherId = await currentDeviceId(instance.origin, other)
    expect(new Set([firstId, secondId, otherId]).size).toBe(3)
    expect((await sessionList(instance.origin, first)).items).toBeDefined()
    expect((await sessionList(instance.origin, second)).items).toBeDefined()
    expect((await sessionList(instance.origin, other)).items).toBeDefined()

    await rpc(instance.origin, second, 'deviceHub/requestLogout', { deviceId: firstId })
    const firstResponse = await fetch(`${instance.origin}/api/session/list`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: first },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'session/list', payload: { args: { _request: {} } } }),
    })
    expect(firstResponse.status).toBe(401)
    expect((await sessionList(instance.origin, second)).items).toBeDefined()
    expect((await sessionList(instance.origin, other)).items).toBeDefined()
    firstPresence.close()
    secondPresence.close()
    otherPresence.close()
  }, 120_000)
})
