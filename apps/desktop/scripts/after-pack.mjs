import { flipFuses, FuseVersion, getCurrentFuseWire } from '@electron/fuses'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { FUSE_SETTINGS, REQUIRED_FUSES } from './fuses.mjs'

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') throw new Error('only_macos_packaging_is_supported')
  const product = context.packager.appInfo.productFilename
  const appPath = join(context.appOutDir, `${product}.app`)
  const executable = join(appPath, 'Contents', 'MacOS', product)
  await flipFuses(executable, {
    version: FuseVersion.V1,
    strictlyRequireAllFuses: true,
    resetAdHocDarwinSignature: true,
    ...FUSE_SETTINGS,
  })
  const current = await getCurrentFuseWire(executable)
  for (const [fuse, expected] of Object.entries(REQUIRED_FUSES)) {
    if (current[fuse] !== expected) throw new Error(`fuse_verification_failed_${fuse}`)
  }
  const ats = spawnSync('/usr/libexec/PlistBuddy', [
    '-c', 'Set :NSAppTransportSecurity:NSAllowsArbitraryLoads false', join(appPath, 'Contents', 'Info.plist'),
  ], { stdio: 'inherit' })
  if (ats.error !== undefined || ats.status !== 0) throw new Error('ats_hardening_failed')
}
