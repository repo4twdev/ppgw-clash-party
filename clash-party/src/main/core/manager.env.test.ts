import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp',
    getAppPath: () => '/tmp',
    isPackaged: true,
    isReady: () => true
  },
  dialog: { showMessageBox: vi.fn() },
  ipcMain: { emit: vi.fn(), on: vi.fn(), removeAllListeners: vi.fn() },
  BrowserWindow: vi.fn()
}))

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

vi.mock('../window', () => ({ mainWindow: null }))

vi.mock('chokidar', () => ({
  default: { watch: vi.fn(() => ({ on: vi.fn(), close: vi.fn() })) }
}))

vi.mock('../config', () => ({
  getAppConfig: vi.fn(),
  getControledMihomoConfig: vi.fn(),
  getProfileItem: vi.fn(),
  patchControledMihomoConfig: vi.fn(),
  manageSmartOverride: vi.fn()
}))

vi.mock('../resolve/gistApi', () => ({ uploadRuntimeConfigIfChanged: vi.fn() }))
vi.mock('../resolve/trafficMonitor', () => ({ startMonitor: vi.fn() }))
vi.mock('../utils/init', () => ({ ensureRuntimeFiles: vi.fn(), safeShowErrorBox: vi.fn() }))
vi.mock('../utils/logger', () => ({
  managerLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('../utils/logFile', () => ({ createCoreLogWritableStream: vi.fn() }))
vi.mock('../utils/notification', () => ({
  dismissNotification: vi.fn(),
  showNotification: vi.fn()
}))
vi.mock('./mihomoApi', () => ({
  startMihomoTraffic: vi.fn(),
  startMihomoConnections: vi.fn(),
  startMihomoLogs: vi.fn(),
  startMihomoMemory: vi.fn(),
  stopMihomoConnections: vi.fn(),
  stopMihomoTraffic: vi.fn(),
  stopMihomoLogs: vi.fn(),
  stopMihomoMemory: vi.fn(),
  patchMihomoConfig: vi.fn(),
  mihomoHotReloadConfig: vi.fn(),
  getAxios: vi.fn()
}))
vi.mock('./factory', () => ({ generateProfile: vi.fn(), getRuntimeConfig: vi.fn() }))
vi.mock('./dnsOverrideGuard', () => ({ syncControlDnsAfterApply: vi.fn() }))
vi.mock('./smartModel', () => ({ syncSmartModelToTestDir: vi.fn() }))
vi.mock('./permissions', () => ({
  checkAdminRestartForTun: vi.fn(),
  getSessionAdminStatus: vi.fn(() => true),
  setStopCoreBeforeAdminRestart: vi.fn(),
  initAdminStatus: vi.fn(),
  checkAdminPrivileges: vi.fn(),
  checkMihomoCorePermissions: vi.fn(),
  checkHighPrivilegeCore: vi.fn(),
  grantTunPermissions: vi.fn(),
  restartAsAdmin: vi.fn(),
  requestTunPermissions: vi.fn(),
  showTunPermissionDialog: vi.fn(),
  showErrorDialog: vi.fn(),
  checkTunPermissions: vi.fn(),
  manualGrantCorePermition: vi.fn()
}))
vi.mock('./process', () => ({
  cleanupSocketFile: vi.fn(),
  cleanupWindowsNamedPipes: vi.fn(),
  validateWindowsPipeAccess: vi.fn(),
  waitForCoreReady: vi.fn(),
  verifyProcessOwner: vi.fn()
}))
vi.mock('./dns', () => ({
  setPublicDNS: vi.fn(),
  recoverDNS: vi.fn(),
  getDefaultDevice: vi.fn()
}))

describe('core Go memory governance helpers', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('computes bounded GOMEMLIMIT from available memory', async () => {
    const { computeDefaultGoMemLimit } = await import('./manager')
    const MiB = 1024 * 1024

    expect(computeDefaultGoMemLimit(256 * MiB)).toBe('128MiB')
    expect(computeDefaultGoMemLimit(512 * MiB)).toBe('128MiB')
    expect(computeDefaultGoMemLimit(1024 * MiB)).toBe('256MiB')
    expect(computeDefaultGoMemLimit(2048 * MiB)).toBe('384MiB')
    expect(computeDefaultGoMemLimit(8192 * MiB)).toBe('384MiB')
  })

  it('injects default GOMEMLIMIT and GOGC while respecting overrides', async () => {
    const { buildCoreEnv } = await import('./manager')
    const GiB = 1024 * 1024 * 1024

    const defaultEnv = buildCoreEnv('/var/lib/ppgw/work', undefined, {}, GiB)
    expect(defaultEnv.GOMEMLIMIT).toBe('256MiB')
    expect(defaultEnv.GOGC).toBe('50')
    expect(defaultEnv.SAFE_PATHS?.split(path.delimiter)).toContain('/var/lib/ppgw/work')

    const ppgwOverrideEnv = buildCoreEnv(
      undefined,
      undefined,
      { PPGW_CORE_GOMEMLIMIT: '192MiB', PPGW_CORE_GOGC: '40' },
      GiB
    )
    expect(ppgwOverrideEnv.GOMEMLIMIT).toBe('192MiB')
    expect(ppgwOverrideEnv.GOGC).toBe('40')

    const explicitGoEnv = buildCoreEnv(
      undefined,
      undefined,
      {
        GOMEMLIMIT: '512MiB',
        GOGC: '100',
        PPGW_CORE_GOMEMLIMIT: '192MiB',
        PPGW_CORE_GOGC: '40'
      },
      GiB
    )
    expect(explicitGoEnv.GOMEMLIMIT).toBe('512MiB')
    expect(explicitGoEnv.GOGC).toBe('100')
  })

  it('preserves ENOENT error details when checking a missing core binary', async () => {
    const { checkProfileConfig } = await import('./manager')
    await expect(
      checkProfileConfig('/tmp/nonexistent-config.yaml', 'mihomo-alpha')
    ).rejects.toThrow(/ENOENT/)
  })
})
