import { execFileSync } from 'child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_GATEWAY_CONFIG, type IGatewayConfig } from '../../shared/gateway'
import { parse } from '../utils/yaml'

const state = vi.hoisted(() => ({
  dataDir: '',
  callOrder: [] as string[]
}))

const mocks = vi.hoisted(() => ({
  getAppConfig: vi.fn(),
  getProfileConfig: vi.fn(),
  getProfileItem: vi.fn(),
  getProfile: vi.fn(),
  getControledMihomoConfig: vi.fn(),
  getOverrideConfig: vi.fn(),
  getOverrideItem: vi.fn(),
  getOverride: vi.fn(),
  compileLocalRuntime: vi.fn(),
  hasCoreProcess: vi.fn(),
  restartCore: vi.fn(),
  startCore: vi.fn(),
  stopCore: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: (name: string): string => {
      if (name === 'home') return state.dataDir
      if (name === 'temp') return os.tmpdir()
      if (name === 'exe') return process.execPath
      return state.dataDir
    },
    getAppPath: (): string => state.dataDir,
    setName: vi.fn(),
    setPath: vi.fn()
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

vi.mock('../config', () => ({
  getAppConfig: mocks.getAppConfig,
  getProfileConfig: mocks.getProfileConfig,
  getProfileItem: mocks.getProfileItem,
  getProfile: mocks.getProfile,
  getControledMihomoConfig: mocks.getControledMihomoConfig,
  getOverrideConfig: mocks.getOverrideConfig,
  getOverrideItem: mocks.getOverrideItem,
  getOverride: mocks.getOverride
}))

vi.mock('../local/service', () => ({
  compileLocalRuntime: mocks.compileLocalRuntime
}))

vi.mock('../core/manager', () => ({
  hasCoreProcess: mocks.hasCoreProcess,
  restartCore: mocks.restartCore,
  startCore: mocks.startCore,
  stopCore: mocks.stopCore
}))

vi.mock('../traffic/database', () => ({
  closeTrafficUsageDatabase: vi.fn()
}))

const SAVED_ENV_KEYS = [
  'PPGW_DOCKER',
  'PPGW_DATA_DIR',
  'PPGW_FALLBACK_DIR',
  'PPGW_AGENT_SOCK',
  'PPGW_TESSERA_CONFIG'
] as const

const REPO_FILES_DIR = path.resolve(__dirname, '../../../extra/files')
const REPO_SIDECAR_DIR = path.resolve(__dirname, '../../../extra/sidecar')

function validateWithMihomoCores(cfgPath: string, workDir: string): void {
  mkdirSync(workDir, { recursive: true })
  if (existsSync(REPO_FILES_DIR)) {
    for (const entry of readdirSync(REPO_FILES_DIR)) {
      const target = path.join(REPO_FILES_DIR, entry)
      const linkPath = path.join(workDir, entry)
      if (!existsSync(linkPath)) {
        symlinkSync(target, linkPath)
      }
    }
  }
  for (const binName of ['mihomo-smart', 'mihomo', 'mihomo-alpha']) {
    const binPath = path.join(REPO_SIDECAR_DIR, binName)
    if (!existsSync(binPath)) continue
    const out = execFileSync(binPath, ['-t', '-d', workDir, '-f', cfgPath], {
      encoding: 'utf-8'
    })
    expect(out).toContain('test is successful')
  }
}

describe('Sniffbox runtime toggle & Mihomo TPROXY takeover', () => {
  const originalEnv: Record<string, string | undefined> = {}
  let tempRoot = ''
  let fallbackDir = ''

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    state.callOrder = []

    for (const key of SAVED_ENV_KEYS) {
      originalEnv[key] = process.env[key]
      delete process.env[key]
    }

    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'ppgw-sb-toggle-'))
    state.dataDir = path.join(tempRoot, 'data')
    fallbackDir = path.join(tempRoot, 'fallback')
    mkdirSync(state.dataDir, { recursive: true })
    mkdirSync(fallbackDir, { recursive: true })

    process.env.PPGW_DATA_DIR = state.dataDir
    process.env.PPGW_FALLBACK_DIR = fallbackDir
    // Point socket to a non-existent path so agentClient deterministically uses fallbackDir
    process.env.PPGW_AGENT_SOCK = path.join(tempRoot, 'missing-agent.sock')

    mocks.getAppConfig.mockResolvedValue({
      controlDns: false,
      disableDnsOverrideGuard: true,
      controlSniff: false
    })
    mocks.getProfileConfig.mockResolvedValue({ current: 'p1', items: [] })
    mocks.getProfileItem.mockResolvedValue({ id: 'p1', type: 'remote' })
    mocks.getOverrideConfig.mockResolvedValue({ items: [] })
    mocks.getControledMihomoConfig.mockResolvedValue({
      'mixed-port': 7890,
      'allow-lan': true,
      'bind-address': '*',
      dns: {
        enable: false,
        ipv6: true,
        'fake-ip-filter-mode': 'whitelist'
      }
    })
    mocks.getProfile.mockResolvedValue({
      proxies: [{ name: 'node1', type: 'ss', server: '1.1.1.1', port: 443, cipher: 'aes-128-gcm', password: 'pw' }],
      'proxy-groups': [{ name: 'PROXY', type: 'select', proxies: ['node1'] }],
      rules: ['SRC-IP-CIDR,192.168.1.50/32,PROXY', 'MATCH,DIRECT'],
      dns: {
        enable: true,
        ipv6: true,
        'enhanced-mode': 'redir-host',
        'fake-ip-filter-mode': 'rule'
      }
    })

    mocks.hasCoreProcess.mockReturnValue(true)
    mocks.stopCore.mockImplementation(async (force?: boolean) => {
      state.callOrder.push(`stopCore(${Boolean(force)})`)
    })
    mocks.restartCore.mockImplementation(async (force?: boolean) => {
      state.callOrder.push(`restartCore(${Boolean(force)})`)
    })
    mocks.startCore.mockImplementation(async () => {
      state.callOrder.push('startCore()')
      return [Promise.resolve()]
    })
  })

  afterEach(() => {
    for (const key of SAVED_ENV_KEYS) {
      const prev = originalEnv[key]
      if (prev === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = prev
      }
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  function writeGatewayCfg(patch: Partial<IGatewayConfig>): void {
    const cfg: IGatewayConfig = { ...DEFAULT_GATEWAY_CONFIG, ...patch }
    writeFileSync(path.join(fallbackDir, 'gateway.json'), JSON.stringify(cfg, null, 2), 'utf-8')
  }

  it('generates valid Mihomo TPROXY + :53 FakeIP static_route profile when sniffbox_enable=false (even with controlDns=false)', async () => {
    writeGatewayCfg({
      sniffbox_enable: false,
      topology: 'static_route',
      fake_cidr: '7.0.0.0/8',
      udp_enable: true,
      openport: false,
      dns_burn: false,
      dns_ip: '223.5.5.5',
      dns_port: 53
    })

    const outPath = path.join(tempRoot, 'static-route-config.yaml')
    const { generateProfile } = await import('../core/factory')
    await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

    const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
    expect(parsed['routing-mark']).toBe(255)
    expect(parsed['tproxy-port']).toBe(0)
    expect(parsed['redir-port']).toBe(0)
    expect(parsed.tun?.enable).toBe(false)

    // Loopback 1080 socks removed; TPROXY 127.0.0.1:1081 injected; :1080 openport absent
    const listeners = parsed.listeners || []
    expect(listeners.some((l) => l.name === 'ppgw-loopback-socks')).toBe(false)
    expect(listeners.some((l) => l.name === 'ppgw-openport-mixed')).toBe(false)
    expect(listeners).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'ppgw-mihomo-tproxy',
          type: 'tproxy',
          port: 1081,
          listen: '127.0.0.1',
          udp: true
        })
      ])
    )

    // DNS :53 forced on, IPv6 disabled, FakeIP range synced, whitelist/rule filter mode cleared
    expect(parsed.dns?.enable).toBe(true)
    expect(parsed.dns?.listen).toBe('0.0.0.0:53')
    expect(parsed.dns?.ipv6).toBe(false)
    expect(parsed.dns?.['enhanced-mode']).toBe('fake-ip')
    expect(parsed.dns?.['fake-ip-range']).toBe('7.0.0.0/8')
    expect(parsed.dns?.['fake-ip-filter-mode']).toBeUndefined()
    expect(parsed.dns?.['fake-ip-filter']).not.toContain('geosite:cn')
    expect(parsed.sniffer?.enable).toBe(true)

    validateWithMihomoCores(outPath, path.join(tempRoot, 'mihomo-work-static'))
  })

  it('generates valid standalone CN bypass + openport :1080 auth profile when sniffbox_enable=false', async () => {
    writeGatewayCfg({
      sniffbox_enable: false,
      topology: 'standalone',
      cn_dns: '119.29.29.29',
      direct_domains: ['nas.home.arpa', '.corp.cn', '# comment'],
      fake_cidr: '198.18.0.0/15',
      udp_enable: false,
      openport: true,
      openport_auth: 'alice:pa:ss',
      dns_burn: false
    })

    const outPath = path.join(tempRoot, 'standalone-config.yaml')
    const { generateProfile } = await import('../core/factory')
    await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

    const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
    const listeners = parsed.listeners || []
    expect(listeners).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'ppgw-mihomo-tproxy',
          type: 'tproxy',
          port: 1081,
          listen: '127.0.0.1',
          udp: false
        }),
        expect.objectContaining({
          name: 'ppgw-openport-mixed',
          type: 'mixed',
          port: 1080,
          listen: '0.0.0.0',
          udp: true,
          users: [{ username: 'alice', password: 'pa:ss' }]
        })
      ])
    )

    expect(parsed.dns?.listen).toBe('0.0.0.0:53')
    expect(parsed.dns?.['fake-ip-range']).toBe('198.18.0.0/15')
    expect(parsed.dns?.['fake-ip-filter']).toEqual(
      expect.arrayContaining(['geosite:cn', '+.nas.home.arpa', '+.corp.cn'])
    )
    expect(parsed.dns?.['nameserver-policy']).toEqual(
      expect.objectContaining({
        'geosite:cn': '119.29.29.29:53',
        '+.nas.home.arpa': '119.29.29.29:53',
        '+.corp.cn': '119.29.29.29:53'
      })
    )

    validateWithMihomoCores(outPath, path.join(tempRoot, 'mihomo-work-standalone'))
  })

  it('orchestrates port release & Mihomo reload order safely across transitions', async () => {
    const agentClient = await import('./agentClient')
    const origApply = agentClient.agentApplyGatewayConfig
    const applySpy = vi
      .spyOn(agentClient, 'agentApplyGatewayConfig')
      .mockImplementation(async (cfg) => {
        state.callOrder.push(`agentApply(${cfg.sniffbox_enable})`)
        return await origApply(cfg)
      })

    const { gatewayApplyConfig } = await import('./index')

    // 1. true -> false: sb-agent stops sniffbox first, then Mihomo restarts cleanly
    writeGatewayCfg({ sniffbox_enable: true })
    state.callOrder = []
    const resToMihomo = await gatewayApplyConfig({ sniffbox_enable: false })
    expect(resToMihomo.reload_type).toBe('mihomo_tproxy')
    expect(state.callOrder).toEqual(['agentApply(false)', 'restartCore(true)'])

    // 2. false -> false with only admin_cidr changed: should not restart Mihomo
    state.callOrder = []
    await gatewayApplyConfig({ admin_cidr: '192.168.1.0/24' })
    expect(state.callOrder).toEqual(['agentApply(false)'])

    // 3. false -> false with fake_cidr or topology changed: must restart Mihomo
    state.callOrder = []
    await gatewayApplyConfig({ topology: 'standalone', fake_cidr: '198.18.0.0/15' })
    expect(state.callOrder).toEqual(['agentApply(false)', 'restartCore(true)'])

    // 4. false -> true: stop Mihomo first, then sb-agent starts sniffbox, then start Mihomo
    state.callOrder = []
    const resToSniffbox = await gatewayApplyConfig({ sniffbox_enable: true })
    expect(resToSniffbox.reload_type).toBe('cold_restart')
    expect(state.callOrder).toEqual(['stopCore(true)', 'agentApply(true)', 'startCore()'])

    expect(applySpy).toHaveBeenCalledTimes(4)
  })

  it('injects TESSERA SOCKS5 node, protects Tessera ports, and adds Tessera remote domains to fake-ip-filter', async () => {
    const tesseraCfgPath = path.join(tempRoot, 'tessera.json')
    writeFileSync(
      tesseraCfgPath,
      JSON.stringify({
        upstreams: [{ name: 'ss1', server: 'relay.example.com:8388' }],
        decoders: [
          {
            name: 'hk',
            psk: 'secret-hk',
            paths: [{ id: 1, name: 'hk-iplc', remote: '104.16.132.228:443' }]
          },
          {
            name: 'uswest',
            psk: 'secret',
            paths: [
              { id: 1, name: 'direct-udp', remote: 'usw.example.org:3478' },
              {
                id: 2,
                name: 'ip-only',
                remote: '104.16.132.229:443',
                cover_tls: { server_name: 'cdn.example.net', ws_host: 'ws.example.net:443' }
              }
            ]
          }
        ],
        routing: {
          decoder_groups: [
            {
              name: 'asia-pool',
              members: [{ decoder: 'hk' }]
            }
          ]
        }
      }),
      'utf-8'
    )
    process.env.PPGW_TESSERA_CONFIG = tesseraCfgPath

    mocks.getControledMihomoConfig.mockResolvedValue({
      'mixed-port': 10800,
      'socks-port': 19090,
      port: 7892
    })
    mocks.getProfile.mockResolvedValue({
      proxies: [
        { name: 'node1', type: 'ss', server: '1.1.1.1', port: 443, cipher: 'aes-128-gcm', password: 'pw' }
      ],
      'proxy-providers': {
        sub1: {
          type: 'inline',
          payload: [
            { name: 'sub-node', type: 'ss', server: '1.1.1.2', port: 443, cipher: 'aes-128-gcm', password: 'pw' }
          ]
        }
      },
      'proxy-groups': [
        { name: 'PROXY', type: 'select', proxies: ['node1', '🇺🇸 美国自动'] },
        { name: 'AI', type: 'select', proxies: ['🇺🇸 美国自动', 'node1'] },
        { name: '🇺🇸 美国自动', type: 'url-test', proxies: ['node1'], url: 'https://www.gstatic.com/generate_204', interval: 300 },
        { name: '🇯🇵 日本故障转移', type: 'fallback', proxies: ['node1'], url: 'https://www.gstatic.com/generate_204', interval: 300 },
        { name: '🇭🇰 香港手动', type: 'select', proxies: ['node1'] },
        { name: '🇭🇰 港台正则筛选', type: 'select', 'include-all': true, filter: '(?i)hk|港' },
        { name: '📦 订阅集合手动', type: 'select', use: ['sub1'] },
        { name: 'Daily Use', type: 'select', proxies: ['node1'] },
        { name: '🇺🇸 美国手动', type: 'select', proxies: ['node1'] },
        { name: 'DIRECT_ONLY', type: 'select', proxies: ['DIRECT'] }
      ],
      rules: ['MATCH,PROXY']
    })

    writeGatewayCfg({
      sniffbox_enable: false,
      tessera_enable: true,
      tessera_mihomo_node: true,
      tessera_socks_port: 10800,
      tessera_web_port: 19090,
      dns_burn: false
    })

    const outPath = path.join(tempRoot, 'tessera-mihomo.yaml')
    const { generateProfile } = await import('../core/factory')
    await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

    const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
    expect(parsed['mixed-port']).toBe(7890)
    expect(parsed['socks-port']).toBe(7891)

    expect(parsed.proxies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'TESSERA-AUTO',
          type: 'socks5',
          server: '127.0.0.1',
          port: 10800,
          udp: true
        }),
        expect.objectContaining({
          name: 'TESSERA-hk',
          type: 'socks5',
          server: '127.0.0.1',
          port: 10800,
          username: 'hk',
          password: '1',
          udp: true
        }),
        expect.objectContaining({
          name: 'TESSERA-uswest',
          type: 'socks5',
          server: '127.0.0.1',
          port: 10800,
          username: 'uswest',
          password: '1',
          udp: true
        }),
        expect.objectContaining({
          name: 'TESSERA-asia-pool',
          type: 'socks5',
          server: '127.0.0.1',
          port: 10800,
          username: 'asia-pool',
          password: '1',
          udp: true
        })
      ])
    )
    const groups = parsed['proxy-groups'] as Array<{ name: string; type: string; proxies?: string[]; use?: string[] }>
    // Dedicated TESSERA group exists and aggregates TESSERA-AUTO + decoders + decoder_groups
    expect(groups.find((g) => g.name === 'TESSERA')).toMatchObject({
      name: 'TESSERA',
      type: 'select',
      proxies: ['TESSERA-AUTO', 'TESSERA-hk', 'TESSERA-uswest', 'TESSERA-asia-pool']
    })

    // General / business select groups receive TESSERA + decoders
    expect(groups.find((g) => g.name === 'PROXY')?.proxies).toEqual(
      expect.arrayContaining(['TESSERA', 'TESSERA-hk', 'TESSERA-uswest', 'TESSERA-asia-pool'])
    )
    expect(groups.find((g) => g.name === 'AI')?.proxies).toEqual(
      expect.arrayContaining(['TESSERA', 'TESSERA-hk', 'TESSERA-uswest', 'TESSERA-asia-pool'])
    )
    // Provider-only select group receives proxies array
    expect(groups.find((g) => g.name === '📦 订阅集合手动')?.proxies).toEqual(
      expect.arrayContaining(['TESSERA', 'TESSERA-hk', 'TESSERA-uswest', 'TESSERA-asia-pool'])
    )

    // Auto url-test & fallback groups MUST NOT be polluted with TESSERA*
    expect(groups.find((g) => g.name === '🇺🇸 美国自动')?.proxies).toEqual(['node1'])
    expect(groups.find((g) => g.name === '🇯🇵 日本故障转移')?.proxies).toEqual(['node1'])

    // Single-region select group receives ONLY matching region decoder
    expect(groups.find((g) => g.name === '🇭🇰 香港手动')?.proxies).toEqual(['node1', 'TESSERA-hk'])
    expect(groups.find((g) => g.name === '🇺🇸 美国手动')?.proxies).toEqual(['node1', 'TESSERA-uswest'])

    // English word "Use" in "Daily Use" MUST NOT be misclassified as US region
    expect(groups.find((g) => g.name === 'Daily Use')?.proxies).toEqual([
      'node1',
      'TESSERA',
      'TESSERA-hk',
      'TESSERA-uswest',
      'TESSERA-asia-pool'
    ])
    const { detectSingleRegionCode } = await import('../core/factory')
    expect(detectSingleRegionCode('Daily Use')).toBeNull()
    expect(detectSingleRegionCode('General Use')).toBeNull()
    expect(detectSingleRegionCode('uswest')).toBe('US')
    expect(detectSingleRegionCode('US-E')).toBe('US')
    expect(detectSingleRegionCode('🇭🇰 香港 / 🇺🇸 美国')).toBeNull()

    // include-all + filter group MUST NOT have explicit proxies injected (native filter handles matching)
    expect(groups.find((g) => g.name === '🇭🇰 港台正则筛选')?.proxies).toBeUndefined()

    // Direct-only group untouched
    expect(groups.find((g) => g.name === 'DIRECT_ONLY')?.proxies).toEqual(['DIRECT'])

    expect(parsed.dns?.['fake-ip-filter']).toEqual(
      expect.arrayContaining([
        '+.relay.example.com',
        '+.usw.example.org',
        '+.cdn.example.net',
        '+.ws.example.net'
      ])
    )
    expect(parsed.dns?.['nameserver-policy']).toEqual(
      expect.objectContaining({
        '+.relay.example.com': '223.5.5.5:53',
        '+.usw.example.org': '223.5.5.5:53',
        '+.cdn.example.net': '223.5.5.5:53',
        '+.ws.example.net': '223.5.5.5:53'
      })
    )

    validateWithMihomoCores(outPath, path.join(tempRoot, 'mihomo-work-tessera'))
  })

  it('prepends TESSERA on fresh default PROXY profile and avoids duplicates when Plan B proxies exist', async () => {
    const tesseraCfgPath = path.join(tempRoot, 'tessera-fresh.json')
    writeFileSync(
      tesseraCfgPath,
      JSON.stringify({
        decoders: [{ name: 'hk', psk: 's', paths: [{ id: 1, name: 'p1', remote: '104.16.132.228:443' }] }]
      }),
      'utf-8'
    )
    process.env.PPGW_TESSERA_CONFIG = tesseraCfgPath
    writeGatewayCfg({
      sniffbox_enable: false,
      tessera_enable: true,
      tessera_mihomo_node: true,
      tessera_socks_port: 10800,
      dns_burn: false
    })

    // Fresh defaultProfile (PROXY has only DIRECT & REJECT)
    mocks.getProfile.mockResolvedValue({
      proxies: [
        { name: 'TESSERA-hk', type: 'socks5', server: '127.0.0.1', port: 10800, username: 'hk', password: '1', udp: true }
      ],
      'proxy-groups': [
        { name: 'PROXY', type: 'select', proxies: ['DIRECT', 'REJECT'] },
        { name: 'FINAL', type: 'select', proxies: ['PROXY', 'DIRECT'] }
      ],
      rules: ['MATCH,FINAL']
    })

    const outPath = path.join(tempRoot, 'tessera-fresh-mihomo.yaml')
    const { generateProfile } = await import('../core/factory')
    await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

    const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
    const hkProxies = (parsed.proxies as Array<{ name: string }>).filter((p) => p.name === 'TESSERA-hk')
    expect(hkProxies).toHaveLength(1)

    const groups = parsed['proxy-groups'] as Array<{ name: string; proxies?: string[] }>
    expect(groups.find((g) => g.name === 'PROXY')?.proxies).toEqual([
      'TESSERA',
      'TESSERA-hk',
      'DIRECT',
      'REJECT'
    ])
    validateWithMihomoCores(outPath, path.join(tempRoot, 'mihomo-work-tessera-fresh'))
  })
})
