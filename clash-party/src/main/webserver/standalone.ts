import path from 'path'
import { fileURLToPath } from 'url'
import {
  applianceFactoryReset,
  applianceGetAuthStatus,
  applianceReboot,
  applianceSetSsh,
  applianceSetWebPassword,
  gatewayApplyConfig,
  gatewayGetConfig,
  gatewayGetStatus,
  sysnetApplyConfig,
  sysnetGetConfig,
  sysnetResetDhcp
} from '../gateway'
import { DEFAULT_SIDER_ORDER } from '../../shared/appConfig'
import { getActiveWebServerPort, ptyClose, ptyStart, ptyWrite, startWebServer } from './index'

const moduleDir =
  typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url))

const standaloneHandlers: Record<string, (...args: unknown[]) => Promise<unknown> | unknown> = {
  platform: () => process.platform,
  getVersion: () => '1.0.0-ppgw',
  getAppConfig: () => ({
    language: 'zh-CN',
    appTheme: 'dark',
    siderOrder: DEFAULT_SIDER_ORDER,
    siderWidth: 250,
    useWindowFrame: false
  }),
  patchAppConfig: () => undefined,
  getControledMihomoConfig: () => ({
    mode: 'rule',
    ipv6: false,
    'log-level': 'info',
    'socks-port': 1080,
    'allow-lan': false,
    tun: { enable: false }
  }),
  getProfileConfig: () => ({ items: [] }),
  getOverrideConfig: () => ({ items: [] }),
  getPluginConfig: () => ({ items: [] }),
  mihomoGroups: () => [],
  mihomoRules: () => ({ rules: [] }),
  applyTheme: () => undefined,
  setNativeTheme: () => undefined,
  setTitleBarOverlay: () => undefined,
  isAlwaysOnTop: () => false,
  getKioskInternalToken: () => '',
  getWebServerPort: () => getActiveWebServerPort(),
  startSubStoreServer: () => undefined,
  stopSubStoreServer: () => undefined,
  restartSubStoreServer: () => undefined,
  downloadSubStore: () => undefined,
  getSubStoreStatus: () => ({
    enabled: true,
    running: false,
    backendPort: null,
    useCustomBackend: false,
    customBackendUrl: '',
    allowLan: true,
    useProxy: false,
    token: 'standalone-dev-token',
    activeLanIp: '127.0.0.1'
  }),
  resetSubStoreToken: () => 'standalone-dev-token',
  subStoreSubs: () => [],
  subStoreCollections: () => [],
  subStoreFiles: () => [],
  ptyStart: (sessionId) => ptyStart(String(sessionId || 'default')),
  ptyWrite: (sessionId, data) => ptyWrite(String(sessionId || 'default'), String(data || '')),
  ptyClose: (sessionId) => ptyClose(String(sessionId || 'default')),
  gatewayGetStatus: () => gatewayGetStatus(),
  gatewayGetConfig: () => gatewayGetConfig(),
  gatewayApplyConfig: (patch) => gatewayApplyConfig(patch as Record<string, unknown>),
  sysnetGetConfig: () => sysnetGetConfig(),
  sysnetApplyConfig: (cfg) => sysnetApplyConfig(cfg as never),
  sysnetResetDhcp: () => sysnetResetDhcp(),
  applianceSetSsh: (req) => applianceSetSsh(req as never),
  applianceGetAuthStatus: () => applianceGetAuthStatus(),
  applianceSetWebPassword: (cur, next) =>
    applianceSetWebPassword(String(cur || ''), String(next || '')),
  applianceFactoryReset: () => applianceFactoryReset(),
  applianceReboot: () => applianceReboot()
}

async function main(): Promise<void> {
  const port = Number(process.env.PPGW_WEB_PORT || 18080)
  const host = process.env.PPGW_WEB_HOST || '127.0.0.1'
  const rendererDir =
    process.env.PPGW_RENDERER_DIST || path.resolve(moduleDir, '../../../out/renderer')

  await startWebServer({
    port,
    host,
    rendererDir,
    invokeIpc: async (channel, args) => {
      const fn = standaloneHandlers[channel]
      if (!fn) {
        throw new Error(`Unknown standalone IPC handler: ${channel}`)
      }
      return await fn(...args)
    }
  })

  process.stdout.write(`PPGW Web IPC Server listening on http://${host}:${port}\n`)
}

main().catch((err) => {
  process.stderr.write(`Fatal standalone webserver error: ${err}\n`)
  process.exit(1)
})
