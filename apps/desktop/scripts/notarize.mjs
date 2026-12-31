import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function run(command, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise({ stdout, stderr })
      else reject(new Error(`notarization_command_failed_${command}_${code ?? signal}`))
    })
  })
}

function credentialArgs(env) {
  if (env.APPLE_NOTARY_KEYCHAIN_PROFILE) return ['--keychain-profile', env.APPLE_NOTARY_KEYCHAIN_PROFILE]
  if (env.APPLE_API_KEY && env.APPLE_API_ISSUER && env.APPLE_API_KEY_PATH) {
    return ['--key', env.APPLE_API_KEY_PATH, '--key-id', env.APPLE_API_KEY, '--issuer', env.APPLE_API_ISSUER]
  }
  if (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) {
    return ['--apple-id', env.APPLE_ID, '--password', env.APPLE_APP_SPECIFIC_PASSWORD, '--team-id', env.APPLE_TEAM_ID]
  }
  throw new Error('notarization_credentials_missing')
}

export async function notarizeApp(appPath, env = process.env) {
  const app = resolve(appPath)
  const temporary = mkdtempSync(join(tmpdir(), 'dsh-desktop-notary-'))
  const archive = join(temporary, 'app.zip')
  try {
    await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, archive])
    const { stdout } = await run('/usr/bin/xcrun', [
      'notarytool', 'submit', archive, '--wait', '--output-format', 'json', ...credentialArgs(env),
    ])
    let result
    try {
      result = JSON.parse(stdout)
    } catch {
      throw new Error('notarization_response_invalid')
    }
    const reportPath = join(dirname(app), 'notarization-result.json')
    writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
    if (result.status !== 'Accepted') throw new Error(`notarization_rejected_${result.status ?? 'unknown'}`)
    await run('/usr/bin/xcrun', ['stapler', 'staple', app])
    await run('/usr/bin/xcrun', ['stapler', 'validate', app])
    return { id: result.id, status: result.status, reportPath }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const appPath = process.argv[2]
  if (appPath === undefined) throw new Error('app_path_required')
  const result = await notarizeApp(appPath)
  process.stdout.write(`${JSON.stringify({ type: 'notarization_ok', ...result })}\n`)
}
