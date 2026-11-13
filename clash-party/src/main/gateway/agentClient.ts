import http from 'http'
import os from 'os'
import path from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import {
  DEFAULT_GATEWAY_CONFIG,
  DEFAULT_NETWORK_CONFIG,
  type IApplyResult,
  type IGatewayConfig,
  type INetworkConfig,
  type INicInfo,
  type ISshRequest,
  type ISystemStatus
} from '../../shared/gateway'

export function getAgentSocketPath(): string {
  return process.env.PPGW_AGENT_SOCK || '/run/ppgw-agent.sock'
}

function getFallbackDir(): string {
  const dir = process.env.PPGW_FALLBACK_DIR || path.join(os.tmpdir(), 'ppgw-dev-fallback')
  mkdirSync(dir, { recursive: true })
  return dir
}

function readFallbackJson<T>(fileName: string, fallback: T): T {
  try {
    const p = path.join(getFallbackDir(), fileName)
    if (!existsSync(p)) return { ...fallback }
    return { ...fallback, ...(JSON.parse(readFileSync(p, 'utf-8')) as Partial<T>) }
  } catch {
    return { ...fallback }
  }
}

function writeFallbackJson<T>(fileName: string, data: T): void {
  const p = path.join(getFallbackDir(), fileName)
  writeFileSync(p, JSON.stringify(data, null, 2), 'utf-8')
}

function collectFallbackStatus(): ISystemStatus {
  const gateway = readFallbackJson<IGatewayConfig>('gateway.json', DEFAULT_GATEWAY_CONFIG)
  const network = readFallbackJson<INetworkConfig>('network.json', DEFAULT_NETWORK_CONFIG)
  const ifaces = os.networkInterfaces()
  const nics: INicInfo[] = []
  let activeInterface: string | null = null
  let activeIpv4: string | null = null
  let activeMac: string | null = null

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || name === 'lo') continue
    const ipv4 = entries.filter((e) => e.family === 'IPv4').map((e) => `${e.address}/24`)
    const ipv6 = entries.filter((e) => e.family === 'IPv6').map((e) => e.address)
    const mac = entries[0]?.mac || '00:00:00:00:00:00'
    if (!activeInterface && ipv4.length > 0) {
      activeInterface = name
      activeIpv4 = entries.find((e) => e.family === 'IPv4')?.address || null
      activeMac = mac
    }
    nics.push({
      name,
      mac,
      operstate: 'up',
      carrier: true,
      speed_mbps: 1000,
      duplex: 'full',
      driver: 'virtio_net',
      is_physical: !name.startsWith('br') && !name.startsWith('docker') && !name.startsWith('veth'),
      is_bridge: name === 'br0',
      master: null,
      ipv4,
      ipv6
    })
  }

  return {
    version: '0.1.0-dev',
    hostname: os.hostname(),
    kernel: os.release(),
    arch: os.arch(),
    uptime_secs: Math.floor(os.uptime()),
    active_interface: activeInterface,
    active_ipv4: activeIpv4,
    active_gateway: network.ipv4_gateway || null,
    active_mac: activeMac,
    nics,
    services: {
      sniffbox_running: false,
      mihomo_running: existsSync(process.env.PPGW_MIHOMO_SOCK || '/tmp/ppgw-mihomo.sock'),
      ssh_enabled: false,
      ssh_running: false
    },
    gateway,
    network,
    dry_run: true
  }
}

interface RawAgentResponse {
  statusCode: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

function requestUnixSocket(
  method: 'GET' | 'POST',
  urlPath: string,
  body?: Buffer,
  contentType = 'application/json',
  timeoutMs = 30000
): Promise<RawAgentResponse> {
  const socketPath = getAgentSocketPath()
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {
      Host: 'localhost',
      Connection: 'close'
    }
    if (body && body.length > 0) {
      headers['Content-Type'] = contentType
      headers['Content-Length'] = body.length
    } else if (method === 'POST') {
      headers['Content-Length'] = 0
    }

    const req = http.request(
      {
        socketPath,
        path: urlPath,
        method,
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 500,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        })
      }
    )

    req.on('timeout', () => {
      req.destroy(new Error(`sb-agent request timed out (${method} ${urlPath})`))
    })
    req.on('error', (err) => reject(err))

    if (body && body.length > 0) {
      req.write(body)
    }
    req.end()
  })
}

async function agentJson<T>(method: 'GET' | 'POST', urlPath: string, payload?: unknown): Promise<T> {
  const body = payload !== undefined ? Buffer.from(JSON.stringify(payload), 'utf-8') : undefined
  const res = await requestUnixSocket(method, urlPath, body, 'application/json')
  const text = res.body.toString('utf-8')
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`Invalid JSON from sb-agent (${res.statusCode}): ${text.slice(0, 200)}`)
  }
  if (res.statusCode >= 400) {
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : `sb-agent HTTP ${res.statusCode}`
    throw new Error(errMsg)
  }
  return parsed as T
}

function isSocketMissingError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: string }).code
  return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EACCES'
}

export async function agentGetStatus(): Promise<ISystemStatus> {
  try {
    return await agentJson<ISystemStatus>('GET', '/v1/status')
  } catch (err) {
    if (isSocketMissingError(err)) {
      return collectFallbackStatus()
    }
    throw err
  }
}

export async function agentGetGatewayConfig(): Promise<IGatewayConfig> {
  try {
    return await agentJson<IGatewayConfig>('GET', '/v1/gateway')
  } catch (err) {
    if (isSocketMissingError(err)) {
      return readFallbackJson<IGatewayConfig>('gateway.json', DEFAULT_GATEWAY_CONFIG)
    }
    throw err
  }
}

export async function agentApplyGatewayConfig(cfg: IGatewayConfig): Promise<IApplyResult> {
  try {
    return await agentJson<IApplyResult>('POST', '/v1/gateway/apply', cfg)
  } catch (err) {
    if (isSocketMissingError(err)) {
      const prev = readFallbackJson<IGatewayConfig>('gateway.json', DEFAULT_GATEWAY_CONFIG)
      const cold =
        prev.fake_cidr !== cfg.fake_cidr ||
        prev.udp_enable !== cfg.udp_enable ||
        prev.udp_max_sessions !== cfg.udp_max_sessions ||
        prev.net_rec !== cfg.net_rec
      writeFallbackJson('gateway.json', cfg)
      return {
        ok: true,
        reload_type: cold ? 'cold_restart' : 'hot_sighup',
        message: 'Saved in development fallback mode (sb-agent socket not running)'
      }
    }
    throw err
  }
}

export async function agentGetNetworkConfig(): Promise<INetworkConfig> {
  try {
    return await agentJson<INetworkConfig>('GET', '/v1/network')
  } catch (err) {
    if (isSocketMissingError(err)) {
      return readFallbackJson<INetworkConfig>('network.json', DEFAULT_NETWORK_CONFIG)
    }
    throw err
  }
}

export async function agentApplyNetworkConfig(cfg: INetworkConfig): Promise<IApplyResult> {
  try {
    return await agentJson<IApplyResult>('POST', '/v1/network/apply', cfg)
  } catch (err) {
    if (isSocketMissingError(err)) {
      writeFallbackJson('network.json', cfg)
      return {
        ok: true,
        reload_type: 'networkd_reload',
        message: 'Saved network config in development fallback mode'
      }
    }
    throw err
  }
}

export async function agentResetNetworkDhcp(): Promise<IApplyResult> {
  try {
    return await agentJson<IApplyResult>('POST', '/v1/network/reset-dhcp')
  } catch (err) {
    if (isSocketMissingError(err)) {
      writeFallbackJson('network.json', DEFAULT_NETWORK_CONFIG)
      return {
        ok: true,
        reload_type: 'emergency_dhcp',
        message: 'Emergency DHCP reset applied in fallback mode'
      }
    }
    throw err
  }
}

export async function agentApplySsh(req: ISshRequest): Promise<IApplyResult> {
  return await agentJson<IApplyResult>('POST', '/v1/ssh', req)
}

export async function agentExportBackup(): Promise<Buffer> {
  const res = await requestUnixSocket('GET', '/v1/backup/export', undefined, 'application/json', 60000)
  if (res.statusCode >= 400) {
    throw new Error(`Backup export failed (${res.statusCode}): ${res.body.toString('utf-8')}`)
  }
  return res.body
}

export async function agentImportBackup(tarGz: Buffer): Promise<IApplyResult> {
  const res = await requestUnixSocket('POST', '/v1/backup/import', tarGz, 'application/gzip', 60000)
  const parsed = JSON.parse(res.body.toString('utf-8')) as IApplyResult & { error?: string }
  if (res.statusCode >= 400) {
    throw new Error(parsed.error || `Backup import failed (${res.statusCode})`)
  }
  return parsed
}

export async function agentStageUpgrade(updBytes: Buffer): Promise<IApplyResult> {
  const res = await requestUnixSocket(
    'POST',
    '/v1/upgrade',
    updBytes,
    'application/octet-stream',
    180000
  )
  const parsed = JSON.parse(res.body.toString('utf-8')) as IApplyResult & { error?: string }
  if (res.statusCode >= 400) {
    throw new Error(parsed.error || `Firmware upgrade verification failed (${res.statusCode})`)
  }
  return parsed
}

export async function agentFactoryReset(): Promise<IApplyResult> {
  return await agentJson<IApplyResult>('POST', '/v1/factory-reset')
}
