import { execFileSync } from 'child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from '../utils/yaml'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoClashPartyRoot = path.resolve(__dirname, '../../..')
const realSubStoreBundle = path.join(repoClashPartyRoot, 'extra/files/sub-store.bundle.js')
const realMihomoSmart = path.join(repoClashPartyRoot, 'extra/sidecar/mihomo-smart')

const state = vi.hoisted(() => ({
  tempDir: '',
  appConfig: {
    useSubStore: true,
    subStoreAllowLan: true,
    subStoreToken: 'token_initial_1234567890abcdef1234567890abcdef',
    useCustomSubStore: false,
    customSubStoreUrl: '',
    useProxyInSubStore: false,
    subStoreBackendSyncCron: '',
    subStoreBackendDownloadCron: '',
    subStoreBackendUploadCron: ''
  } as Partial<IAppConfig>,
  profileItems: [] as IProfileItem[]
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '2.0.4',
    getPath: (name: string) => {
      if (name === 'temp') return os.tmpdir()
      if (name === 'exe') return process.execPath
      return state.tempDir
    },
    getAppPath: () => repoClashPartyRoot,
    setName: vi.fn(),
    setPath: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: () => []
  },
  net: undefined,
  session: undefined,
  dialog: {}
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: true }
}))

vi.mock('../config', () => ({
  getAppConfig: vi.fn(async () => ({ ...state.appConfig })),
  patchAppConfig: vi.fn(async (patch: Partial<IAppConfig>) => {
    state.appConfig = { ...state.appConfig, ...patch }
  }),
  ensureSubStoreToken: vi.fn(async () => {
    if (!state.appConfig.subStoreToken) {
      state.appConfig.subStoreToken = 'generated_token_abcdef1234567890abcdef123456'
    }
    return state.appConfig.subStoreToken
  }),
  generateSubStoreToken: vi.fn(() => 'rotated_token_99998888777766665555444433332222'),
  getControledMihomoConfig: vi.fn(async () => ({
    'mixed-port': 7890,
    port: 0,
    'socks-port': 0
  })),
  getProfileConfig: vi.fn(async () => ({
    current: state.profileItems[0]?.id,
    items: state.profileItems
  })),
  getProfile: vi.fn(async () => ({ proxies: [] }))
}))

vi.mock('../config/profile', () => ({
  getProfileConfig: vi.fn(async () => ({
    current: state.profileItems[0]?.id,
    items: state.profileItems
  })),
  getProfile: vi.fn(async () => ({ proxies: [] }))
}))

vi.mock('../gateway', () => ({
  gatewayGetConfig: vi.fn(async () => ({
    sniffbox_enable: false,
    proxy_cidr: '10.10.10.0/24'
  })),
  gatewayGetStatus: vi.fn(async () => ({
    active_ipv4: '10.10.10.254/24'
  }))
}))

vi.mock('../utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }),
  systemLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}))

describe('Sub-Store backend lifecycle, URL resolution, pure-node completion & Local Config integration', () => {
  beforeEach(() => {
    state.tempDir = mkdtempSync(path.join(os.tmpdir(), 'ppgw-substore-test-'))
    mkdirSync(path.join(state.tempDir, 'substore'), { recursive: true })
    mkdirSync(path.join(state.tempDir, 'sub-store-data'), { recursive: true })
    mkdirSync(path.join(state.tempDir, 'profiles'), { recursive: true })
    if (existsSync(realSubStoreBundle)) {
      copyFileSync(realSubStoreBundle, path.join(state.tempDir, 'substore', 'sub-store.bundle.js'))
    }
    state.appConfig = {
      useSubStore: true,
      subStoreAllowLan: true,
      subStoreToken: 'token_initial_1234567890abcdef1234567890abcdef',
      useCustomSubStore: false,
      customSubStoreUrl: '',
      useProxyInSubStore: false
    }
    state.profileItems = []
  })

  afterEach(async () => {
    const { stopSubStoreServer, stopSubStoreCron } = await import('./subStore')
    stopSubStoreCron()
    await stopSubStoreServer()
    if (state.tempDir) {
      rmSync(state.tempDir, { recursive: true, force: true })
    }
  })

  it('completes pure-node YAML with PROXY/AUTO/FINAL groups & rules and passes real mihomo-smart -t', async () => {
    const { completeStandalonePureProxiesYaml } = await import('./subStore')

    const pureNodesYaml = stringify({
      proxies: [
        {
          name: 'SG-Trojan-01',
          type: 'ss',
          server: '203.0.113.10',
          port: 8388,
          cipher: 'aes-128-gcm',
          password: 'secret-password'
        },
        {
          name: 'JP-SS-02',
          type: 'ss',
          server: '203.0.113.11',
          port: 8388,
          cipher: 'aes-128-gcm',
          password: 'secret-password'
        }
      ]
    })

    const completed = completeStandalonePureProxiesYaml(pureNodesYaml)
    const parsed = parse(completed) as Record<string, unknown>
    const groups = parsed['proxy-groups'] as Array<{ name: string; type: string; proxies: string[] }>
    const rules = parsed.rules as string[]

    expect(Array.isArray(groups)).toBe(true)
    expect(groups.map((g) => g.name)).toEqual(['PROXY', 'AUTO', 'FINAL'])
    expect(groups[0].proxies).toContain('SG-Trojan-01')
    expect(groups[0].proxies).toContain('JP-SS-02')
    expect(Array.isArray(rules)).toBe(true)
    expect(rules.some((r) => r.startsWith('MATCH,'))).toBe(true)

    // Existing full Clash config with its own proxy-groups must remain untouched
    const alreadyComplete = stringify({
      proxies: [{ name: 'N1', type: 'ss', server: '1.1.1.1', port: 443, cipher: 'aes-128-gcm', password: 'p' }],
      'proxy-groups': [{ name: 'CustomGroup', type: 'select', proxies: ['N1'] }],
      rules: ['MATCH,CustomGroup']
    })
    expect(completeStandalonePureProxiesYaml(alreadyComplete)).toBe(alreadyComplete)

    if (existsSync(realMihomoSmart)) {
      const checkDir = path.join(state.tempDir, 'mihomo-check')
      mkdirSync(checkDir, { recursive: true })
      const cfgPath = path.join(checkDir, 'config.yaml')
      // Use non-GEOIP rules in offline unit test directory so mihomo -t does not try to download GeoIP.mmdb
      const offlineValidDoc = parse(completed) as Record<string, unknown>
      offlineValidDoc.rules = [
        'DOMAIN-SUFFIX,local,DIRECT',
        'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
        'MATCH,FINAL'
      ]
      writeFileSync(cfgPath, stringify(offlineValidDoc), 'utf8')

      const output = execFileSync(realMihomoSmart, ['-d', checkDir, '-f', cfgPath, '-t'], {
        encoding: 'utf8'
      })
      expect(output).toContain('test is successful')
    }
  })

  it('spawns real sub-store.bundle.js, resolves dynamic URLs across token rotation, and feeds Local Config proxy-providers', async () => {
    if (!existsSync(realSubStoreBundle)) {
      return
    }

    // Start live Sub-Store backend and create an inline subscription via its real REST API
    const inlineSubContent = stringify({
      proxies: [
        {
          name: 'InlineNode-01',
          type: 'ss',
          server: '198.51.100.20',
          port: 8388,
          cipher: 'aes-128-gcm',
          password: 'inline-password'
        }
      ]
    })

    const {
      startSubStoreServer,
      getSubStoreStatus,
      resolveSubStoreProfileUrl,
      resetSubStoreToken,
      subStoreSubs
    } = await import('./subStore')

    await startSubStoreServer()
    const status = await getSubStoreStatus()
    expect(status.running).toBe(true)
    expect(status.backendPort).toBeTypeOf('number')
    expect(status.activeLanIp).toBe('10.10.10.254') // CIDR suffix stripped!

    const createRes = await fetch(
      `http://127.0.0.1:${status.backendPort}/${status.token}/api/subs`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'AirportInline',
          displayName: 'Airport Inline',
          source: 'local',
          content: inlineSubContent
        })
      }
    )
    expect(createRes.status).toBeGreaterThanOrEqual(200)
    expect(createRes.status).toBeLessThan(300)
    expect(existsSync(path.join(state.tempDir, 'sub-store-data', 'sub-store.json'))).toBe(true)

    const patchSettingsRes = await fetch(
      `http://127.0.0.1:${status.backendPort}/${status.token}/api/settings`,
      {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          Origin: 'http://192.168.1.100'
        },
        body: JSON.stringify({ appearanceSetting: { isSimpleMode: false } })
      }
    )
    expect(patchSettingsRes.status).toBe(200)

    // Verify subStoreSubs() lists the created subscription
    const subs = await subStoreSubs()
    expect(subs.some((s) => s.name === 'AirportInline')).toBe(true)

    // Verify resolveSubStoreProfileUrl resolves canonical paths & heals stale port/token URLs
    const resolvedSubUrl = await resolveSubStoreProfileUrl('/download/AirportInline', true)
    expect(resolvedSubUrl).toBe(
      `http://127.0.0.1:${status.backendPort}/${status.token}/download/AirportInline?target=ClashMeta`
    )

    const healedStaleUrl = await resolveSubStoreProfileUrl(
      'http://192.168.1.99:8080/sub-store-api/old_expired_token/download/collection/AllNodes',
      true
    )
    expect(healedStaleUrl).toBe(
      `http://127.0.0.1:${status.backendPort}/${status.token}/download/collection/AllNodes?target=ClashMeta`
    )

    const resolvedFileUrl = await resolveSubStoreProfileUrl('/api/file/MyFile', true)
    expect(resolvedFileUrl).toBe(
      `http://127.0.0.1:${status.backendPort}/${status.token}/api/file/MyFile`
    )

    // Fetch actual ClashMeta output from the live Sub-Store child process!
    const dlRes = await fetch(String(resolvedSubUrl))
    expect(dlRes.status).toBe(200)
    const dlYaml = await dlRes.text()
    expect(dlYaml).toContain('InlineNode-01')

    // Rotate token and verify Local Config resolveLocalDraft updates proxy-providers URL automatically
    const newToken = await resetSubStoreToken()
    const statusAfterRotate = await getSubStoreStatus()
    expect(statusAfterRotate.token).toBe(newToken)

    state.profileItems = [
      {
        id: 'substore-p1',
        name: 'Airport Inline',
        type: 'remote',
        url: '/download/AirportInline',
        substore: true
      }
    ]

    const { defaultLocalDraft } = await import('../../shared/local-config')
    const { resolveLocalDraft } = await import('../local/subscriptions')
    const { compileLocalConfig } = await import('../local/compiler')
    const draft = defaultLocalDraft()
    draft.sources = [
      {
        id: 'src-1',
        profileId: 'substore-p1',
        name: 'AirportInlineProvider',
        mode: 'http',
        url: '/download/AirportInline',
        prefix: '[Airport] ',
        interval: 3600,
        proxies: []
      }
    ]
    draft.modules['proxy-providers'] = stringify({
      ManualSubStoreProvider: {
        type: 'http',
        url: '/download/collection/ManualCol',
        interval: 3600
      }
    })

    const resolvedDraft = await resolveLocalDraft(draft)
    expect(resolvedDraft.sources[0].url).toBe(
      `http://127.0.0.1:${statusAfterRotate.backendPort}/${newToken}/download/AirportInline?target=ClashMeta`
    )
    const compiledPreview = compileLocalConfig(resolvedDraft)
    expect(compiledPreview.errors).toEqual([])
    const compiledConfig = parse(compiledPreview.yaml) as {
      'proxy-providers': Record<string, { url?: string }>
    }
    expect(compiledConfig['proxy-providers'].AirportInlineProvider.url).toBe(
      `http://127.0.0.1:${statusAfterRotate.backendPort}/${newToken}/download/AirportInline?target=ClashMeta`
    )
    expect(compiledConfig['proxy-providers'].ManualSubStoreProvider.url).toBe(
      `http://127.0.0.1:${statusAfterRotate.backendPort}/${newToken}/download/collection/ManualCol?target=ClashMeta`
    )
  }, 25000)

  it('includes sub-store-data in backup zip while excluding runtime substore bundle cache', async () => {
    writeFileSync(
      path.join(state.tempDir, 'sub-store-data', 'sub-store.json'),
      JSON.stringify({ subs: { TestSub: { name: 'TestSub' } } }),
      'utf8'
    )
    writeFileSync(path.join(state.tempDir, 'substore', 'dummy-runtime.js'), '// runtime', 'utf8')

    const { createBackupZip } = await import('./backup')
    const zip = createBackupZip()
    const entryNames = zip.getEntries().map((e) => e.entryName)

    expect(entryNames).toContain('sub-store-data/sub-store.json')
    expect(entryNames.some((n) => n.startsWith('substore/'))).toBe(false)
  })
})
