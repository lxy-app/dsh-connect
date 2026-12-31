import { spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { resolve } from 'node:path'

for (const [manifest, binary] of [
  ['native/ssh-supervisor/Cargo.toml', 'native/ssh-supervisor/target/release/ssh-supervisor'],
  ['native/ssh-askpass/Cargo.toml', 'native/ssh-askpass/target/release/ssh-askpass'],
]) {
  const result = spawnSync('cargo', ['build', '--release', '--manifest-path', manifest], { stdio: 'inherit' })
  if (result.error !== undefined || result.status !== 0) throw new Error(`native_build_failed_${manifest}`)
  const path = resolve(binary)
  if (!statSync(path).isFile()) throw new Error(`native_binary_missing_${binary}`)
  accessSync(path, constants.X_OK)
}
