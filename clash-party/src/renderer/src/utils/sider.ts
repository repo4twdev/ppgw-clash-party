import { DEFAULT_SIDER_ORDER } from '../../../shared/appConfig'
import { isDockerRuntime } from './webIpc'

export const SIDER_CARD_KEYS: SiderCardKey[] = DEFAULT_SIDER_ORDER

const DOCKER_HIDDEN_SIDER_KEYS = new Set<SiderCardKey>(['gateway', 'sysnet', 'sbweb', 'tessera'])

export function getActiveSiderKeys(): SiderCardKey[] {
  if (!isDockerRuntime()) return SIDER_CARD_KEYS
  return SIDER_CARD_KEYS.filter((key) => !DOCKER_HIDDEN_SIDER_KEYS.has(key))
}

export const SIDER_CARD_ROUTES: Record<SiderCardKey, string> = {
  gateway: '/gateway',
  sysnet: '/sysnet',
  sbweb: '/sbweb',
  tessera: '/tessera',
  appliance: '/appliance',
  sysproxy: '/sysproxy',
  tun: '/tun',
  profile: '/profiles',
  substore: '/substore',
  proxy: '/proxies',
  rule: '/rules',
  resource: '/resources',
  override: '/override',
  connection: '/connections',
  mihomo: '/mihomo',
  dns: '/dns',
  sniff: '/sniffer',
  log: '/logs',
  network: '/network',
  usage: '/traffic'
}

export function mergeSiderOrder(saved: string[] = []): SiderCardKey[] {
  const activeKeys = getActiveSiderKeys()
  const valid = saved.filter((key): key is SiderCardKey => activeKeys.includes(key as SiderCardKey))
  const missing = activeKeys.filter((key) => !valid.includes(key))
  return [...valid, ...missing]
}

export function getSiderCardRoute(card?: string): string {
  const activeKeys = getActiveSiderKeys()
  if (!card || !activeKeys.includes(card as SiderCardKey)) {
    return SIDER_CARD_ROUTES.proxy
  }
  return SIDER_CARD_ROUTES[card as SiderCardKey]
}

export function getSiderCardByPath(pathname: string): SiderCardKey | undefined {
  return getActiveSiderKeys().find((key) => SIDER_CARD_ROUTES[key] === pathname)
}

export function getSiderCardClassName(
  match: boolean,
  disableAnimations: boolean,
  isDragging: boolean
): string {
  const classes = ['sider-card']
  if (match) {
    classes.push('bg-primary')
  }
  if (!disableAnimations && isDragging) {
    classes.push('scale-[0.95]', 'tap-highlight-transparent')
  }
  return classes.join(' ')
}
