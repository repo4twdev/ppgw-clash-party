import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from '../utils/yaml'

const state = vi.hoisted(() => ({
  dataDir: ''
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
  getPluginConfig: vi.fn(),
  compileLocalRuntime: vi.fn(),
  applyGatewayDnsBurn: vi.fn(),
  initBasic: vi.fn(),
  hasCoreProcess: vi.fn(),
  restartCore: vi.fn(),
  stopCore: vi.fn(),
  closeTrafficUsageDatabase: vi.fn()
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

vi.mock('../config/plugin', () => ({
  getPluginConfig: mocks.getPluginConfig
}))

vi.mock('../local/service', () => ({
  compileLocalRuntime: mocks.compileLocalRuntime
}))

vi.mock('./dnsBurn', () => ({
  applyGatewayDnsBurn: mocks.applyGatewayDnsBurn
}))

vi.mock('../utils/init', () => ({
  initBasic: mocks.initBasic
}))

vi.mock('../core/manager', () => ({
  hasCoreProcess: mocks.hasCoreProcess,
  restartCore: mocks.restartCore,
  stopCore: mocks.stopCore
}))

vi.mock('../traffic/database', () => ({
  closeTrafficUsageDatabase: mocks.closeTrafficUsageDatabase
}))

const SAVED_ENV_KEYS = [
  'PPGW_DOCKER',
  'PPGW_WEB_PORT',
  'PPGW_DISABLE_AUTH',
  'PPGW_WEB_PASSWORD',
  'PPGW_DATA_DIR',
  'PPGW_FALLBACK_DIR',
  'PPGW_ALLOW_DNS_53',
  'PPGW_AGENT_SOCK',
  'PPGW_TESSERA_BIN',
  'PPGW_TESSERA_CONFIG'
] as const

describe('Docker Proxy Edition backend behavior', () => {
  const originalEnv: Record<string, string | undefined> = {}
  let tempRoot = ''

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()

    for (const key of SAVED_ENV_KEYS) {
      originalEnv[key] = process.env[key]
      delete process.env[key]
    }

    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'ppgw-docker-test-'))
    state.dataDir = path.join(tempRoot, 'data')
    mkdirSync(state.dataDir, { recursive: true })
    process.env.PPGW_DATA_DIR = state.dataDir

    mocks.getAppConfig.mockResolvedValue({
      controlDns: true,
      disableDnsOverrideGuard: true,
      controlSniff: false
    })
    mocks.getProfileConfig.mockResolvedValue({ current: 'p1', items: [] })
    mocks.getProfileItem.mockResolvedValue({ id: 'p1', type: 'remote' })
    mocks.getOverrideConfig.mockResolvedValue({ items: [] })
    mocks.getPluginConfig.mockResolvedValue({ items: [] })
    mocks.getControledMihomoConfig.mockResolvedValue({
      'mixed-port': 7890,
      'allow-lan': true,
      'bind-address': '*',
      dns: {
        enable: true,
        listen: '0.0.0.0:53'
      }
    })
    mocks.getProfile.mockResolvedValue({
      proxies: [],
      'proxy-groups': [],
      rules: ['MATCH,DIRECT']
    })
    mocks.initBasic.mockResolvedValue(undefined)
    mocks.hasCoreProcess.mockReturnValue(false)
    mocks.restartCore.mockResolvedValue(undefined)
    mocks.stopCore.mockResolvedValue(undefined)
    mocks.closeTrafficUsageDatabase.mockResolvedValue(undefined)
    mocks.applyGatewayDnsBurn.mockResolvedValue(undefined)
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

  describe('Docker Auth & Port Helpers (auth.ts)', () => {
    it('resolves default web port based on PPGW_DOCKER and PPGW_WEB_PORT', async () => {
      const { getDefaultWebPort } = await import('./auth')
      expect(getDefaultWebPort()).toBe(80)

      process.env.PPGW_DOCKER = '1'
      expect(getDefaultWebPort()).toBe(8080)

      process.env.PPGW_WEB_PORT = '9090'
      expect(getDefaultWebPort()).toBe(9090)

      process.env.PPGW_WEB_PORT = 'invalid'
      expect(getDefaultWebPort()).toBe(8080)
    })

    it('detects PPGW_DISABLE_AUTH correctly', async () => {
      const { isWebAuthDisabled } = await import('./auth')
      expect(isWebAuthDisabled()).toBe(false)

      process.env.PPGW_DISABLE_AUTH = '0'
      expect(isWebAuthDisabled()).toBe(false)

      process.env.PPGW_DISABLE_AUTH = '1'
      expect(isWebAuthDisabled()).toBe(true)

      process.env.PPGW_DISABLE_AUTH = 'TRUE'
      expect(isWebAuthDisabled()).toBe(true)
    })

    it('seeds initial password once from PPGW_WEB_PASSWORD and reports auth status', async () => {
      process.env.PPGW_DOCKER = '1'
      process.env.PPGW_WEB_PASSWORD = 'secret-pass-1'

      const { ensureInitialWebPasswordFromEnv, getWebAuthStatus, verifyPassword } =
        await import('./auth')
      const { agentGetGatewayConfig } = await import('./agentClient')

      await ensureInitialWebPasswordFromEnv()

      const authFile = path.join(state.dataDir, 'auth', 'gateway.json')
      expect(existsSync(authFile)).toBe(true)
      const savedCfg = await agentGetGatewayConfig()
      expect(verifyPassword('secret-pass-1', savedCfg.clash_web_password_hash)).toBe(true)

      // Must not overwrite an already-initialized password
      process.env.PPGW_WEB_PASSWORD = 'different-pass-2'
      await ensureInitialWebPasswordFromEnv()
      const unchangedCfg = await agentGetGatewayConfig()
      expect(unchangedCfg.clash_web_password_hash).toBe(savedCfg.clash_web_password_hash)

      const lockedStatus = await getWebAuthStatus(undefined, '192.168.1.50')
      expect(lockedStatus).toMatchObject({
        initialized: true,
        authenticated: false,
        dockerMode: true,
        authDisabled: false,
        webPort: 8080
      })

      process.env.PPGW_DISABLE_AUTH = '1'
      const bypassStatus = await getWebAuthStatus(undefined, '192.168.1.50')
      expect(bypassStatus).toMatchObject({
        initialized: true,
        authenticated: true,
        dockerMode: true,
        authDisabled: true,
        webPort: 8080
      })
    })
  })

  describe('Docker Mihomo Profile Generation (factory.ts)', () => {
    it('omits loopback 1080 listener, routing-mark, gateway DNS burn, and :53 listener in Docker mode', async () => {
      process.env.PPGW_DOCKER = '1'
      const outPath = path.join(tempRoot, 'docker-config.yaml')
      const { generateProfile } = await import('../core/factory')

      await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

      const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
      expect(parsed['mixed-port']).toBe(7890)
      expect(parsed['allow-lan']).toBe(true)
      expect(parsed['redir-port']).toBe(0)
      expect(parsed['tproxy-port']).toBe(0)
      expect(parsed.tun?.enable).toBe(false)
      expect(parsed['routing-mark']).toBeUndefined()
      expect(parsed.listeners).toBeUndefined()
      expect(parsed.dns?.listen).toBeUndefined()
      expect(mocks.applyGatewayDnsBurn).not.toHaveBeenCalled()
    })

    it('preserves :53 listener in Docker mode only when PPGW_ALLOW_DNS_53=1', async () => {
      process.env.PPGW_DOCKER = '1'
      process.env.PPGW_ALLOW_DNS_53 = '1'
      const outPath = path.join(tempRoot, 'docker-dns53.yaml')
      const { generateProfile } = await import('../core/factory')

      await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

      const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
      expect(parsed.dns?.listen).toBe('0.0.0.0:53')
      expect(mocks.applyGatewayDnsBurn).not.toHaveBeenCalled()
    })

    it('enforces allow-lan=true, wildcard bind-address, and fallback mixed-port in Docker mode even if profile disabled them', async () => {
      process.env.PPGW_DOCKER = '1'
      mocks.getControledMihomoConfig.mockResolvedValueOnce({
        'mixed-port': 0,
        'socks-port': 0,
        port: 0,
        'allow-lan': false,
        'bind-address': '127.0.0.1'
      })
      const outPath = path.join(tempRoot, 'docker-enforced-lan.yaml')
      const { generateProfile } = await import('../core/factory')

      await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

      const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
      expect(parsed['allow-lan']).toBe(true)
      expect(parsed['bind-address']).toBe('*')
      expect(parsed['mixed-port']).toBe(7890)
    })

    it('keeps gateway 127.0.0.1:1080 listener, routing-mark=255, and DNS burn when not Docker', async () => {
      const outPath = path.join(tempRoot, 'appliance-config.yaml')
      const { generateProfile } = await import('../core/factory')

      await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

      const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
      expect(parsed['routing-mark']).toBe(255)
      expect(parsed.dns?.listen).toBeUndefined()
      expect(parsed.listeners).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'ppgw-loopback-socks',
            type: 'socks',
            port: 1080,
            listen: '127.0.0.1'
          })
        ])
      )
      expect(mocks.applyGatewayDnsBurn).toHaveBeenCalledTimes(1)
    })

    it('injects TESSERA nodes and groups from /data/tessera/client.json in Docker mode when tessera_enable is true', async () => {
      process.env.PPGW_DOCKER = '1'
      mkdirSync(path.join(state.dataDir, 'tessera'), { recursive: true })
      writeFileSync(
        path.join(state.dataDir, 'tessera', 'client.json'),
        JSON.stringify({
          decoders: [
            { name: 'hk', psk: 'secret', paths: [{ id: 1, name: 'p1', remote: '104.16.1.1:443' }] }
          ],
          routing: { decoder_groups: [{ name: 'asia-pool', members: [{ decoder: 'hk' }] }] }
        }),
        'utf-8'
      )
      const { agentApplyGatewayConfig } = await import('./agentClient')
      const { DEFAULT_GATEWAY_CONFIG } = await import('../../shared/gateway')
      await agentApplyGatewayConfig({
        ...DEFAULT_GATEWAY_CONFIG,
        tessera_enable: true,
        tessera_mihomo_node: true,
        tessera_socks_port: 10800
      })

      mocks.getProfile.mockResolvedValueOnce({
        proxies: [{ name: 'n1', type: 'ss', server: '1.1.1.1', port: 443, cipher: 'aes-128-gcm', password: 'pw' }],
        'proxy-groups': [{ name: 'PROXY', type: 'select', proxies: ['n1'] }],
        rules: ['MATCH,PROXY']
      })

      const outPath = path.join(tempRoot, 'docker-tessera-config.yaml')
      const { generateProfile } = await import('../core/factory')
      await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

      const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
      expect(parsed['routing-mark']).toBeUndefined()
      expect(parsed.listeners).toBeUndefined()
      expect(parsed.dns?.listen).toBeUndefined()
      expect(mocks.applyGatewayDnsBurn).not.toHaveBeenCalled()
      expect(parsed.proxies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'TESSERA-AUTO', type: 'socks5', port: 10800 }),
          expect.objectContaining({ name: 'TESSERA-hk', type: 'socks5', username: 'hk', port: 10800 }),
          expect.objectContaining({ name: 'TESSERA-asia-pool', type: 'socks5', username: 'asia-pool', port: 10800 })
        ])
      )
      const groups = parsed['proxy-groups'] as Array<{ name: string; proxies?: string[] }>
      expect(groups.find((g) => g.name === 'TESSERA')?.proxies).toEqual([
        'TESSERA-AUTO',
        'TESSERA-hk',
        'TESSERA-asia-pool'
      ])
    })
  })

  describe('Docker TESSERA Supervisor (dockerTessera.ts)', () => {
    it('spawns, passes LAN flags + env password, writes standby client.json, and stops cleanly', async () => {
      process.env.PPGW_DOCKER = '1'
      const { createServer } = await import('net')
      const pickFreePort = (): Promise<number> =>
        new Promise((resolve, reject) => {
          const s = createServer()
          s.listen(0, '127.0.0.1', () => {
            const addr = s.address()
            const port = typeof addr === 'object' && addr ? addr.port : 19090
            s.close((err) => (err ? reject(err) : resolve(port)))
          })
        })
      const webPort = await pickFreePort()
      const socksPort = await pickFreePort()

      const recordPath = path.join(tempRoot, 'tessera-spawn-record.json')
      const stubBinPath = path.join(tempRoot, 'fake-tessera-client.js')
      writeFileSync(
        stubBinPath,
        [
          '#!/usr/bin/env node',
          "const fs = require('fs');",
          "const http = require('http');",
          "const args = process.argv.slice(2);",
          "const webIdx = args.indexOf('-web');",
          "const webAddr = webIdx >= 0 ? args[webIdx + 1] : '127.0.0.1:19090';",
          "const [host, portStr] = webAddr.split(':');",
          `fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ args, pw: process.env.TESSERA_SOCKS_PASSWORD || '' }));`,
          'const srv = http.createServer((_req, res) => { res.writeHead(200); res.end("{}"); });',
          'srv.listen(Number(portStr), host);',
          "const shutdown = () => srv.close(() => process.exit(0));",
          "process.on('SIGTERM', shutdown);",
          "process.on('SIGINT', shutdown);"
        ].join('\n'),
        { mode: 0o755 }
      )
      process.env.PPGW_TESSERA_BIN = stubBinPath

      const { syncDockerTesseraProcess, stopDockerTesseraProcess, isDockerTesseraRunning, resolveTesseraConfigPath } =
        await import('./dockerTessera')
      const { DEFAULT_GATEWAY_CONFIG } = await import('../../shared/gateway')

      try {
        await syncDockerTesseraProcess({
          ...DEFAULT_GATEWAY_CONFIG,
          tessera_enable: true,
          tessera_allow_lan: true,
          tessera_socks_port: socksPort,
          tessera_web_port: webPort,
          tessera_socks_password: 'docker-lan-secret'
        })

        expect(isDockerTesseraRunning()).toBe(true)
        const cfgPath = resolveTesseraConfigPath()
        expect(existsSync(cfgPath)).toBe(true)
        const recorded = JSON.parse(readFileSync(recordPath, 'utf-8')) as {
          args: string[]
          pw: string
        }
        expect(recorded.pw).toBe('docker-lan-secret')
        expect(recorded.args).toEqual(
          expect.arrayContaining([
            '-c',
            cfgPath,
            '-socks5',
            `0.0.0.0:${socksPort}`,
            '-socks5-skip-loopback-auth',
            '-web',
            `127.0.0.1:${webPort}`,
            '-web-allow-iframe'
          ])
        )
      } finally {
        await stopDockerTesseraProcess()
        expect(isDockerTesseraRunning()).toBe(false)
      }
    })
  })

  describe('Docker Backup Export/Import & Factory Reset (agentClient.ts)', () => {
    it('exports data + auth config while skipping transient dirs, imports cleanly, and resets factory defaults', async () => {
      process.env.PPGW_DOCKER = '1'
      process.env.PPGW_WEB_PASSWORD = 'seed-password'

      writeFileSync(path.join(state.dataDir, 'config.yaml'), 'mode: docker\n', 'utf-8')
      mkdirSync(path.join(state.dataDir, 'profiles'), { recursive: true })
      writeFileSync(path.join(state.dataDir, 'profiles', 'sub.yaml'), 'proxies: []\n', 'utf-8')
      mkdirSync(path.join(state.dataDir, 'sub-store-data'), { recursive: true })
      writeFileSync(
        path.join(state.dataDir, 'sub-store-data', 'sub-store.json'),
        '{"subs":[{"name":"MySub"}]}\n',
        'utf-8'
      )
      mkdirSync(path.join(state.dataDir, 'tessera'), { recursive: true })
      writeFileSync(
        path.join(state.dataDir, 'tessera', 'client.json'),
        '{"decoders":[{"name":"hk","psk":"s"}]}\n',
        'utf-8'
      )
      mkdirSync(path.join(state.dataDir, 'substore'), { recursive: true })
      writeFileSync(
        path.join(state.dataDir, 'substore', 'sub-store.bundle.js'),
        '// transient bundle\n',
        'utf-8'
      )
      mkdirSync(path.join(state.dataDir, 'work'), { recursive: true })
      writeFileSync(path.join(state.dataDir, 'work', 'config.yaml'), 'transient: true\n', 'utf-8')
      mkdirSync(path.join(state.dataDir, 'cache'), { recursive: true })
      writeFileSync(path.join(state.dataDir, 'cache', 'blob'), 'ignored', 'utf-8')
      mkdirSync(path.join(state.dataDir, 'cores'), { recursive: true })
      writeFileSync(path.join(state.dataDir, 'cores', 'mihomo'), 'binary', 'utf-8')

      const { ensureInitialWebPasswordFromEnv, verifyPassword } = await import('./auth')
      await ensureInitialWebPasswordFromEnv()

      const { agentExportBackup, agentFactoryReset, agentGetGatewayConfig, agentImportBackup } =
        await import('./agentClient')

      const backupBuf = await agentExportBackup()
      expect(backupBuf.length).toBeGreaterThan(0)

      // Wipe data dir & verify restore brings files and auth back without transient dirs
      rmSync(state.dataDir, { recursive: true, force: true })
      mkdirSync(state.dataDir, { recursive: true })

      const importRes = await agentImportBackup(backupBuf)
      expect(importRes.ok).toBe(true)
      expect(readFileSync(path.join(state.dataDir, 'config.yaml'), 'utf-8')).toBe('mode: docker\n')
      expect(readFileSync(path.join(state.dataDir, 'profiles', 'sub.yaml'), 'utf-8')).toBe(
        'proxies: []\n'
      )
      expect(
        readFileSync(path.join(state.dataDir, 'sub-store-data', 'sub-store.json'), 'utf-8')
      ).toBe('{"subs":[{"name":"MySub"}]}\n')
      expect(readFileSync(path.join(state.dataDir, 'tessera', 'client.json'), 'utf-8')).toBe(
        '{"decoders":[{"name":"hk","psk":"s"}]}\n'
      )
      expect(existsSync(path.join(state.dataDir, 'substore', 'sub-store.bundle.js'))).toBe(false)
      expect(existsSync(path.join(state.dataDir, 'work', 'config.yaml'))).toBe(false)
      expect(existsSync(path.join(state.dataDir, 'cache', 'blob'))).toBe(false)
      expect(existsSync(path.join(state.dataDir, 'cores', 'mihomo'))).toBe(false)

      const restoredCfg = await agentGetGatewayConfig()
      expect(verifyPassword('seed-password', restoredCfg.clash_web_password_hash)).toBe(true)

      // Factory reset removes user files & re-seeds PPGW_WEB_PASSWORD
      process.env.PPGW_WEB_PASSWORD = 'reset-new-password'
      const resetRes = await agentFactoryReset()
      expect(resetRes.ok).toBe(true)
      expect(existsSync(path.join(state.dataDir, 'config.yaml'))).toBe(false)
      expect(existsSync(path.join(state.dataDir, 'profiles', 'sub.yaml'))).toBe(false)
      expect(existsSync(path.join(state.dataDir, 'sub-store-data', 'sub-store.json'))).toBe(false)
      expect(existsSync(path.join(state.dataDir, 'tessera', 'client.json'))).toBe(false)
      expect(mocks.initBasic).toHaveBeenCalledWith(true)
      const reseededCfg = await agentGetGatewayConfig()
      expect(verifyPassword('reset-new-password', reseededCfg.clash_web_password_hash)).toBe(true)
    })

    it('rejects backup archives containing path traversal entries', async () => {
      process.env.PPGW_DOCKER = '1'
      const evilSrc = path.join(tempRoot, 'evil-src')
      mkdirSync(evilSrc, { recursive: true })
      writeFileSync(path.join(evilSrc, 'pwned.txt'), 'nope', 'utf-8')
      const evilTar = path.join(tempRoot, 'traversal.tar.gz')
      execFileSync('tar', ['-czf', evilTar, '--transform', 's,^,../,', '-C', evilSrc, 'pwned.txt'])
      const evilBuf = readFileSync(evilTar)

      const { agentImportBackup } = await import('./agentClient')
      await expect(agentImportBackup(evilBuf)).rejects.toThrow(/Unsafe path/)
    })

    it('supports applianceReboot over sb-agent /v1/reboot in appliance mode and blocks host reboot in Docker mode', async () => {
      process.env.PPGW_DOCKER = '1'
      const { applianceReboot } = await import('./index')
      await expect(applianceReboot()).rejects.toThrow(/Docker/)

      delete process.env.PPGW_DOCKER
      const missingSock = path.join(tempRoot, 'nonexistent-agent.sock')
      const prevSock = process.env.PPGW_AGENT_SOCK
      process.env.PPGW_AGENT_SOCK = missingSock

      const http = await import('http')
      const liveSock = path.join(tempRoot, 'live-agent.sock')
      let rebootCalled = 0
      const srv = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/v1/reboot') {
          rebootCalled += 1
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              reload_type: 'reboot',
              message: '系统正在重启，请等待约 15~30 秒后重新连接'
            })
          )
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise<void>((resolve) => srv.listen(liveSock, resolve))

      try {
        const fallbackRes = await applianceReboot()
        expect(fallbackRes.ok).toBe(true)
        expect(fallbackRes.reload_type).toBe('reboot')

        process.env.PPGW_AGENT_SOCK = liveSock
        const liveRes = await applianceReboot()
        expect(liveRes.ok).toBe(true)
        expect(liveRes.reload_type).toBe('reboot')
        expect(rebootCalled).toBe(1)
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()))
        if (prevSock === undefined) delete process.env.PPGW_AGENT_SOCK
        else process.env.PPGW_AGENT_SOCK = prevSock
      }
    })

    it('validates tessera LAN password and ports in Docker mode', async () => {
      process.env.PPGW_DOCKER = '1'
      const { agentApplyGatewayConfig } = await import('./agentClient')
      const { DEFAULT_GATEWAY_CONFIG } = await import('../../shared/gateway')

      await expect(
        agentApplyGatewayConfig({
          ...DEFAULT_GATEWAY_CONFIG,
          tessera_socks_password: 'a'.repeat(256)
        })
      ).rejects.toThrow(/255 bytes/)

      await expect(
        agentApplyGatewayConfig({
          ...DEFAULT_GATEWAY_CONFIG,
          tessera_socks_password: 'bad\npass'
        })
      ).rejects.toThrow(/control characters/)

      await expect(
        agentApplyGatewayConfig({
          ...DEFAULT_GATEWAY_CONFIG,
          tessera_socks_port: 19090,
          tessera_web_port: 19090
        })
      ).rejects.toThrow(/different/)
    })

    it('shifts colliding Mihomo ports away from TESSERA ports in Docker mode', async () => {
      process.env.PPGW_DOCKER = '1'
      const { agentApplyGatewayConfig } = await import('./agentClient')
      const { DEFAULT_GATEWAY_CONFIG } = await import('../../shared/gateway')
      await agentApplyGatewayConfig({
        ...DEFAULT_GATEWAY_CONFIG,
        tessera_enable: true,
        tessera_socks_port: 10800,
        tessera_web_port: 19090
      })

      mocks.getControledMihomoConfig.mockResolvedValueOnce({
        'mixed-port': 10800,
        'socks-port': 19090,
        port: 0
      })
      const outPath = path.join(tempRoot, 'docker-port-collision.yaml')
      const { generateProfile } = await import('../core/factory')

      await generateProfile(undefined, { outputPath: outPath, updateRuntimeConfig: false })

      const parsed = parse(readFileSync(outPath, 'utf-8')) as IMihomoConfig
      expect(parsed['mixed-port']).toBe(7890)
      expect(parsed['socks-port']).toBe(7891)
    })
  })
})
