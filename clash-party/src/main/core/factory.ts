import { copyFile, mkdir, readFile, stat } from 'fs/promises'
import vm from 'vm'
import { existsSync, writeFileSync } from 'fs'
import path from 'path'
import { isIP } from 'net'
import {
  getControledMihomoConfig,
  getProfileConfig,
  getProfile,
  getProfileItem,
  getOverride,
  getOverrideItem,
  getOverrideConfig,
  getAppConfig
} from '../config'
import {
  mihomoProfileWorkDir,
  mihomoWorkConfigPath,
  mihomoWorkDir,
  overridePath,
  rulePath
} from '../utils/dirs'
import { parse, stringify } from '../utils/yaml'
import { deepMerge } from '../utils/merge'
import { createLogger } from '../utils/logger'
import { decryptAgeContent } from '../utils/age'
import {
  DEFAULT_CONTROL_DNS,
  DEFAULT_CONTROL_SNIFF,
  DEFAULT_MIHOMO_DNS_CONFIG,
  DEFAULT_MIHOMO_SNIFFER_CONFIG,
  DEFAULT_MIHOMO_TUN_CONFIG
} from '../../shared/appConfig'
import { DEFAULT_GATEWAY_CONFIG, type IGatewayConfig } from '../../shared/gateway'
import { atomicWriteFile } from '../utils/safeFile'
import { compileLocalRuntime } from '../local/service'
import { isLocalProfile } from '../../shared/local-config'
import {
  agentGetGatewayConfig,
  agentGetTesseraSummary,
  isDockerMode
} from '../gateway/agentClient'
import {
  extractRemoteHost,
  readTesseraConfigSummary,
  resolveTesseraConfigPath,
  type ITesseraConfigSummary
} from '../gateway/dockerTessera'
import { applyGatewayDnsBurn } from '../gateway/dnsBurn'
import { evaluateDnsOverrideGuard, type DnsOverrideGuardResult } from './dnsOverrideGuard'

const factoryLogger = createLogger('Factory')
const SMART_OVERRIDE_ID = 'smart-core-override'

let runtimeConfigStr: string = ''
let runtimeConfig: IMihomoConfig = {} as IMihomoConfig

interface GenerateProfileOptions {
  profileId?: string
  baseProfile?: IMihomoConfig
  ageSecretKey?: string
  profileOverrideIds?: string[]
  // 调用方已读取的全局 override id 集合：给出时不再自行读取，生成所用的集合与调用方记录的完全一致
  //（插件订阅校验用它把"参与校验的集合"绑定到校验本身）
  globalOverrideIds?: string[]
  outputPath?: string
  updateRuntimeConfig?: boolean
}

export interface GenerateProfileResult {
  profileId: string | undefined
  // 随本次配置成功应用后同步。
  dnsGuard: DnsOverrideGuardResult
}

export async function globalOverrideIdsNow(): Promise<string[]> {
  const { items = [] } = (await getOverrideConfig()) || {}
  return items.filter((item) => item.global).map((item) => item.id)
}

// 辅助函数：处理带偏移量的规则
function processRulesWithOffset(ruleStrings: string[], currentRules: string[], isAppend = false) {
  const normalRules: string[] = []
  const rules = [...currentRules]

  ruleStrings.forEach((ruleStr) => {
    const parts = ruleStr.split(',')
    const firstPartIsNumber =
      !isNaN(Number(parts[0])) && parts[0].trim() !== '' && parts.length >= 3

    if (firstPartIsNumber) {
      const offset = parseInt(parts[0])
      const rule = parts.slice(1).join(',')

      if (isAppend) {
        // 后置规则的插入位置计算
        const insertPosition = Math.max(0, rules.length - Math.min(offset, rules.length))
        rules.splice(insertPosition, 0, rule)
      } else {
        // 前置规则的插入位置计算
        const insertPosition = Math.min(offset, rules.length)
        rules.splice(insertPosition, 0, rule)
      }
    } else {
      normalRules.push(ruleStr)
    }
  })

  return { normalRules, insertRules: rules }
}

/**
 * 确保在启用特定条件（如 Smart 覆写）且启用了 TUN 模式时，将代理服务器的 IP 地址添加到路由排除列表中，以避免路由回环。
 * 该函数会遍历配置中的所有代理节点，提取出服务器的 IP 地址（支持 IPv4/IPv6），并将其转换为对应的 CIDR 格式（IPv4: /32, IPv6: /128）。
 *
 * @param profile 当前的 Mihomo 配置对象
 * @param enabled 是否需要执行排除逻辑（通常为是否启用了 Smart 核心覆写）
 * @returns 此次新添加到排除列表中的网段/IP 数组
 */
function ensureSmartProxyServerTunExclude(profile: IMihomoConfig, enabled: boolean): string[] {
  if (!enabled || profile.tun?.enable !== true || !Array.isArray(profile.proxies)) return []

  const routeExcludeAddress = Array.isArray(profile.tun['route-exclude-address'])
    ? [...profile.tun['route-exclude-address']]
    : []
  profile.tun['route-exclude-address'] = routeExcludeAddress

  const existing = new Set(routeExcludeAddress.map((address) => address.trim().toLowerCase()))
  const added: string[] = []

  for (const proxy of profile.proxies as unknown[]) {
    if (!proxy || typeof proxy !== 'object') continue

    const server = (proxy as Record<string, unknown>).server
    if (typeof server !== 'string' && typeof server !== 'number') continue

    const host = String(server)
      .trim()
      .replace(/^\[(.*)\]$/, '$1')
      .toLowerCase()
    const ipVersion = isIP(host)
    if (!ipVersion) continue

    const cidr = ipVersion === 4 ? `${host}/32` : `${host}/128`
    if (existing.has(host) || existing.has(cidr)) continue

    routeExcludeAddress.push(cidr)
    existing.add(cidr)
    added.push(cidr)
  }

  return added
}

const BASE_GATEWAY_FAKE_IP_FILTER = [
  '*',
  '+.lan',
  '+.local',
  '+.home.arpa',
  'localhost.ptlogin2.qq.com',
  'time.*.com',
  'ntp.*.com',
  '+.msftconnecttest.com',
  '+.msftncsi.com'
]

const MANAGED_GATEWAY_LISTENER_NAMES = new Set([
  'ppgw-loopback-socks',
  'ppgw-mihomo-tproxy',
  'ppgw-openport-mixed'
])

function parseOpenportAuthUsers(
  rawAuth: string
): Array<{ username: string; password: string }> | undefined {
  const trimmed = rawAuth.trim()
  const sep = trimmed.indexOf(':')
  if (sep <= 0) return undefined
  return [{ username: trimmed.slice(0, sep), password: trimmed.slice(sep + 1) }]
}

function normalizeMihomoDnsServer(raw: string, fallback: string): string {
  const s = raw.trim()
  if (!s) return fallback
  if (s.includes('://')) return s
  const v = isIP(s)
  if (v === 4) return `${s}:53`
  if (v === 6) return `[${s}]:53`
  return s
}

function normalizeFakeIpDomainEntry(raw: string): string | null {
  const t = raw.trim()
  if (!t || t.startsWith('#')) return null
  const stripped = t.replace(/^\+\.|^\./, '')
  if (!stripped) return null
  return `+.${stripped}`
}

export { readTesseraConfigSummary }

export function readTesseraRemoteDomains(configPath = resolveTesseraConfigPath()): string[] {
  return readTesseraConfigSummary(configPath).domains
}

async function resolveTesseraConfigSummary(): Promise<ITesseraConfigSummary> {
  const local = readTesseraConfigSummary(resolveTesseraConfigPath())
  if (
    isDockerMode() ||
    local.domains.length > 0 ||
    local.decoders.length > 0 ||
    local.groups.length > 0 ||
    process.env.PPGW_TESSERA_CONFIG
  ) {
    return local
  }
  const fromAgent = await agentGetTesseraSummary()
  const mergedDomains = new Set<string>()
  for (const d of fromAgent.domains) {
    const host = extractRemoteHost(d)
    if (host) mergedDomains.add(host)
  }
  const cleanNames = (items: string[]): string[] => {
    const out: string[] = []
    for (const raw of items) {
      const t = raw.trim()
      if (t && !out.includes(t)) out.push(t)
    }
    return out
  }
  return {
    domains: Array.from(mergedDomains).sort(),
    decoders: cleanNames(fromAgent.decoders),
    groups: cleanNames(fromAgent.groups)
  }
}

const BUILTIN_GROUP_TARGETS = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'])

export interface ManagedTesseraPlan {
  groupName: string
  autoNodeName: string
  pinnedNodes: Array<{ name: string; target: string }>
  allProxyNames: string[]
  allOutbounds: string[]
}

export function buildManagedTesseraPlan(
  summary?: Pick<ITesseraConfigSummary, 'decoders' | 'groups'>
): ManagedTesseraPlan {
  const pinnedNodes: Array<{ name: string; target: string }> = []
  const seenTargets = new Set<string>()
  const pushTarget = (raw: string): void => {
    const t = raw.trim()
    if (!t || t.length > 200 || seenTargets.has(t)) return
    seenTargets.add(t)
    pinnedNodes.push({ name: `TESSERA-${t}`, target: t })
  }
  for (const dec of summary?.decoders || []) pushTarget(dec)
  for (const grp of summary?.groups || []) pushTarget(grp)

  const groupName = 'TESSERA'
  const autoNodeName = 'TESSERA-AUTO'
  const allProxyNames = [autoNodeName, ...pinnedNodes.map((n) => n.name)]
  const allOutbounds = [groupName, ...allProxyNames]
  return { groupName, autoNodeName, pinnedNodes, allProxyNames, allOutbounds }
}

export async function resolveActiveTesseraRuntimeContext(): Promise<{
  enabled: boolean
  gwCfg: IGatewayConfig
  summary: ITesseraConfigSummary
  plan: ManagedTesseraPlan
}> {
  const emptySummary: ITesseraConfigSummary = { domains: [], decoders: [], groups: [] }
  const gwCfg = await agentGetGatewayConfig()
  if (!gwCfg.tessera_enable || gwCfg.tessera_mihomo_node === false) {
    return {
      enabled: false,
      gwCfg,
      summary: emptySummary,
      plan: buildManagedTesseraPlan(emptySummary)
    }
  }
  const summary = await resolveTesseraConfigSummary()
  return {
    enabled: true,
    gwCfg,
    summary,
    plan: buildManagedTesseraPlan(summary)
  }
}

const REGION_MATCHERS: Array<{ code: string; re: RegExp }> = [
  { code: 'HK', re: /(?:🇭🇰|香港|hong\s*kong|(?<![a-z])hk(?![a-z]))/i },
  { code: 'JP', re: /(?:🇯🇵|日本|japan|(?<![a-z])jp(?![a-z]))/i },
  { code: 'US', re: /(?:🇺🇸|美国|美國|united\s*states|(?<![a-z])us(?:a|[-_]?(?:west|east)|[-_][we])?(?![a-z]))/i },
  { code: 'SG', re: /(?:🇸🇬|新加坡|狮城|獅城|singapore|(?<![a-z])sg(?![a-z]))/i },
  { code: 'TW', re: /(?:🇹🇼|台湾|台灣|taiwan|(?<![a-z])tw(?![a-z]))/i },
  { code: 'KR', re: /(?:🇰🇷|韩国|韓國|korea|(?<![a-z])kr(?![a-z]))/i },
  { code: 'UK', re: /(?:🇬🇧|英国|英國|united\s*kingdom|britain|(?<![a-z])(?:uk|gb)(?![a-z]))/i },
  { code: 'DE', re: /(?:🇩🇪|德国|德國|germany|(?<![a-z])de(?![a-z]))/i }
]

export function detectSingleRegionCode(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return null
  let matched: string | null = null
  for (const { code, re } of REGION_MATCHERS) {
    if (re.test(trimmed)) {
      if (matched !== null && matched !== code) {
        return null
      }
      matched = code
    }
  }
  return matched
}

export function applyTesseraMihomoNode(
  profile: IMihomoConfig,
  gwCfg: IGatewayConfig,
  summary?: Pick<ITesseraConfigSummary, 'decoders' | 'groups'>
): void {
  if (!gwCfg.tessera_enable || gwCfg.tessera_mihomo_node === false) {
    return
  }
  const socksPort = Number(gwCfg.tessera_socks_port) || 10800
  const plan = buildManagedTesseraPlan(summary)

  const proxies = Array.isArray(profile.proxies)
    ? ([...profile.proxies] as Array<Record<string, unknown>>)
    : []
  const existingProxyNames = new Set(
    proxies
      .filter((p) => p && typeof p === 'object')
      .map((p) => String(p.name || '').trim())
      .filter(Boolean)
  )

  const ensureSocksNode = (nodeName: string, targetUsername?: string): void => {
    if (existingProxyNames.has(nodeName)) {
      return
    }
    existingProxyNames.add(nodeName)
    proxies.push({
      name: nodeName,
      type: 'socks5',
      server: '127.0.0.1',
      port: socksPort,
      udp: true,
      ...(targetUsername ? { username: targetUsername, password: '1' } : {})
    })
  }

  // 1. Inject TESSERA-AUTO + per-decoder/per-group SOCKS5 proxies at top level
  ensureSocksNode(plan.autoNodeName)
  for (const { name, target } of plan.pinnedNodes) {
    ensureSocksNode(name, target)
  }
  profile.proxies = proxies as unknown as IMihomoConfig['proxies']

  const rawGroups = Array.isArray(profile['proxy-groups'])
    ? ([...profile['proxy-groups']] as Array<Record<string, unknown>>)
    : []
  const existingGroupNames = new Set(
    rawGroups
      .filter((g) => g && typeof g === 'object')
      .map((g) => String(g.name || '').trim())
      .filter(Boolean)
  )

  const canCreateTesseraGroup =
    !existingGroupNames.has(plan.groupName) && !existingProxyNames.has(plan.groupName)
  const groupTargetName = existingProxyNames.has(plan.groupName) ? plan.autoNodeName : plan.groupName

  // 2. Precision injection into existing `select` groups without filter/include-all
  const updatedGroups = rawGroups.map((grp) => {
    if (!grp || typeof grp !== 'object') return grp
    const gName = String(grp.name || '').trim()
    const gType = String(grp.type || '').toLowerCase()
    if (gName === plan.groupName || gType !== 'select') {
      return grp
    }
    // Preserve groups using native regex/include-all filtering so Mihomo matches TESSERA-<region> natively
    if (
      grp.filter ||
      grp['exclude-filter'] ||
      grp['include-all'] ||
      grp['include-all-proxies'] ||
      grp['include-all-providers']
    ) {
      return grp
    }

    const entries = Array.isArray(grp.proxies) ? grp.proxies.map((x) => String(x)) : []
    const hasUseProviders = Array.isArray(grp.use) && grp.use.length > 0
    const hasSelectableNode = entries.some((x) => !BUILTIN_GROUP_TARGETS.has(x.toUpperCase()))
    const isFreshDefaultProxy =
      gName.toUpperCase() === 'PROXY' &&
      entries.length > 0 &&
      !hasSelectableNode &&
      !hasUseProviders

    if (!hasSelectableNode && !hasUseProviders && !isFreshDefaultProxy) {
      return grp
    }

    const grpRegion = detectSingleRegionCode(gName)
    let candidates: string[]
    if (grpRegion !== null) {
      candidates = plan.pinnedNodes
        .filter((n) => detectSingleRegionCode(n.target) === grpRegion)
        .map((n) => n.name)
    } else {
      candidates = [groupTargetName, ...plan.pinnedNodes.map((n) => n.name)]
    }

    const dedupCandidates: string[] = []
    for (const c of candidates) {
      if (c && !entries.includes(c) && !dedupCandidates.includes(c)) {
        dedupCandidates.push(c)
      }
    }
    if (dedupCandidates.length === 0) {
      return grp
    }

    return {
      ...grp,
      proxies: isFreshDefaultProxy
        ? [...dedupCandidates, ...entries]
        : [...entries, ...dedupCandidates]
    }
  })

  // 3. Inject dedicated `TESSERA` select group if neither proxy nor group already claims that name
  if (canCreateTesseraGroup) {
    const tesseraGroup: Record<string, unknown> = {
      name: plan.groupName,
      type: 'select',
      proxies: [plan.autoNodeName, ...plan.pinnedNodes.map((n) => n.name)]
    }
    const insertIdx = updatedGroups.length >= 1 ? 1 : 0
    updatedGroups.splice(insertIdx, 0, tesseraGroup)
  }

  profile['proxy-groups'] = updatedGroups as unknown as IMihomoConfig['proxy-groups']
}

function filterManagedGatewayListeners(
  rawListeners: IMihomoConfig['listeners'],
  reservedPorts: Set<number>
): Record<string, unknown>[] {
  if (!Array.isArray(rawListeners)) return []
  return rawListeners.filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      !MANAGED_GATEWAY_LISTENER_NAMES.has(String(item.name || '')) &&
      !reservedPorts.has(Number(item.port))
  )
}

function applyMihomoTproxyGatewayProfile(
  profile: IMihomoConfig,
  gwCfg: IGatewayConfig,
  tesseraSummary?: Pick<ITesseraConfigSummary, 'domains'>
): void {
  const userListeners = filterManagedGatewayListeners(profile.listeners, new Set([1080, 1081]))
  const nextListeners: Record<string, unknown>[] = [
    {
      name: 'ppgw-mihomo-tproxy',
      type: 'tproxy',
      port: 1081,
      listen: '127.0.0.1',
      udp: Boolean(gwCfg.udp_enable)
    }
  ]

  if (gwCfg.openport) {
    const openportUsers = parseOpenportAuthUsers(gwCfg.openport_auth || '')
    nextListeners.push({
      name: 'ppgw-openport-mixed',
      type: 'mixed',
      port: 1080,
      listen: '0.0.0.0',
      udp: true,
      ...(openportUsers ? { users: openportUsers } : {})
    })
  }
  profile.listeners = [...nextListeners, ...userListeners]

  const baseDns: IMihomoDNSConfig = {
    ...DEFAULT_MIHOMO_DNS_CONFIG,
    ...(profile.dns || {})
  }
  delete baseDns['fake-ip-filter-mode']

  const trustedPort = Number(gwCfg.dns_port) || 53
  const rawTrusted = gwCfg.dns_ip?.trim() || '223.5.5.5'
  const trustedIpVer = isIP(rawTrusted)
  const trustedDns =
    trustedIpVer === 4
      ? `${rawTrusted}:${trustedPort}`
      : trustedIpVer === 6
        ? `[${rawTrusted}]:${trustedPort}`
        : normalizeMihomoDnsServer(rawTrusted, '223.5.5.5:53')

  const defaultNameserver =
    Array.isArray(baseDns['default-nameserver']) && baseDns['default-nameserver'].length > 0
      ? [...baseDns['default-nameserver']]
      : [trustedDns]
  const nameserver =
    Array.isArray(baseDns.nameserver) && baseDns.nameserver.length > 0
      ? [...baseDns.nameserver]
      : [...(DEFAULT_MIHOMO_DNS_CONFIG.nameserver || [trustedDns])]

  const topology = gwCfg.topology?.trim() === 'standalone' ? 'standalone' : 'static_route'
  const fakeCidr = gwCfg.fake_cidr?.trim() || '7.0.0.0/8'

  const tesseraFakeIpDomains = gwCfg.tessera_enable
    ? (tesseraSummary?.domains || [])
        .map((d) => normalizeFakeIpDomainEntry(d))
        .filter((d): d is string => Boolean(d))
    : []

  let fakeIpFilter = Array.from(new Set([...BASE_GATEWAY_FAKE_IP_FILTER, ...tesseraFakeIpDomains]))
  let nameserverPolicy = baseDns['nameserver-policy']
    ? { ...baseDns['nameserver-policy'] }
    : undefined

  for (const dom of tesseraFakeIpDomains) {
    nameserverPolicy = {
      ...(nameserverPolicy || {}),
      [dom]: trustedDns
    }
  }

  if (topology === 'standalone') {
    const cnDns = normalizeMihomoDnsServer(gwCfg.cn_dns || '', '223.5.5.5:53')
    const customDomains = Array.isArray(gwCfg.direct_domains)
      ? gwCfg.direct_domains
          .map((d) => normalizeFakeIpDomainEntry(String(d)))
          .filter((d): d is string => Boolean(d))
      : []
    fakeIpFilter = Array.from(new Set([...fakeIpFilter, 'geosite:cn', ...customDomains]))
    nameserverPolicy = {
      ...(nameserverPolicy || {}),
      'geosite:cn': cnDns
    }
    for (const dom of customDomains) {
      nameserverPolicy[dom] = cnDns
    }
  }

  profile.dns = {
    ...baseDns,
    enable: true,
    listen: '0.0.0.0:53',
    ipv6: false,
    'enhanced-mode': 'fake-ip',
    'fake-ip-range': fakeCidr,
    'fake-ip-filter': fakeIpFilter,
    'default-nameserver': defaultNameserver,
    nameserver,
    ...(nameserverPolicy ? { 'nameserver-policy': nameserverPolicy } : {})
  }

  profile.sniffer = {
    ...DEFAULT_MIHOMO_SNIFFER_CONFIG,
    ...(profile.sniffer || {}),
    enable: true
  }
}

export async function generateProfile(
  pendingControledMihomoConfig?: Partial<IMihomoConfig>,
  options: GenerateProfileOptions = {}
): Promise<GenerateProfileResult> {
  // 第一阶段：并行读取互不依赖的配置（强制重读 profileConfig 完成后再进入第二阶段，保证缓存一致）。
  const [profileConfig, appConfig] = await Promise.all([getProfileConfig(true), getAppConfig()])
  const { current } = profileConfig
  const profileId = options.profileId ?? current
  // 第二阶段：仅依赖 profileId 的读取并行执行。
  const [currentProfileItem, overrideIds, fetchedControledMihomoConfig] = await Promise.all([
    getProfileItem(profileId),
    getOrderedOverrideIds(profileId, options.profileOverrideIds, options.globalOverrideIds),
    getControledMihomoConfig()
  ])
  const local = isLocalProfile(currentProfileItem)
  let baseProfile: IMihomoConfig
  if (local) {
    const result = await compileLocalRuntime()
    if (result.errors.length > 0) {
      throw new Error(`配置无效：\n${result.errors.join('\n')}`)
    }
    baseProfile = parse(result.yaml) as IMihomoConfig
  } else {
    baseProfile = options.baseProfile ?? (await getProfile(profileId))
  }
  const ageSecretKey = options.ageSecretKey ?? currentProfileItem?.ageSecretKey ?? ''
  let controledMihomoConfig = pendingControledMihomoConfig ?? fetchedControledMihomoConfig
  const {
    diffWorkDir: diffWorkDirSetting = false,
    controlDns: controlDnsSetting = DEFAULT_CONTROL_DNS,
    disableDnsOverrideGuard = false,
    controlSniff = DEFAULT_CONTROL_SNIFF,
    useNameserverPolicy
  } = appConfig
  const diffWorkDir = local ? false : diffWorkDirSetting
  // DNS 保护先于覆写和脚本处理，开关在内核应用成功后同步。本地配置的 DNS 由其模块自持，不参与保护。
  const dnsGuard = local
    ? { controlDns: false, autoDisabled: false, fingerprint: null, request: null }
    : evaluateDnsOverrideGuard(
        profileId ?? 'default',
        baseProfile,
        controlDnsSetting,
        options.updateRuntimeConfig !== false,
        !disableDnsOverrideGuard
      )
  const { controlDns } = dnsGuard
  const profileWithNormalOverride = await applyOverrides(
    baseProfile,
    overrideIds.normal,
    ageSecretKey
  )
  const profileWithRuleOverride = await applyRuleOverride(profileId, profileWithNormalOverride)
  const currentProfile = await applyOverrides(
    profileWithRuleOverride,
    overrideIds.smart,
    ageSecretKey
  )

  // 根据开关状态过滤控制配置
  controledMihomoConfig = { ...controledMihomoConfig }
  if (!controlDns) {
    delete controledMihomoConfig.dns
    delete controledMihomoConfig.hosts
  }
  if (!controlSniff) {
    delete controledMihomoConfig.sniffer
  }
  if (!useNameserverPolicy) {
    delete controledMihomoConfig?.dns?.['nameserver-policy']
  }

  const profile = deepMerge(currentProfile, controledMihomoConfig)
  // 关闭 DNS 覆写时，如果最终配置没有启用的 DNS 配置，清空 dns-hijack 避免请求被劫持但无法处理
  if (!controlDns && profile.tun && !profile.dns?.enable) {
    profile.tun = { ...profile.tun, 'dns-hijack': [] }
  }
  // Smart Override JS 早于受控 TUN 配置合并执行；最终配置写出前再排除代理服务器 IP。
  const addedProxyServerRouteExcludes = ensureSmartProxyServerTunExclude(
    profile,
    overrideIds.smart.length > 0
  )
  if (addedProxyServerRouteExcludes.length > 0) {
    factoryLogger.info(
      'Added Smart Override proxy server TUN route excludes',
      addedProxyServerRouteExcludes
    )
  }
  // 删除空的局域网允许列表，避免局域网访问异常
  if (!profile['lan-allowed-ips']?.length) {
    delete profile['lan-allowed-ips']
  }
  // WebUI 仅在外部控制器启用时有效；关闭面板时不向 Mihomo 写入下载地址。
  const partialProfile = profile as Partial<IMihomoConfig>
  if (profile['external-controller'] === '') {
    delete partialProfile['external-controller']
    delete partialProfile['external-ui']
    delete partialProfile['external-ui-url']
    delete partialProfile['external-controller-cors']
  } else if (profile['external-ui'] === '') {
    delete partialProfile['external-ui']
    delete partialProfile['external-ui-url']
  }
  const isDockerMode = process.env.PPGW_DOCKER === '1'
  profile['redir-port'] = 0
  profile['tproxy-port'] = 0
  profile.tun = { ...(profile.tun || DEFAULT_MIHOMO_TUN_CONFIG), enable: false }

  const skipAuth = new Set(profile['skip-auth-prefixes'] || [])
  skipAuth.add('127.0.0.1/32')
  skipAuth.add('::1/128')
  profile['skip-auth-prefixes'] = Array.from(skipAuth)

  if (isDockerMode) {
    profile['allow-lan'] = true
    if (profile['bind-address'] === '127.0.0.1' || profile['bind-address'] === 'localhost') {
      profile['bind-address'] = '*'
    }
    let gwCfg = DEFAULT_GATEWAY_CONFIG
    try {
      gwCfg = { ...DEFAULT_GATEWAY_CONFIG, ...(await agentGetGatewayConfig()) }
    } catch {
      // Fall back to default gateway config if agent state is unavailable
    }
    if (gwCfg.tessera_enable) {
      const tesseraPorts = new Set([
        Number(gwCfg.tessera_socks_port) || 10800,
        Number(gwCfg.tessera_web_port) || 19090
      ])
      if (profile['mixed-port'] && tesseraPorts.has(Number(profile['mixed-port']))) {
        profile['mixed-port'] = tesseraPorts.has(7890) ? 7893 : 7890
      }
      if (profile['socks-port'] && tesseraPorts.has(Number(profile['socks-port']))) {
        profile['socks-port'] = tesseraPorts.has(7891) ? 7894 : 7891
      }
      if (profile.port && tesseraPorts.has(Number(profile.port))) {
        profile.port = tesseraPorts.has(7892) ? 7895 : 7892
      }
    }
    if (!profile['mixed-port'] && !profile['socks-port'] && !profile.port) {
      profile['mixed-port'] = 7890
    }
    if (gwCfg.tessera_enable && gwCfg.tessera_mihomo_node !== false) {
      const tesseraSummary = await resolveTesseraConfigSummary()
      applyTesseraMihomoNode(profile, gwCfg, tesseraSummary)
    }
  }

  if (!isDockerMode) {
    // PPGW x Clash Party Gateway Sandbox Enforcement:
    // Lock routing-mark=255, tun.enable=false, redir/tproxy=0, and reserve gateway ports
    // so Clash Party mixed/socks/http listeners stay on 7890/7891/7892.
    let gwCfg = DEFAULT_GATEWAY_CONFIG
    try {
      gwCfg = { ...DEFAULT_GATEWAY_CONFIG, ...(await agentGetGatewayConfig()) }
    } catch {
      // Fall back to default gateway config if agent state is unavailable
    }

    const reservedGatewayPorts = new Set([
      53,
      80,
      1079,
      1080,
      1081,
      1082,
      10800,
      17880,
      19090,
      Number(gwCfg.tessera_socks_port) || 10800,
      Number(gwCfg.tessera_web_port) || 19090
    ])
    if (profile['mixed-port'] && reservedGatewayPorts.has(Number(profile['mixed-port']))) {
      profile['mixed-port'] = 7890
    }
    if (profile['socks-port'] && reservedGatewayPorts.has(Number(profile['socks-port']))) {
      profile['socks-port'] = 7891
    }
    if (profile.port && reservedGatewayPorts.has(Number(profile.port))) {
      profile.port = 7892
    }
    profile['routing-mark'] = 255

    const tesseraSummary = gwCfg.tessera_enable
      ? await resolveTesseraConfigSummary()
      : { domains: [], decoders: [], groups: [] }

    applyTesseraMihomoNode(profile, gwCfg, tesseraSummary)

    if (gwCfg.sniffbox_enable === false) {
      // Native Mihomo TPROXY takeover mode:
      // Expose 127.0.0.1:1081 tproxy (+ optional 0.0.0.0:1080 mixed), take over 0.0.0.0:53 DNS
      // aligned with topology/fake_cidr, and keep LAN source IPs intact for SRC-IP-CIDR rules.
      applyMihomoTproxyGatewayProfile(profile, gwCfg, tesseraSummary)
    } else {
      // Sniffbox sandbox mode: inject loopback 127.0.0.1:1080 socks listener and keep :53 free.
      const userListeners = filterManagedGatewayListeners(profile.listeners, new Set([1080]))
      profile.listeners = [
        {
          name: 'ppgw-loopback-socks',
          type: 'socks',
          port: 1080,
          listen: '127.0.0.1',
          udp: true
        },
        ...userListeners
      ]

      if (profile.dns?.listen) {
        const listenVal = String(profile.dns.listen).trim()
        if (listenVal.endsWith(':53') || listenVal === '53') {
          delete profile.dns.listen
        }
      }
    }
    await applyGatewayDnsBurn(profile, gwCfg)
  } else if (process.env.PPGW_ALLOW_DNS_53 !== '1' && profile.dns?.listen) {
    const listenVal = String(profile.dns.listen).trim()
    if (listenVal.endsWith(':53') || listenVal === '53') {
      delete profile.dns.listen
    }
  }

  const nextRuntimeConfigStr = stringify(profile)
  const coreProfile = { ...profile }
  // 日志解析启动检测需要基础日志；预览和 Gist 保留用户的实际配置。
  if (['info', 'debug'].includes(coreProfile['log-level']) === false) {
    coreProfile['log-level'] = 'info'
  }
  const coreConfigStr = stringify(coreProfile)
  if (diffWorkDir && options.outputPath === undefined) {
    await prepareProfileWorkDir(profileId)
  }
  await atomicWriteFile(
    options.outputPath ??
      (diffWorkDir ? mihomoWorkConfigPath(profileId) : mihomoWorkConfigPath('work')),
    coreConfigStr
  )
  if (options.updateRuntimeConfig !== false) {
    runtimeConfig = profile
    runtimeConfigStr = nextRuntimeConfigStr
  }
  return { profileId, dnsGuard }
}

async function applyRuleOverride(
  current: string | undefined,
  profile: IMihomoConfig
): Promise<IMihomoConfig> {
  try {
    const ruleFilePath = rulePath(current || 'default')
    if (!existsSync(ruleFilePath)) {
      return profile
    }

    const ruleFileContent = await readFile(ruleFilePath, 'utf-8')
    const ruleData = parse(ruleFileContent) as {
      prepend?: string[]
      append?: string[]
      delete?: string[]
    } | null

    if (!ruleData || typeof ruleData !== 'object') {
      return profile
    }

    if (!profile.rules) {
      profile.rules = [] as unknown as []
    }

    let rules = [...profile.rules] as unknown as string[]

    if (ruleData.prepend?.length) {
      const { normalRules: prependRules, insertRules } = processRulesWithOffset(
        ruleData.prepend,
        rules
      )
      rules = [...prependRules, ...insertRules]
    }

    if (ruleData.append?.length) {
      const { normalRules: appendRules, insertRules } = processRulesWithOffset(
        ruleData.append,
        rules,
        true
      )
      rules = [...insertRules, ...appendRules]
    }

    if (ruleData.delete?.length) {
      const deleteSet = new Set(ruleData.delete)
      rules = rules.filter((rule) => {
        const ruleStr = Array.isArray(rule) ? rule.join(',') : rule
        return !deleteSet.has(ruleStr)
      })
    }

    profile.rules = rules as unknown as []
    return profile
  } catch (error) {
    factoryLogger.error('Failed to read or apply rule file', error)
    return profile
  }
}

async function prepareProfileWorkDir(current: string | undefined): Promise<void> {
  if (!existsSync(mihomoProfileWorkDir(current))) {
    await mkdir(mihomoProfileWorkDir(current), { recursive: true })
  }

  const isSourceNewer = async (sourcePath: string, targetPath: string): Promise<boolean> => {
    try {
      const [sourceStats, targetStats] = await Promise.all([stat(sourcePath), stat(targetPath)])
      return sourceStats.mtime > targetStats.mtime
    } catch {
      return true
    }
  }

  const copy = async (file: string): Promise<void> => {
    const targetPath = path.join(mihomoProfileWorkDir(current), file)
    const sourcePath = path.join(mihomoWorkDir(), file)
    if (!existsSync(sourcePath)) return
    // 复制条件：目标不存在 或 源文件更新
    const shouldCopy = !existsSync(targetPath) || (await isSourceNewer(sourcePath, targetPath))
    if (shouldCopy) {
      await copyFile(sourcePath, targetPath)
    }
  }
  await Promise.all([
    copy('country.mmdb'),
    copy('geoip.metadb'),
    copy('geoip.dat'),
    copy('geosite.dat'),
    copy('ASN.mmdb'),
    copy('BundleMRS.7z'),
    copy('Model.bin')
  ])
}

async function getOrderedOverrideIds(
  current: string | undefined,
  profileOverrideIds?: string[],
  globalOverrideIds?: string[]
): Promise<{
  normal: string[]
  smart: string[]
}> {
  const globalOverride = globalOverrideIds ?? (await globalOverrideIdsNow())
  const override = profileOverrideIds ?? (await getProfileItem(current))?.override ?? []
  const orderedOverrideIds = [...new Set(globalOverride.concat(override))]

  return {
    normal: orderedOverrideIds.filter((id) => id !== SMART_OVERRIDE_ID),
    smart: orderedOverrideIds.filter((id) => id === SMART_OVERRIDE_ID)
  }
}

async function applyOverrides(
  profile: IMihomoConfig,
  overrideIds: string[],
  ageSecretKey: string
): Promise<IMihomoConfig> {
  for (const ov of overrideIds) {
    const item = await getOverrideItem(ov)
    const content = await getOverride(ov, item?.ext || 'js')
    switch (item?.ext) {
      case 'js':
        profile = runOverrideScript(profile, content, item)
        break
      case 'yaml': {
        const decryptedContent = await decryptAgeContent(content, ageSecretKey, `override "${ov}"`)
        let patch = parse(decryptedContent) || {}
        if (typeof patch !== 'object') patch = {}
        profile = deepMerge(profile, patch, true)
        break
      }
    }
  }
  return profile
}

function runOverrideScript(
  profile: IMihomoConfig,
  script: string,
  item: IOverrideItem
): IMihomoConfig {
  const log = (type: string, data: string, flag = 'a'): void => {
    writeFileSync(overridePath(item.id, 'log'), `[${type}] ${data}\n`, {
      encoding: 'utf-8',
      flag
    })
  }
  try {
    const ctx = {
      console: Object.freeze({
        log(data: never) {
          log('log', JSON.stringify(data))
        },
        info(data: never) {
          log('info', JSON.stringify(data))
        },
        error(data: never) {
          log('error', JSON.stringify(data))
        },
        debug(data: never) {
          log('debug', JSON.stringify(data))
        }
      })
    }
    vm.createContext(ctx)
    const code = `${script} main(${JSON.stringify(profile)})`
    log('info', '开始执行脚本', 'w')
    const newProfile = vm.runInContext(code, ctx)
    if (typeof newProfile !== 'object') {
      throw new Error('脚本返回值必须是对象')
    }
    log('info', '脚本执行成功')
    return newProfile
  } catch (e) {
    log('exception', `脚本执行失败：${e}`)
    return profile
  }
}

export async function getRuntimeConfigStr(): Promise<string> {
  return runtimeConfigStr
}

export async function getRuntimeConfig(): Promise<IMihomoConfig> {
  return runtimeConfig
}
