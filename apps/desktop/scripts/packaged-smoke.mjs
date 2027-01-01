import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const defaultAppPath = existsSync('release/mac/DSH Connect.app') ? 'release/mac/DSH Connect.app' : 'release/mac-arm64/DSH Connect.app'
const appPath = resolve(process.env.DSHC_PACKAGED_APP_PATH ?? process.argv[2] ?? defaultAppPath)
const executable = join(appPath, 'Contents', 'MacOS', 'DSH Connect')
const userData = mkdtempSync(join(tmpdir(), 'dsh-desktop-packaged-smoke-'))
const child = spawn(executable, [], {
  env: { ...process.env, DSHC_DESKTOP_SMOKE: '1', DSHC_DESKTOP_USER_DATA: userData },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
let errors = ''
child.stdout.on('data', (chunk) => { output += chunk.toString('utf8') })
child.stderr.on('data', (chunk) => { errors += chunk.toString('utf8') })
const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
const exit = await new Promise((resolvePromise) => child.once('exit', (code, signal) => resolvePromise({ code, signal })))
clearTimeout(timer)
rmSync(userData, { recursive: true, force: true })
if (exit.code !== 0 || !output.includes('"type":"desktop_smoke_ok"') || !output.includes('"stage":"native_resources_verified"') || !output.includes('"stage":"shell_bridge_verified"') || !output.includes('"rendererExists":true') || !output.includes('"preloadExists":true')) {
  process.stderr.write(output)
  process.stderr.write(errors)
  throw new Error(`packaged_smoke_failed_${exit.code ?? exit.signal}`)
}
process.stdout.write(`${JSON.stringify({ type: 'packaged_smoke_ok', nativeResources: true, sandbox: true })}\n`)
