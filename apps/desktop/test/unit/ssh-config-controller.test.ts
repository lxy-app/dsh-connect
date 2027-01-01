import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SshConfigController } from '../../src/main/ssh/ssh-config-controller.js'
import { createConnectionProfile, type ConnectionProfileV1, type SaveProfileInput } from '../../src/shared/profile.js'

const directories = new Set<string>()
const firstId = '11111111-1111-4111-8111-111111111111'
const secondId = '22222222-2222-4222-8222-222222222222'

afterEach(async () => {
  await Promise.allSettled([...directories].map(async (path) => rm(path, { recursive: true, force: true })))
  directories.clear()
})

class FakeService {
  readonly profiles: ConnectionProfileV1[] = []
  readonly inputs: SaveProfileInput[] = []
  failOn = ''

  list(): Array<{ profile: ConnectionProfileV1 }> {
    return this.profiles.map((profile) => ({ profile }))
  }

  async upsertProfileFromInput(input: SaveProfileInput): Promise<ConnectionProfileV1> {
    if (input.displayName === this.failOn) throw new Error('profile_save_failed')
    this.inputs.push(input)
    const profile = createConnectionProfile(input, {
      connectionId: this.profiles.length === 0 ? firstId : secondId,
      now: '2026-12-31T00:00:00.000Z',
      allocateLocalPort: () => 43000 + this.profiles.length,
    })
    this.profiles.push(profile)
    return profile
  }
}

async function fixtureConfig(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-ssh-config-controller-'))
  directories.add(directory)
  const path = join(directory, 'config')
  await writeFile(path, 'Host good bad other\nHost *\n', { mode: 0o600 })
  return path
}

describe('SshConfigController', () => {
  it('selects a Main-owned file, preflights selected aliases and imports without freezing config defaults', async () => {
    const configPath = await fixtureConfig()
    const service = new FakeService()
    const controller = new SshConfigController(service, async (alias) => {
      if (alias === 'bad') throw new Error('ssh_option_unsupported')
      return {
        hostname: `${alias}.example.com`, port: 2222, user: 'local-default-user',
        hostKeyAlgorithms: [], identityFiles: ['~/.ssh/id_rsa'],
      }
    })
    const selection = await controller.select(configPath)
    const preview = await controller.preview(selection.selectionToken, ['good', 'bad'])
    expect(preview.items).toEqual([
      expect.objectContaining({ alias: 'good', supported: true, user: 'local-default-user', addressDuplicate: false }),
      expect.objectContaining({ alias: 'bad', supported: false, reasonCode: 'ssh_option_unsupported' }),
    ])

    const results = await controller.import(preview.previewToken, [
      { alias: 'good', displayName: '开发环境', sshPort: 2222, remotePort: 3080 },
    ])
    expect(results).toEqual([{ alias: 'good', connectionId: firstId, ok: true }])
    expect(service.inputs[0]?.ssh).toEqual({
      target: 'good', port: 2222, configPath, authMethod: 'agent',
    })
    expect(service.inputs[0]?.ssh).not.toHaveProperty('user')
    expect(service.inputs[0]?.ssh).not.toHaveProperty('privateKeyPath')
    await expect(controller.import(preview.previewToken, [
      { alias: 'good', displayName: '重复导入', sshPort: 2222, remotePort: 3080 },
    ])).rejects.toThrow('ssh_config_preview_expired')
  })

  it('marks duplicate addresses without blocking explicit import', async () => {
    const configPath = await fixtureConfig()
    const service = new FakeService()
    service.profiles.push(createConnectionProfile({
      displayName: '已有实例', ssh: { target: 'good', port: 2222 }, remote: { port: 3080 },
    }, { connectionId: firstId, now: '2026-12-31T00:00:00.000Z', allocateLocalPort: () => 43000 }))
    const controller = new SshConfigController(service, async (alias) => ({
      hostname: `${alias}.example.com`, port: 2222, hostKeyAlgorithms: [], identityFiles: [],
    }))
    const selection = await controller.select(configPath)
    const preview = await controller.preview(selection.selectionToken, ['good'])
    expect(preview.items[0]?.addressDuplicate).toBe(true)
  })

  it('passes a supported single ProxyJump through the preview DTO', async () => {
    const configPath = await fixtureConfig()
    const service = new FakeService()
    const controller = new SshConfigController(service, async (alias) => ({
      hostname: `${alias}.example.com`, port: 22, proxyJump: 'bastion-alias',
      hostKeyAlgorithms: [], identityFiles: [],
    }))
    const selection = await controller.select(configPath)
    const preview = await controller.preview(selection.selectionToken, ['good'])
    expect(preview.items[0]?.proxyJump).toBe('bastion-alias')
  })

  it('rejects aliases outside the selected listing and unsupported imports', async () => {
    const configPath = await fixtureConfig()
    const controller = new SshConfigController(new FakeService(), async () => {
      throw new Error('ssh_option_unsupported')
    })
    const selection = await controller.select(configPath)
    await expect(controller.preview(selection.selectionToken, ['not-listed'])).rejects.toThrow('profile_invalid')
    const preview = await controller.preview(selection.selectionToken, ['bad'])
    await expect(controller.import(preview.previewToken, [
      { alias: 'bad', displayName: '不允许', sshPort: 22, remotePort: 3080 },
    ])).rejects.toThrow('profile_invalid')
  })

  it('keeps previewToken valid after validation rejection or partial failure and never re-imports succeeded aliases', async () => {
    const configPath = await fixtureConfig()
    const service = new FakeService()
    service.failOn = '失败项'
    const controller = new SshConfigController(service, async (alias) => ({
      hostname: `${alias}.example.com`, port: 22, hostKeyAlgorithms: [], identityFiles: [],
    }))
    const selection = await controller.select(configPath)
    const preview = await controller.preview(selection.selectionToken, ['good', 'other'])

    await expect(controller.import(preview.previewToken, [
      { alias: 'not-previewed', displayName: '越界', sshPort: 22, remotePort: 3080 },
    ])).rejects.toThrow('profile_invalid')
    await expect(controller.import(preview.previewToken, [])).rejects.toThrow('profile_invalid')

    const first = await controller.import(preview.previewToken, [
      { alias: 'good', displayName: '成功项', sshPort: 22, remotePort: 3080 },
      { alias: 'other', displayName: '失败项', sshPort: 22, remotePort: 3080 },
    ])
    expect(first.map((item) => item.ok)).toEqual([true, false])
    expect(service.inputs).toHaveLength(1)

    service.failOn = ''
    const second = await controller.import(preview.previewToken, [
      { alias: 'good', displayName: '成功项', sshPort: 22, remotePort: 3080 },
      { alias: 'other', displayName: '修复后的项', sshPort: 2222, remotePort: 3081 },
    ])
    expect(second.every((item) => item.ok)).toBe(true)
    expect(second[0]?.connectionId).toBe(first[0]?.connectionId)
    expect(service.inputs).toHaveLength(2)
    expect(service.inputs[1]?.ssh.port).toBe(2222)

    await expect(controller.import(preview.previewToken, [
      { alias: 'good', displayName: '第三次', sshPort: 22, remotePort: 3080 },
    ])).rejects.toThrow('ssh_config_preview_expired')
  })

  it('returns per-item save results instead of hiding partial failures', async () => {
    const configPath = await fixtureConfig()
    const service = new FakeService()
    service.failOn = '失败项'
    const controller = new SshConfigController(service, async (alias) => ({
      hostname: `${alias}.example.com`, port: 22, hostKeyAlgorithms: [], identityFiles: [],
    }))
    const selection = await controller.select(configPath)
    const preview = await controller.preview(selection.selectionToken, ['good', 'other'])
    const results = await controller.import(preview.previewToken, [
      { alias: 'good', displayName: '成功项', sshPort: 22, remotePort: 3080 },
      { alias: 'other', displayName: '失败项', sshPort: 22, remotePort: 3080 },
    ])
    expect(results).toEqual([
      { alias: 'good', connectionId: firstId, ok: true },
      { alias: 'other', ok: false, errorCode: 'profile_save_failed' },
    ])
  })
})
