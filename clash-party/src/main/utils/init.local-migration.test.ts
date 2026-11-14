import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import yaml from 'yaml'

let dataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => dataDir,
    getPathSync: () => dataDir,
    getVersion: () => '0.0.0-test',
    isPackaged: true,
    setName: () => {},
    setPath: () => {},
    on: () => {}
  },
  dialog: { showSaveDialog: vi.fn() },
  BrowserWindow: class {
    static getAllWindows(): unknown[] {
      return []
    }
  },
  net: { fetch: vi.fn() }
}))

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

vi.mock('sysproxy-rs', () => ({
  triggerAutoProxy: vi.fn(),
  triggerManualProxy: vi.fn()
}))

vi.mock('../resolve/server', () => ({
  startPacServer: vi.fn()
}))

vi.mock('../sys/sysproxy', () => ({ triggerSysProxy: vi.fn() }))
vi.mock('../sys/ssid', () => ({ startSSIDCheck: vi.fn() }))
vi.mock('../sys/resume', () => ({ initResumeRecovery: vi.fn() }))

vi.mock('../traffic/recorder', () => ({ recordTrafficUsage: vi.fn() }))

vi.mock('../core/manager', () => ({
  checkProfileConfig: vi.fn(),
  checkProfile: vi.fn(),
  restartCore: vi.fn(),
  hasCoreProcess: () => false
}))

function seedLegacyData(): void {
  writeFileSync(
    path.join(dataDir, 'config.yaml'),
    yaml.stringify({ core: 'mihomo', modeSelected: true, operationMode: 'simple' })
  )
  writeFileSync(
    path.join(dataDir, 'profile.yaml'),
    yaml.stringify({
      items: [
        {
          id: 'sub-a',
          type: 'local',
          name: '机场A',
          interval: 0,
          override: [],
          useProxy: false,
          allowFixedInterval: false,
          autoUpdate: false,
          updated: 1
        }
      ]
    })
  )
  writeFileSync(
    path.join(dataDir, 'profiles', 'sub-a.yaml'),
    yaml.stringify({ proxies: [{ name: 'n1', type: 'ss', server: '127.0.0.1', port: 8388 }] })
  )
  const draft = {
    sources: [
      {
        id: 'profile-sub-a',
        name: '机场A',
        mode: 'extract',
        prefix: '[机场A] ',
        interval: 0,
        proxies: [],
        profileId: 'sub-a'
      }
    ],
    modules: {
      general: 'mixed-port: 7890\nmode: rule\n',
      proxies: '[]\n',
      'proxy-providers': '{}\n',
      'proxy-groups': '- name: PROXY\n  type: select\n  proxies: [DIRECT]\n',
      rules: '- MATCH,PROXY\n',
      'rule-providers': '{}\n',
      'sub-rules': '{}\n',
      dns: 'enable: false\n',
      hosts: '{}\n',
      tun: 'enable: false\n',
      sniffer: 'enable: false\n'
    },
    preserved: {},
    moduleOrder: []
  }
  writeFileSync(
    path.join(dataDir, 'simple-config.yaml'),
    yaml.stringify({ version: 2, revision: 7, draft, published: draft })
  )
}

describe('local migration', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'clash-party-migration-'))
    mkdirSync(path.join(dataDir, 'profiles'), { recursive: true })
    vi.resetModules()
  })

  it('migrates legacy simple-mode data into a local profile', async () => {
    seedLegacyData()
    const { initBasic } = await import('./init')
    await initBasic()

    const profileConfig = yaml.parse(readFileSync(path.join(dataDir, 'profile.yaml'), 'utf-8'))
    const local = profileConfig.items.find((item: { id?: string }) => item.id === 'local')
    expect(local).toBeDefined()
    expect(local.id).toBe('local')
    expect(profileConfig.current).toBe('local')

    expect(existsSync(path.join(dataDir, 'profiles', 'local.yaml'))).toBe(true)
    expect(existsSync(path.join(dataDir, 'local-config.yaml'))).toBe(false)
    expect(existsSync(path.join(dataDir, 'simple-config.yaml'))).toBe(false)

    const appConfig = yaml.parse(readFileSync(path.join(dataDir, 'config.yaml'), 'utf-8'))
    expect(appConfig.operationMode).toBeUndefined()
    expect(appConfig.modeSelected).toBeUndefined()
  }, 15000)

  it('heals a local profile that lost its name', async () => {
    writeFileSync(path.join(dataDir, 'config.yaml'), yaml.stringify({ core: 'mihomo' }))
    writeFileSync(
      path.join(dataDir, 'profile.yaml'),
      yaml.stringify({
        current: 'simple-mode',
        items: [{ id: 'simple-mode', type: 'local', updated: 1 }]
      })
    )
    const { initBasic } = await import('./init')
    await initBasic()
    const profileConfig = yaml.parse(readFileSync(path.join(dataDir, 'profile.yaml'), 'utf-8'))
    const local = profileConfig.items.find((item: { id?: string }) => item.id === 'local')
    expect(local.name).toBeTruthy()
  })

  it('provisions the default example profile on a fresh standard install', async () => {
    const { initBasic } = await import('./init')
    await initBasic()
    const profileConfig = yaml.parse(readFileSync(path.join(dataDir, 'profile.yaml'), 'utf-8'))
    expect(profileConfig.items.some((item: { id?: string }) => item.id === 'local')).toBe(false)
    expect(profileConfig.items.some((item: { id?: string }) => item.id === 'default')).toBe(true)
    expect(profileConfig.current).toBe('default')

    const defaultProfileYaml = yaml.parse(
      readFileSync(path.join(dataDir, 'profiles', 'default.yaml'), 'utf-8')
    )
    expect(Array.isArray(defaultProfileYaml['proxy-groups'])).toBe(true)
    expect(defaultProfileYaml['proxy-groups'].length).toBeGreaterThan(0)
    expect(Array.isArray(defaultProfileYaml.rules)).toBe(true)
    expect(defaultProfileYaml.rules).toContain('MATCH,FINAL')
  })
})
