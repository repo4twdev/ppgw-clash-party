import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import { gzipSync } from 'zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  rootDir: '',
  coreDir: '',
  userCoreDir: '',
  callOrder: [] as string[]
}))

const mocks = vi.hoisted(() => ({
  getAppConfig: vi.fn(),
  getControledMihomoConfig: vi.fn(),
  chromeGet: vi.fn(),
  hasCoreProcess: vi.fn(),
  stopCore: vi.fn(),
  restartCore: vi.fn(),
  mihomoVersion: vi.fn()
}))

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return {
    ...actual,
    platform: () => 'linux'
  }
})

vi.mock('../config', () => ({
  getAppConfig: mocks.getAppConfig,
  getControledMihomoConfig: mocks.getControledMihomoConfig
}))

vi.mock('./dirs', () => ({
  userMihomoCoreDir: () => state.userCoreDir,
  writableMihomoCoreDir: () => {
    mkdirSync(state.userCoreDir, { recursive: true })
    return state.userCoreDir
  },
  hasInstalledMihomoCore: (core: string) =>
    existsSync(path.join(state.userCoreDir, core)) || existsSync(path.join(state.coreDir, core))
}))

vi.mock('./chromeRequest', () => ({
  get: mocks.chromeGet
}))

vi.mock('./logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

vi.mock('../core/manager', () => ({
  hasCoreProcess: mocks.hasCoreProcess,
  stopCore: mocks.stopCore,
  restartCore: mocks.restartCore
}))

vi.mock('../core/mihomoApi', () => ({
  mihomoVersion: mocks.mihomoVersion
}))

function makeFakeElfGz(tag: string): Buffer {
  const magic = Buffer.from([0x7f, 0x45, 0x4c, 0x46])
  return gzipSync(Buffer.concat([magic, Buffer.from(`-${tag}-binary`)]))
}

describe('core download & upgrade helpers (github.ts)', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    state.callOrder = []
    state.rootDir = mkdtempSync(path.join(os.tmpdir(), 'ppgw-github-test-'))
    state.coreDir = path.join(state.rootDir, 'bundled')
    state.userCoreDir = path.join(state.rootDir, 'cores')
    mkdirSync(state.coreDir, { recursive: true })

    mocks.getAppConfig.mockResolvedValue({ core: 'mihomo-smart', githubProxy: 'direct' })
    mocks.getControledMihomoConfig.mockResolvedValue({ 'mixed-port': 7890 })
    mocks.hasCoreProcess.mockReturnValue(true)
    mocks.mihomoVersion.mockResolvedValue({ version: 'alpha-smart-old', meta: true })
    mocks.stopCore.mockImplementation(async () => {
      state.callOrder.push('stopCore')
    })
    mocks.restartCore.mockImplementation(async () => {
      state.callOrder.push('restartCore')
    })
  })

  afterEach(() => {
    if (state.rootDir) {
      rmSync(state.rootDir, { recursive: true, force: true })
    }
  })

  it('upgrades mihomo-smart from vernesong releases after validating binary and before stopping core', async () => {
    const requestedUrls: string[] = []
    mocks.chromeGet.mockImplementation(async (url: string) => {
      requestedUrls.push(url)
      state.callOrder.push(`get:${url}`)
      if (url.endsWith('/version.txt')) {
        return {
          data: 'alpha-smart-new\n',
          status: 200,
          statusText: 'OK',
          headers: {},
          url
        }
      }
      return {
        data: makeFakeElfGz('smart-new'),
        status: 200,
        statusText: 'OK',
        headers: {},
        url
      }
    })

    const { upgradeMihomoCore } = await import('./github')
    const result = await upgradeMihomoCore()

    expect(result).toEqual({
      upgraded: true,
      version: 'alpha-smart-new',
      core: 'mihomo-smart'
    })
    expect(requestedUrls[0]).toBe(
      'https://github.com/vernesong/mihomo/releases/download/Prerelease-Alpha/version.txt'
    )
    expect(requestedUrls[1]).toContain(
      'https://github.com/vernesong/mihomo/releases/download/Prerelease-Alpha/mihomo-linux-'
    )
    expect(requestedUrls[1]).toContain('-alpha-smart-new.gz')

    const stopIdx = state.callOrder.indexOf('stopCore')
    const downloadIdx = state.callOrder.findIndex((entry) => entry.endsWith('.gz'))
    const restartIdx = state.callOrder.indexOf('restartCore')
    expect(downloadIdx).toBeGreaterThan(-1)
    expect(stopIdx).toBeGreaterThan(downloadIdx)
    expect(restartIdx).toBeGreaterThan(stopIdx)

    const installed = readFileSync(path.join(state.userCoreDir, 'mihomo-smart'))
    expect(installed.subarray(0, 4)).toEqual(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
  })

  it('short-circuits with alreadyLatest when active core already matches upstream version', async () => {
    writeFileSync(path.join(state.coreDir, 'mihomo'), 'existing')
    mocks.getAppConfig.mockResolvedValue({ core: 'mihomo', githubProxy: 'direct' })
    mocks.mihomoVersion.mockResolvedValue({ version: 'v1.19.34', meta: true })
    mocks.chromeGet.mockResolvedValueOnce({
      data: 'v1.19.34\n',
      status: 200,
      statusText: 'OK',
      headers: {},
      url: 'https://github.com/MetaCubeX/mihomo/releases/latest/download/version.txt'
    })

    const { upgradeMihomoCore } = await import('./github')
    const result = await upgradeMihomoCore()

    expect(result).toEqual({
      upgraded: false,
      alreadyLatest: true,
      version: 'v1.19.34',
      core: 'mihomo'
    })
    expect(mocks.stopCore).not.toHaveBeenCalled()
    expect(mocks.restartCore).not.toHaveBeenCalled()
  })

  it('rejects non-ELF payloads when installing a specific core without stopping running core', async () => {
    mocks.getAppConfig.mockResolvedValue({ core: 'mihomo-specific', githubProxy: 'direct' })
    mocks.chromeGet.mockResolvedValue({
      data: gzipSync(Buffer.from('<html>502 Bad Gateway</html>')),
      status: 200,
      statusText: 'OK',
      headers: {},
      url: 'https://github.com/MetaCubeX/mihomo/releases/download/v1.19.34/asset.gz'
    })

    const { installMihomoCore } = await import('./github')
    await expect(installMihomoCore('v1.19.34')).rejects.toThrow(/ELF/i)
    expect(mocks.stopCore).not.toHaveBeenCalled()
    expect(existsSync(path.join(state.userCoreDir, 'mihomo-specific'))).toBe(false)
  })

  it('serializes concurrent upgradeMihomoCore calls so downloads and restarts do not interleave', async () => {
    let inFlight = 0
    let maxInFlight = 0
    let versionChecks = 0

    mocks.mihomoVersion.mockImplementation(async () => ({
      version: versionChecks > 1 ? 'alpha-smart-new' : 'alpha-smart-old',
      meta: true
    }))

    mocks.chromeGet.mockImplementation(async (url: string) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 15))
      inFlight -= 1

      if (url.endsWith('/version.txt')) {
        versionChecks += 1
        return {
          data: 'alpha-smart-new\n',
          status: 200,
          statusText: 'OK',
          headers: {},
          url
        }
      }
      return {
        data: makeFakeElfGz('smart-new'),
        status: 200,
        statusText: 'OK',
        headers: {},
        url
      }
    })

    const { upgradeMihomoCore } = await import('./github')
    const [first, second] = await Promise.all([upgradeMihomoCore(), upgradeMihomoCore()])

    expect(maxInFlight).toBe(1)
    expect(first).toEqual({
      upgraded: true,
      version: 'alpha-smart-new',
      core: 'mihomo-smart'
    })
    expect(second).toEqual({
      upgraded: false,
      alreadyLatest: true,
      version: 'alpha-smart-new',
      core: 'mihomo-smart'
    })
    expect(mocks.stopCore).toHaveBeenCalledTimes(1)
    expect(mocks.restartCore).toHaveBeenCalledTimes(1)
  })
})
