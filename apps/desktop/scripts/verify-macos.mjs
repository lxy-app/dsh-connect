import { getCurrentFuseWire } from '@electron/fuses'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { REQUIRED_FUSES } from './fuses.mjs'

const defaultAppPath = existsSync('release/mac/DSH Connect.app') ? 'release/mac/DSH Connect.app' : 'release/mac-arm64/DSH Connect.app'
const appPath = resolve(process.env.DSHC_PACKAGED_APP_PATH ?? process.argv[2] ?? defaultAppPath)
const product = 'DSH Connect'
const executable = join(appPath, 'Contents', 'MacOS', product)
const resources = join(appPath, 'Contents', 'Resources')
const helpers = ['ssh-supervisor', 'ssh-askpass'].map((name) => join(resources, name))
const requireNotarization = process.argv.includes('--notarized')

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`verification_command_failed_${command}_${args[0] ?? ''}`)
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

if (!existsSync(executable)) throw new Error('packaged_executable_missing')
run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath])
const appSignature = run('codesign', ['-dvvv', appPath])
if (!appSignature.includes('Authority=Developer ID Application:')) throw new Error('developer_id_signature_missing')
if (!/flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/u.test(appSignature)) throw new Error('hardened_runtime_missing')
const teamIdentifier = /^TeamIdentifier=(.+)$/mu.exec(appSignature)?.[1]
if (teamIdentifier === undefined || teamIdentifier === 'not set') throw new Error('team_identifier_missing')
const appArchitecture = run('lipo', ['-info', executable]).trim().split(/\s+/u).at(-1)

const fuses = await getCurrentFuseWire(executable)
for (const [fuse, expected] of Object.entries(REQUIRED_FUSES)) {
  if (fuses[fuse] !== expected) throw new Error(`fuse_verification_failed_${fuse}`)
}
if (!existsSync(join(resources, 'app.asar'))) throw new Error('app_asar_missing')
if (existsSync(join(resources, 'app'))) throw new Error('unpacked_app_directory_forbidden')

const bundleIconName = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIconFile', join(appPath, 'Contents', 'Info.plist')]).trim()
const iconFileName = bundleIconName.endsWith('.icns') ? bundleIconName : `${bundleIconName}.icns`
const iconDigest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
if (!existsSync(join(resources, iconFileName)) || iconDigest(join(resources, iconFileName)) !== iconDigest(resolve('build/icon.icns'))) {
  throw new Error('packaged_icon_mismatch')
}

for (const helper of helpers) {
  const stat = lstatSync(helper)
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o111) === 0) throw new Error(`helper_invalid_${helper}`)
  run('codesign', ['--verify', '--strict', '--verbose=2', helper])
  const signature = run('codesign', ['-dvvv', helper])
  if (!signature.includes('Authority=Developer ID Application:')) throw new Error(`helper_developer_id_missing_${helper}`)
  if (!/flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/u.test(signature)) throw new Error(`helper_hardened_runtime_missing_${helper}`)
  if (!signature.includes(`TeamIdentifier=${teamIdentifier}`)) throw new Error(`helper_team_mismatch_${helper}`)
  const helperArchitecture = run('lipo', ['-info', helper]).trim().split(/\s+/u).at(-1)
  if (helperArchitecture !== appArchitecture) throw new Error(`helper_architecture_mismatch_${helper}`)
  const entitlements = run('codesign', ['-d', '--entitlements', ':-', '--xml', helper])
  if (entitlements.includes('com.apple.security.cs.disable-library-validation') || entitlements.includes('get-task-allow')) {
    throw new Error(`library_validation_disabled_${helper}`)
  }
}

const appEntitlements = run('codesign', ['-d', '--entitlements', ':-', '--xml', appPath])
if (appEntitlements.includes('com.apple.security.cs.disable-library-validation') || appEntitlements.includes('get-task-allow')) {
  throw new Error('library_validation_disabled')
}
const arbitraryLoads = run('/usr/libexec/PlistBuddy', [
  '-c', 'Print :NSAppTransportSecurity:NSAllowsArbitraryLoads', join(appPath, 'Contents', 'Info.plist'),
]).trim()
if (arbitraryLoads !== 'false') throw new Error('ats_arbitrary_loads_enabled')
if (requireNotarization) {
  run('xcrun', ['stapler', 'validate', appPath])
  run('spctl', ['-a', '-vvv', '-t', 'exec', appPath])
}

process.stdout.write(`${JSON.stringify({
  type: 'macos_package_verified',
  appPath,
  developerId: true,
  teamIdentifier,
  architecture: appArchitecture,
  hardenedRuntime: true,
  fuses: true,
  helpers: helpers.length,
  notarized: requireNotarization,
})}\n`)
