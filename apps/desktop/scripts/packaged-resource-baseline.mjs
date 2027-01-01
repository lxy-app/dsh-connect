import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { launchPackagedCdp } from './packaged-cdp.mjs'

const defaultAppPath = existsSync('release/mac/DSH Connect.app') ? 'release/mac/DSH Connect.app' : 'release/mac-arm64/DSH Connect.app'
const appPath = resolve(process.env.DSHC_PACKAGED_APP_PATH ?? process.argv[2] ?? defaultAppPath)
const sampleMs = Number(process.env.DSHC_BASELINE_SAMPLE_MS ?? 30_000)
const settleMs = 5_000
const fixtureRoot = mkdtempSync('/tmp/dshc-res-')
const containerName = `dshc-baseline-${randomUUID().slice(0, 12)}`
const imageName = `dshc-sshd-baseline-${process.pid}`
let session
let containerStarted = false

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function command(executable, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], ...options })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.once('error', () => reject(new Error(`command_spawn_failed_${executable}`)))
    child.once('close', (code) => {
      if (code === 0) resolvePromise(Buffer.concat(stdout).toString('utf8'))
      else reject(new Error(`command_failed_${executable}_${code}`))
    })
  })
}

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await new Promise((resolvePromise) => server.once('listening', resolvePromise))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('baseline_port_missing')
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

function parseCpuSeconds(value) {
  const parts = value.split(':').map(Number)
  if (parts.some((part) => !Number.isFinite(part))) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return 0
}

async function allProcesses() {
  const output = await command('/bin/ps', ['-Ao', 'pid=,ppid=,stat=,rss=,time=,command='])
  const rows = []
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line)
    if (match === null) continue
    rows.push({
      pid: Number(match[1]), ppid: Number(match[2]), state: match[3], rssKb: Number(match[4]),
      cpuSeconds: parseCpuSeconds(match[5]), command: match[6],
    })
  }
  return rows
}

function processTree(rows, mainPid) {
  const ids = new Set([mainPid])
  let changed = true
  while (changed) {
    changed = false
    for (const row of rows) {
      if (!ids.has(row.pid) && ids.has(row.ppid)) {
        ids.add(row.pid)
        changed = true
      }
    }
  }
  return rows.filter((row) => ids.has(row.pid))
}

async function fdCounts(pids) {
  if (pids.length === 0) return new Map()
  const output = await command('/usr/sbin/lsof', ['-nP', '-p', pids.join(','), '-F', 'pf'])
  const counts = new Map()
  let current
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      current = Number(line.slice(1))
      counts.set(current, 0)
    } else if (current !== undefined && /^f\d+$/u.test(line)) {
      counts.set(current, (counts.get(current) ?? 0) + 1)
    }
  }
  return counts
}

function percentile(values, fraction) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))]
}

function distribution(values, scale = 1) {
  return {
    p50: percentile(values, 0.5) / scale,
    p95: percentile(values, 0.95) / scale,
    max: Math.max(0, ...values) / scale,
  }
}

async function sampleState(label) {
  await delay(settleMs)
  const samples = []
  const deadline = Date.now() + sampleMs
  while (Date.now() < deadline || samples.length < 2) {
    const rows = processTree(await allProcesses(), session.child.pid)
    const supervisor = rows.find((row) => row.command.includes('/Contents/Resources/ssh-supervisor'))
    const pids = [session.child.pid, ...(supervisor === undefined ? [] : [supervisor.pid])]
    const fds = await fdCounts(pids)
    samples.push({
      at: Date.now(),
      rssKb: rows.reduce((sum, row) => sum + row.rssKb, 0),
      cpuSeconds: rows.reduce((sum, row) => sum + row.cpuSeconds, 0),
      processCount: rows.length,
      mainFd: fds.get(session.child.pid) ?? 0,
      supervisorFd: supervisor === undefined ? 0 : fds.get(supervisor.pid) ?? 0,
      masters: rows.filter((row) => row.command.startsWith('/usr/bin/ssh') && !row.command.includes(' -W ')).length,
      channels: rows.filter((row) => row.command.startsWith('/usr/bin/ssh') && row.command.includes(' -W ')).length,
    })
    if (Date.now() >= deadline) break
    await delay(1_000)
  }
  const first = samples[0]
  const last = samples.at(-1)
  const elapsedSeconds = Math.max(0.001, (last.at - first.at) / 1000)
  return {
    label,
    sampleCount: samples.length,
    cpuPercent: Math.max(0, (last.cpuSeconds - first.cpuSeconds) / elapsedSeconds * 100),
    rssMb: distribution(samples.map((sample) => sample.rssKb), 1024),
    mainFd: distribution(samples.map((sample) => sample.mainFd)),
    supervisorFd: distribution(samples.map((sample) => sample.supervisorFd)),
    processCount: distribution(samples.map((sample) => sample.processCount)),
    masters: distribution(samples.map((sample) => sample.masters)),
    channels: distribution(samples.map((sample) => sample.channels)),
  }
}

async function saveProfile(displayName, hostPort, privateKeyPath) {
  const input = {
    displayName,
    ssh: {
      target: '127.0.0.1', user: 'dsh', port: hostPort,
      authMethod: 'private_key', privateKeyPath,
    },
    remote: { host: '127.0.0.1', port: 3080 },
    reconnect: { enabled: false, maxAttempts: 0 },
  }
  return session.evaluate(`window.dshcDesktop.saveProfile(${JSON.stringify(input)})`)
}

async function connectProfile(connectionId) {
  let lastStatus = ''
  let targetReported = false
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'connect_start' })}\n`)
  await session.evaluate(`window.__baselinePending = window.dshcDesktop.connect(${JSON.stringify(connectionId)}).catch(() => undefined); true`)
  await waitFor(async () => {
    const prompts = await session.evaluate('window.__baselinePrompts.splice(0)')
    for (const prompt of prompts) {
      if (prompt.kind !== 'host_key' || typeof prompt.fingerprint !== 'string' || !prompt.fingerprint.startsWith('SHA256:')) {
        throw new Error('baseline_unexpected_prompt')
      }
      await session.evaluate(`window.__baselineHostKeyResponse = window.dshcDesktop.respondHostKey(${JSON.stringify(prompt.connectionId)}, ${JSON.stringify(prompt.promptId)}, 'trust').catch(() => undefined); true`)
      process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'host_key_response_submitted' })}\n`)
    }
    const snapshots = await session.evaluate('window.dshcDesktop.listConnections()')
    const current = snapshots.find((item) => item.profile.connectionId === connectionId)
    if (current?.runtime.phase === 'error') throw new Error(`baseline_connection_${current.runtime.lastError?.code ?? 'failed'}`)
    const status = `${current?.runtime.phase ?? 'missing'}:${typeof current?.runtime.webContentsId === 'number' ? 'view' : 'no-view'}`
    if (status !== lastStatus) {
      lastStatus = status
      process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'connection_status', status })}\n`)
    }
    if (current?.runtime.phase === 'ready' && typeof current.runtime.webContentsId === 'number') return current
    if (current?.runtime.phase === 'ready' && !targetReported) {
      targetReported = true
      const targets = await session.targets()
      const summary = targets.map((target) => {
        let origin = 'invalid'
        try { origin = new URL(target.url).origin } catch { /* Static diagnostic only. */ }
        return { type: target.type, origin }
      })
      process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'target_summary', targets: summary })}\n`)
    }
    return undefined
  }, 45_000, 'baseline_connection_timeout')
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'connected' })}\n`)
  await session.evaluate(`window.dshcDesktop.setActiveView(${JSON.stringify(connectionId)}, {x:0,y:0,width:1000,height:700})`)
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'view_activated' })}\n`)
}

async function killMainAndVerify() {
  const rows = processTree(await allProcesses(), session.child.pid)
  const nativePids = rows.filter((row) =>
    row.command.includes('/Contents/Resources/ssh-supervisor') || row.command.startsWith('/usr/bin/ssh'),
  ).map((row) => row.pid)
  const snapshots = await session.evaluate('window.dshcDesktop.listConnections()')
  const controlPaths = snapshots.map((item) => item.runtime.tunnel?.controlPath).filter((path) => typeof path === 'string')
  if (nativePids.length < 2 || controlPaths.length !== 2) throw new Error('baseline_kill_prerequisite_missing')
  const started = Date.now()
  session.child.kill('SIGKILL')
  await session.exited
  await waitFor(async () => {
    const current = await allProcesses()
    const alive = current.some((row) => nativePids.includes(row.pid) && !row.state.startsWith('Z'))
    return !alive && controlPaths.every((path) => !existsSync(path)) ? true : undefined
  }, 5_000, 'packaged_main_kill_cleanup_timeout')
  return { cleanupMs: Date.now() - started, nativeProcessCount: nativePids.length, controlPathCount: controlPaths.length }
}

async function startFixture() {
  const privateKey = join(fixtureRoot, 'id_ed25519')
  await command('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', privateKey])
  const publicKey = readFileSync(`${privateKey}.pub`, 'utf8')
  await command('docker', ['build', '-t', imageName, 'test/fixtures/sshd'])
  const hostPort = await freePort()
  await command('docker', [
    'run', '-d', '--name', containerName,
    '-p', `127.0.0.1:${hostPort}:22`,
    '-e', 'DSH_TEST_PASSWORD=dsh-test-only-password',
    '-e', `DSH_TEST_AUTHORIZED_KEYS=${publicKey}`,
    imageName,
  ])
  containerStarted = true
  await waitFor(async () => {
    try {
      const output = await command('/usr/bin/ssh-keyscan', ['-T', '1', '-p', String(hostPort), '127.0.0.1'])
      return output.includes('ssh-') ? true : undefined
    } catch {
      return undefined
    }
  }, 30_000, 'baseline_sshd_start_timeout')
  return { hostPort, privateKey }
}

async function cleanup() {
  if (session !== undefined) {
    if (session.child.exitCode === null && session.child.signalCode === null) await session.close().catch(() => session.dispose())
    else session.dispose()
    session = undefined
  }
  if (containerStarted) await command('docker', ['rm', '-f', containerName]).catch(() => undefined)
  await command('docker', ['rmi', '-f', imageName]).catch(() => undefined)
  rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}

try {
  const { hostPort, privateKey } = await startFixture()
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'fixture_started' })}\n`)
  session = await launchPackagedCdp(appPath)
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'app_started' })}\n`)
  await session.evaluate('window.__baselinePrompts = []; window.dshcDesktop.onInteractionRequired((prompt) => window.__baselinePrompts.push(prompt)); true')
  const states = [await sampleState('0-ready-instances')]
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'sample_0_done' })}\n`)
  const first = await saveProfile('Baseline A', hostPort, privateKey)
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'profile_a_saved' })}\n`)
  await connectProfile(first.connectionId)
  states.push(await sampleState('1-ready-instance'))
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'sample_1_done' })}\n`)
  const second = await saveProfile('Baseline B', hostPort, privateKey)
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'profile_b_saved' })}\n`)
  await connectProfile(second.connectionId)
  await session.evaluate(`window.dshcDesktop.setActiveView(${JSON.stringify(first.connectionId)}, {x:0,y:0,width:1000,height:700})`)
  states.push(await sampleState('2-ready-instances'))
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'sample_2_done' })}\n`)
  const parentDeath = await killMainAndVerify()
  process.stdout.write(`${JSON.stringify({ type: 'baseline_stage', stage: 'parent_death_verified' })}\n`)
  session.dispose()
  session = undefined

  const asar = join(appPath, 'Contents', 'Resources', 'app.asar')
  const report = {
    schemaVersion: 1,
    harnessLevel: 'L2-final-signed-app-cdp',
    workload: 'real-pam-sshd-static-dsh-login-fixture',
    windowVisibility: 'shown; A active; B hidden by production view manager',
    osVersion: (await command('/usr/bin/sw_vers', ['-productVersion'])).trim(),
    architecture: process.arch,
    appAsarSha256: createHash('sha256').update(readFileSync(asar)).digest('hex'),
    sampleMs,
    settleMs,
    states,
    parentDeath,
    notarization: 'not-requested-by-user',
  }
  writeFileSync('release/resource-baseline.json', `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  process.stdout.write(`${JSON.stringify({ type: 'packaged_resource_baseline_ok', states, parentDeath })}\n`)
} finally {
  await cleanup()
}
