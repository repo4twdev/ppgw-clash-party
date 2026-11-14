import { Resolver } from 'dns/promises'
import { isIP } from 'net'
import type { IGatewayConfig } from '../../shared/gateway'
import { createLogger } from '../utils/logger'
import { agentGetGatewayConfig } from './agentClient'

const dnsBurnLogger = createLogger('DnsBurn')

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.trim().split('.')
  if (parts.length !== 4) return null
  let acc = 0
  for (const p of parts) {
    const n = Number(p)
    if (!Number.isInteger(n) || n < 0 || n > 255 || p === '') return null
    acc = ((acc << 8) | n) >>> 0
  }
  return acc
}

function inCidr(ipUint: number, cidr: string): boolean {
  const [netStr, prefixStr] = cidr.split('/')
  const net = ipv4ToUint32(netStr)
  const prefix = Number(prefixStr)
  if (net === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
  if (prefix === 0) return true
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  return (ipUint & mask) === (net & mask)
}

function isBogusOrFakeIp(ip: string, fakeCidr: string): boolean {
  const u = ipv4ToUint32(ip)
  if (u === null) return true
  if (
    inCidr(u, '0.0.0.0/8') ||
    inCidr(u, '127.0.0.0/8') ||
    inCidr(u, '198.18.0.0/15') ||
    inCidr(u, '224.0.0.0/4')
  ) {
    return true
  }
  if (fakeCidr && fakeCidr.includes('/') && inCidr(u, fakeCidr.trim())) {
    return true
  }
  return false
}

async function resolveWithTimeout(
  serverIp: string,
  domain: string,
  timeoutMs = 1500
): Promise<string[]> {
  const resolver = new Resolver()
  const normalized = serverIp.includes(':') ? serverIp : `${serverIp}:53`
  resolver.setServers([normalized])

  let timer: NodeJS.Timeout | undefined
  try {
    const result = await Promise.race([
      resolver.resolve4(domain),
      new Promise<string[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error('dns_burn timeout')), timeoutMs)
      })
    ])
    return result
  } catch {
    return []
  } finally {
    if (timer) clearTimeout(timer)
    try {
      resolver.cancel()
    } catch {
      // ignore
    }
  }
}

/**
 * Pre-resolves proxy server domains across multiple upstream DNS servers (`ex_dns`)
 * when `dns_burn` is enabled in GatewayConfig, filtering out FakeIP / bogon answers
 * and injecting clean IPv4 mappings into `profile.hosts`.
 */
export async function applyGatewayDnsBurn(
  profile: IMihomoConfig,
  gwCfgArg?: IGatewayConfig
): Promise<void> {
  if (!Array.isArray(profile.proxies) || profile.proxies.length === 0) return

  let gwCfg = gwCfgArg
  if (!gwCfg) {
    try {
      gwCfg = await agentGetGatewayConfig()
    } catch {
      return
    }
  }

  if (!gwCfg.dns_burn) return

  const dnsServers = (gwCfg.ex_dns || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (dnsServers.length === 0) return

  const domains = new Set<string>()
  for (const raw of profile.proxies as unknown[]) {
    if (!raw || typeof raw !== 'object') continue
    const server = (raw as Record<string, unknown>).server
    if (typeof server !== 'string') continue
    const host = server.trim().replace(/^\[(.*)\]$/, '$1').toLowerCase()
    if (!host || isIP(host) !== 0 || host === 'localhost') continue
    domains.add(host)
  }

  if (domains.size === 0) return

  const hosts: Record<string, string | string[]> = { ...(profile.hosts || {}) }
  let injectedCount = 0

  await Promise.all(
    Array.from(domains).map(async (domain) => {
      if (hosts[domain]) return
      const batches = await Promise.all(
        dnsServers.map((srv) => resolveWithTimeout(srv, domain, 1500))
      )
      const cleanIps = Array.from(
        new Set(batches.flat().filter((ip) => !isBogusOrFakeIp(ip, gwCfg.fake_cidr)))
      )
      if (cleanIps.length > 0) {
        hosts[domain] = cleanIps.length === 1 ? cleanIps[0] : cleanIps
        injectedCount++
      }
    })
  )

  if (injectedCount > 0) {
    profile.hosts = hosts
    if (profile.dns) {
      profile.dns = { ...profile.dns, 'use-hosts': true }
    }
    dnsBurnLogger.info(`dns_burn pre-resolved ${injectedCount}/${domains.size} proxy domains`)
  }
}
