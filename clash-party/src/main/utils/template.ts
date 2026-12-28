import {
  DEFAULT_CONTROL_DNS,
  DEFAULT_CONTROL_SNIFF,
  DEFAULT_ENABLE_TRAFFIC_LOGGER,
  DEFAULT_MIHOMO_DNS_CONFIG,
  DEFAULT_MIHOMO_LAN_ALLOWED_IPS,
  DEFAULT_MIHOMO_PORTS,
  DEFAULT_MIHOMO_SKIP_AUTH_PREFIXES,
  DEFAULT_MIHOMO_SNIFFER_CONFIG,
  DEFAULT_MIHOMO_TUN_CONFIG,
  DEFAULT_NAMESERVER_POLICY,
  DEFAULT_NETWORK_INFO_CARD_ORDER,
  DEFAULT_SIDER_ORDER,
  DEFAULT_YAML_MAX_ALIAS_COUNT,
  getDefaultMihomoTunDevice,
  DEFAULT_USE_NAMESERVER_POLICY
} from '../../shared/appConfig'

const isDockerMode = process.env.PPGW_DOCKER === '1'
const isHeadlessGateway =
  isDockerMode ||
  process.env.PPGW_HEADLESS === '1' ||
  process.env.PPGW_KIOSK === '1' ||
  process.env.PPGW_PURE_NODE === '1'
const DOCKER_HIDDEN_SIDER_CARDS = new Set<SiderCardKey>(['gateway', 'sysnet', 'sbweb'])

export const defaultConfig: IAppConfig = {
  useSubStore: true,
  subStoreAllowLan: true,
  subStoreToken: '',
  useCustomSubStore: false,
  customSubStoreUrl: '',
  useProxyInSubStore: false,
  subStoreBackendSyncCron: '',
  subStoreBackendDownloadCron: '',
  subStoreBackendUploadCron: '',
  substoreCardStatus: 'col-span-1',
  gatewayCardStatus: 'col-span-1',
  sysnetCardStatus: 'col-span-1',
  sbwebCardStatus: 'col-span-1',
  tesseraCardStatus: isDockerMode ? 'col-span-2' : 'col-span-1',
  applianceCardStatus: 'col-span-2',
  mcpEnabled: false,
  mcpPort: 28765,
  mcpToken: '',
  core: 'mihomo-smart',
  enableSmartCore: true,
  enableSmartOverride: true,
  smartCoreUseLightGBM: true,
  smartCoreCollectData: false,
  silentStart: false,
  appTheme: 'system',
  useWindowFrame: false,
  proxyInTray: true,
  showCurrentProxyInTray: false,
  enableTrafficLogger: DEFAULT_ENABLE_TRAFFIC_LOGGER,
  trayProxyGroupStyle: 'default',
  disableTrayIconColor: false,
  trayTrafficTextColor: 'auto',
  customTrayIcon: '',
  customTrayIcons: {},
  maxLogDays: 7,
  maxLogFileSize: 10,
  disableAppLog: false,
  disableCoreLog: false,
  proxyCols: 'auto',
  connectionDirection: 'asc',
  connectionOrderBy: 'time',
  autoQuitWithoutCore: false,
  autoQuitWithoutCoreDelay: 60,
  autoQuitWithoutCoreMode: 'core',
  proxyDisplayMode: 'simple',
  proxyDisplayOrder: 'default',
  autoCheckUpdate: true,
  autoUpdateProfileOnStart: true,
  silentUpdate: true,
  autoCloseConnection: true,
  autoCloseConnectionOnlyGroup: false,
  subscriptionTimeout: 30000,
  yamlMaxAliasCount: DEFAULT_YAML_MAX_ALIAS_COUNT,
  gistAgeEncrypt: false,
  gistAgeRecipient: '',
  gistAgeSecretKey: '',
  networkLatencyTargets: [],
  networkInfoCardOrder: DEFAULT_NETWORK_INFO_CARD_ORDER,
  useNameserverPolicy: DEFAULT_USE_NAMESERVER_POLICY,
  controlDns: isDockerMode ? true : DEFAULT_CONTROL_DNS,
  disableDnsOverrideGuard: false,
  controlSniff: DEFAULT_CONTROL_SNIFF,
  floatingWindowCompatMode: true,
  disableHardwareAcceleration: false,
  hideConnectionCardWave: false,
  nameserverPolicy: DEFAULT_NAMESERVER_POLICY,
  siderOrder: isDockerMode
    ? DEFAULT_SIDER_ORDER.filter((key) => !DOCKER_HIDDEN_SIDER_CARDS.has(key))
    : DEFAULT_SIDER_ORDER,
  lastSelectedSiderCard: 'proxy',
  siderWidth: 250,
  sysProxy: { enable: false, mode: 'manual' },
  triggerMainWindowBehavior: 'show',
  showMixedPort: DEFAULT_MIHOMO_PORTS.mixed,
  enableMixedPort: true,
  showSocksPort: DEFAULT_MIHOMO_PORTS.socks,
  enableSocksPort: !isDockerMode,
  showHttpPort: DEFAULT_MIHOMO_PORTS.http,
  enableHttpPort: !isDockerMode,
  showRedirPort: DEFAULT_MIHOMO_PORTS.redir,
  enableRedirPort: false,
  showTproxyPort: DEFAULT_MIHOMO_PORTS.tproxy,
  enableTproxyPort: false,
  testProfileOnStart: true,
  coreStartupMode: 'log',
  useHotReloadProfile: false,
  hotReloadProfileAutoCloseConnection: false
}

export const defaultControledMihomoConfig: Partial<IMihomoConfig> = {
  'external-controller': '',
  'external-ui': '',
  'external-ui-url': 'https://github.com/Zephyruso/zashboard/releases/latest/download/dist.zip',
  ipv6: true,
  mode: 'rule',
  'mixed-port': DEFAULT_MIHOMO_PORTS.mixed,
  'socks-port': isDockerMode ? 0 : DEFAULT_MIHOMO_PORTS.socks,
  port: isDockerMode ? 0 : DEFAULT_MIHOMO_PORTS.http,
  'redir-port': DEFAULT_MIHOMO_PORTS.redir,
  'tproxy-port': DEFAULT_MIHOMO_PORTS.tproxy,
  'allow-lan': isDockerMode,
  'unified-delay': true,
  'tcp-concurrent': false,
  'log-level': isHeadlessGateway ? 'warning' : 'info',
  'find-process-mode': isHeadlessGateway ? 'off' : 'strict',
  'bind-address': '*',
  'lan-allowed-ips': DEFAULT_MIHOMO_LAN_ALLOWED_IPS,
  'lan-disallowed-ips': [],
  authentication: [],
  'skip-auth-prefixes': DEFAULT_MIHOMO_SKIP_AUTH_PREFIXES,
  tun: {
    ...DEFAULT_MIHOMO_TUN_CONFIG,
    device: getDefaultMihomoTunDevice(process.platform)
  },
  dns: DEFAULT_MIHOMO_DNS_CONFIG,
  sniffer: DEFAULT_MIHOMO_SNIFFER_CONFIG,
  profile: {
    'store-selected': true,
    'store-fake-ip': true
  },
  'geo-auto-update': false,
  'geo-update-interval': 24,
  // Smart 内核自带的 LightGBM 模型更新器，默认值与内核一致（关闭 / 72 小时 /
  // 空地址即用内核内置地址）。非 Smart 内核会忽略这几个键。
  'lgbm-auto-update': false,
  'lgbm-update-interval': 72,
  'lgbm-url': '',
  'geodata-mode': false,
  'geox-url': {
    geoip: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip-lite.dat',
    geosite: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat',
    mmdb: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.metadb',
    asn: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/GeoLite2-ASN.mmdb'
  }
}

export const DEFAULT_EXAMPLE_PROFILE_ITEM: IProfileItem = {
  id: 'default',
  name: '默认示例配置 (Default)',
  type: 'local',
  interval: 0,
  override: [],
  useProxy: false,
  allowFixedInterval: false,
  autoUpdate: false,
  updated: 0
}

export const defaultProfileConfig: IProfileConfig = {
  current: 'default',
  items: [DEFAULT_EXAMPLE_PROFILE_ITEM]
}

export const defaultOverrideConfig: IOverrideConfig = {
  items: []
}

export const defaultProfile: Partial<IMihomoConfig> = {
  proxies: [],
  'proxy-groups': [
    {
      name: 'PROXY',
      type: 'select',
      proxies: ['DIRECT', 'REJECT']
    },
    {
      name: 'FINAL',
      type: 'select',
      proxies: ['PROXY', 'DIRECT']
    }
  ],
  rules: [
    'DOMAIN-SUFFIX,local,DIRECT',
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
    'GEOSITE,cn,DIRECT',
    'DOMAIN-SUFFIX,cn,DIRECT',
    'DOMAIN-SUFFIX,baidu.com,DIRECT',
    'DOMAIN-SUFFIX,qq.com,DIRECT',
    'DOMAIN-SUFFIX,taobao.com,DIRECT',
    'DOMAIN-SUFFIX,bilibili.com,DIRECT',
    'DOMAIN-SUFFIX,apple.com,DIRECT',
    'DOMAIN-SUFFIX,microsoft.com,DIRECT',
    'DOMAIN-SUFFIX,github.com,PROXY',
    'DOMAIN-SUFFIX,githubusercontent.com,PROXY',
    'DOMAIN-SUFFIX,google.com,PROXY',
    'DOMAIN-SUFFIX,googleapis.com,PROXY',
    'DOMAIN-SUFFIX,youtube.com,PROXY',
    'DOMAIN-SUFFIX,openai.com,PROXY',
    'DOMAIN-SUFFIX,cloudflare.com,PROXY',
    'GEOIP,CN,DIRECT,no-resolve',
    'MATCH,FINAL'
  ]
}
