import { execFile } from 'child_process'
import http from 'http'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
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

export interface ITesseraConfigSummary {
  domains: string[]
  decoders: string[]
  groups: string[]
}

const execFilePromise = promisify(execFile)
const TRANSIENT_DATA_ENTRIES = new Set([
  'work',
  'test',
  'cache',
  'logs',
  'cores',
  'core-hooks',
  'substore',
  '.factory-reset',
  'auth'
])

export function isDockerMode(): boolean {
  return process.env.PPGW_DOCKER === '1'
}

export function getAgentSocketPath(): string {
  return process.env.PPGW_AGENT_SOCK || '/run/ppgw-agent.sock'
}

function getFallbackDir(): string {
  const dir =
    process.env.PPGW_FALLBACK_DIR ||
    (process.env.PPGW_DATA_DIR
      ? path.join(process.env.PPGW_DATA_DIR, 'auth')
      : path.join(os.tmpdir(), 'ppgw-dev-fallback'))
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

async function collectFallbackStatus(): Promise<ISystemStatus> {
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
      activeIpv4 = ipv4[0] || null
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

  const docker = isDockerMode()
  let tesseraRunning = false
  let tesseraInstalled = existsSync('/usr/local/bin/tessera-client')
  let tesseraMeta: ITesseraConfigSummary = { domains: [], decoders: [], groups: [] }
  if (docker) {
    try {
      const {
        getDockerTesseraBinPath,
        isDockerTesseraRunning,
        readTesseraConfigSummary,
        resolveTesseraConfigPath
      } = await import('./dockerTessera')
      tesseraRunning = isDockerTesseraRunning()
      tesseraInstalled = existsSync(getDockerTesseraBinPath())
      tesseraMeta = readTesseraConfigSummary(resolveTesseraConfigPath())
    } catch {
      // ignore if electron dirs unavailable in isolated unit tests
    }
  }

  return {
    version: process.env.PPGW_APP_VERSION || (docker ? '0.1.0' : '0.1.0-dev'),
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
      tessera_running: tesseraRunning,
      tessera_installed: tesseraInstalled,
      ssh_enabled: false,
      ssh_running: false
    },
    gateway,
    network,
    tessera_decoders: tesseraMeta.decoders,
    tessera_groups: tesseraMeta.groups,
    dry_run: !docker,
    docker_mode: docker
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

async function agentJson<T>(
  method: 'GET' | 'POST',
  urlPath: string,
  payload?: unknown
): Promise<T> {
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

function validateFallbackGatewayConfig(cfg: IGatewayConfig): void {
  const socksPort = Number(cfg.tessera_socks_port)
  const webPort = Number(cfg.tessera_web_port)
  if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65535) {
    throw new Error('tessera_socks_port must be an integer between 1 and 65535')
  }
  if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
    throw new Error('tessera_web_port must be an integer between 1 and 65535')
  }
  if (socksPort === webPort) {
    throw new Error('tessera_socks_port and tessera_web_port must be different')
  }
  if (typeof cfg.tessera_socks_password === 'string') {
    if (Buffer.byteLength(cfg.tessera_socks_password, 'utf8') > 255) {
      throw new Error('tessera_socks_password must be <= 255 bytes')
    }
    if (/[\r\n\0]/.test(cfg.tessera_socks_password)) {
      throw new Error('tessera_socks_password must not contain control characters')
    }
  }
}

function saveFallbackGatewayConfig(cfg: IGatewayConfig): IApplyResult {
  validateFallbackGatewayConfig(cfg)
  const prev = readFallbackJson<IGatewayConfig>('gateway.json', DEFAULT_GATEWAY_CONFIG)
  const cold =
    prev.sniffbox_enable !== cfg.sniffbox_enable ||
    prev.sniffbox_backend !== cfg.sniffbox_backend ||
    (prev.tessera_target || '') !== (cfg.tessera_target || '') ||
    prev.tessera_socks_port !== cfg.tessera_socks_port ||
    prev.fake_cidr !== cfg.fake_cidr ||
    prev.udp_enable !== cfg.udp_enable ||
    prev.udp_max_sessions !== cfg.udp_max_sessions ||
    prev.net_rec !== cfg.net_rec
  writeFallbackJson('gateway.json', cfg)
  const reloadType = isDockerMode()
    ? 'acl_updated'
    : cfg.sniffbox_enable === false
      ? 'mihomo_tproxy'
      : cold
        ? 'cold_restart'
        : 'hot_sighup'
  return {
    ok: true,
    reload_type: reloadType,
    message: isDockerMode()
      ? 'Container security configuration saved'
      : 'Saved in development fallback mode (sb-agent socket not running)'
  }
}

export async function agentGetStatus(): Promise<ISystemStatus> {
  if (isDockerMode()) {
    return await collectFallbackStatus()
  }
  try {
    const res = await agentJson<ISystemStatus>('GET', '/v1/status')
    return {
      ...res,
      gateway: { ...DEFAULT_GATEWAY_CONFIG, ...(res.gateway || {}) }
    }
  } catch (err) {
    if (isSocketMissingError(err)) {
      return await collectFallbackStatus()
    }
    throw err
  }
}

export async function agentGetGatewayConfig(): Promise<IGatewayConfig> {
  if (isDockerMode()) {
    return readFallbackJson<IGatewayConfig>('gateway.json', DEFAULT_GATEWAY_CONFIG)
  }
  try {
    const raw = await agentJson<Partial<IGatewayConfig>>('GET', '/v1/gateway')
    return { ...DEFAULT_GATEWAY_CONFIG, ...raw }
  } catch (err) {
    if (isSocketMissingError(err)) {
      return readFallbackJson<IGatewayConfig>('gateway.json', DEFAULT_GATEWAY_CONFIG)
    }
    throw err
  }
}

export async function agentGetTesseraSummary(): Promise<ITesseraConfigSummary> {
  if (isDockerMode()) {
    try {
      const { readTesseraConfigSummary, resolveTesseraConfigPath } = await import('./dockerTessera')
      return readTesseraConfigSummary(resolveTesseraConfigPath())
    } catch {
      return { domains: [], decoders: [], groups: [] }
    }
  }
  try {
    const res = await agentJson<{
      ok?: boolean
      domains?: unknown
      decoders?: unknown
      groups?: unknown
    }>('GET', '/v1/tessera/domains')
    const toStrList = (arr: unknown): string[] =>
      Array.isArray(arr)
        ? arr.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
        : []
    return {
      domains: toStrList(res?.domains),
      decoders: toStrList(res?.decoders),
      groups: toStrList(res?.groups)
    }
  } catch {
    return { domains: [], decoders: [], groups: [] }
  }
}

export async function agentGetTesseraDomains(): Promise<string[]> {
  return (await agentGetTesseraSummary()).domains
}

export async function agentApplyGatewayConfig(cfg: IGatewayConfig): Promise<IApplyResult> {
  if (isDockerMode()) {
    return saveFallbackGatewayConfig(cfg)
  }
  try {
    return await agentJson<IApplyResult>('POST', '/v1/gateway/apply', cfg)
  } catch (err) {
    if (isSocketMissingError(err)) {
      return saveFallbackGatewayConfig(cfg)
    }
    throw err
  }
}

export async function agentGetNetworkConfig(): Promise<INetworkConfig> {
  if (isDockerMode()) {
    return readFallbackJson<INetworkConfig>('network.json', DEFAULT_NETWORK_CONFIG)
  }
  try {
    const raw = await agentJson<Partial<INetworkConfig>>('GET', '/v1/network')
    return {
      ...DEFAULT_NETWORK_CONFIG,
      ...raw,
      extra_ipv4_addresses: raw.extra_ipv4_addresses || [],
      extra_uplinks: raw.extra_uplinks || []
    }
  } catch (err) {
    if (isSocketMissingError(err)) {
      return readFallbackJson<INetworkConfig>('network.json', DEFAULT_NETWORK_CONFIG)
    }
    throw err
  }
}

export async function agentApplyNetworkConfig(cfg: INetworkConfig): Promise<IApplyResult> {
  if (isDockerMode()) {
    writeFallbackJson('network.json', cfg)
    return {
      ok: true,
      reload_type: 'noop',
      message: 'Host network configuration is managed by Docker'
    }
  }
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
  if (isDockerMode()) {
    return {
      ok: true,
      reload_type: 'noop',
      message: 'Host network configuration is managed by Docker'
    }
  }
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
  if (isDockerMode()) {
    throw new Error('SSH management is disabled in Docker mode')
  }
  return await agentJson<IApplyResult>('POST', '/v1/ssh', req)
}

function validateArchiveEntries(listing: string): void {
  for (const rawLine of listing.split(/\r?\n/)) {
    const entry = rawLine.trim()
    if (!entry) continue
    if (entry.startsWith('/') || entry.startsWith('\\')) {
      throw new Error(`Unsafe path in backup archive: ${entry}`)
    }
    const segments = entry.split(/[/\\]+/)
    if (segments.includes('..')) {
      throw new Error(`Unsafe path traversal in backup archive: ${entry}`)
    }
  }
}

async function copyDirectorySafe(
  srcDir: string,
  dstDir: string,
  excludedTopNames?: Set<string>
): Promise<void> {
  await mkdir(dstDir, { recursive: true })
  const entries = await readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    if (excludedTopNames && excludedTopNames.has(entry.name)) continue
    const srcPath = path.join(srcDir, entry.name)
    const dstPath = path.join(dstDir, entry.name)
    const st = await lstat(srcPath)
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      await copyDirectorySafe(srcPath, dstPath)
    } else if (st.isFile()) {
      await cp(srcPath, dstPath, { force: true })
    }
  }
}

async function reloadInMemoryConfigsAndRestartCore(wasRunning?: boolean): Promise<void> {
  const { initBasic } = await import('../utils/init')
  await initBasic(true)
  const [
    { getAppConfig, getControledMihomoConfig, getOverrideConfig, getProfileConfig },
    { getPluginConfig }
  ] = await Promise.all([import('../config'), import('../config/plugin')])
  await Promise.all([
    getAppConfig(true),
    getControledMihomoConfig(true),
    getProfileConfig(true),
    getOverrideConfig(true),
    getPluginConfig(true)
  ])
  if (isDockerMode()) {
    const { syncDockerTesseraProcess } = await import('./dockerTessera')
    await syncDockerTesseraProcess().catch(() => {})
  }
  const { hasCoreProcess, restartCore } = await import('../core/manager')
  if (wasRunning || hasCoreProcess()) {
    await restartCore(true)
  }
  const { restartSubStoreServer } = await import('../resolve/subStore')
  await restartSubStoreServer().catch(() => {})
}

async function exportBackupLocal(): Promise<Buffer> {
  const { dataDir } = await import('../utils/dirs')
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ppgw-backup-export-'))
  try {
    const stageRoot = path.join(tmpDir, 'stage')
    const dataStage = path.join(stageRoot, 'data')
    await mkdir(dataStage, { recursive: true })

    const currentDataDir = dataDir()
    if (existsSync(currentDataDir)) {
      await copyDirectorySafe(currentDataDir, dataStage, TRANSIENT_DATA_ENTRIES)
    }

    const gatewayJsonSrc = path.join(getFallbackDir(), 'gateway.json')
    if (existsSync(gatewayJsonSrc)) {
      await mkdir(path.join(dataStage, 'auth'), { recursive: true })
      await cp(gatewayJsonSrc, path.join(dataStage, 'auth', 'gateway.json'), { force: true })
    }

    const archivePath = path.join(tmpDir, 'backup.tar.gz')
    await execFilePromise('tar', ['-czf', archivePath, '-C', stageRoot, 'data'])
    return await readFile(archivePath)
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function importBackupLocal(tarGz: Buffer): Promise<IApplyResult> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ppgw-backup-import-'))
  try {
    const archivePath = path.join(tmpDir, 'backup.tar.gz')
    const extractDir = path.join(tmpDir, 'extracted')
    await mkdir(extractDir, { recursive: true })
    await writeFile(archivePath, tarGz)

    const { stdout: listing } = await execFilePromise('tar', ['-tzf', archivePath])
    validateArchiveEntries(listing)

    await execFilePromise('tar', ['--no-same-owner', '-xzf', archivePath, '-C', extractDir])

    const dockerSourceData = path.join(extractDir, 'data')
    const applianceUserConfigData = path.join(
      extractDir,
      'var',
      'lib',
      'ppgw',
      '.config',
      'mihomo-party'
    )
    const applianceSourceData = path.join(extractDir, 'var', 'lib', 'clash-party')
    const sourceDataDir = existsSync(dockerSourceData)
      ? dockerSourceData
      : existsSync(applianceUserConfigData)
        ? applianceUserConfigData
        : existsSync(applianceSourceData)
          ? applianceSourceData
          : null

    if (!sourceDataDir) {
      throw new Error('Invalid backup archive: missing data or var/lib/clash-party directory')
    }

    const { dataDir } = await import('../utils/dirs')
    const targetDataDir = dataDir()
    if (isDockerMode()) {
      const { stopDockerTesseraProcess } = await import('./dockerTessera')
      await stopDockerTesseraProcess().catch(() => {})
    }
    await copyDirectorySafe(sourceDataDir, targetDataDir, TRANSIENT_DATA_ENTRIES)

    const authFromDocker = path.join(dockerSourceData, 'auth', 'gateway.json')
    const authFromAppliance = path.join(extractDir, 'etc', 'ppgw', 'gateway.json')
    const gatewaySource = existsSync(authFromDocker)
      ? authFromDocker
      : existsSync(authFromAppliance)
        ? authFromAppliance
        : null
    if (gatewaySource) {
      await cp(gatewaySource, path.join(getFallbackDir(), 'gateway.json'), { force: true })
    }

    const dockerTesseraRestored = existsSync(path.join(dockerSourceData, 'tessera', 'client.json'))
    const applianceTesseraCfg = path.join(extractDir, 'etc', 'ppgw', 'tessera', 'client.json')
    const legacyApplianceTesseraCfg = path.join(extractDir, 'etc', 'ppgw', 'tessera.json')
    const applianceTesseraSrc = existsSync(applianceTesseraCfg)
      ? applianceTesseraCfg
      : existsSync(legacyApplianceTesseraCfg)
        ? legacyApplianceTesseraCfg
        : null
    if (!dockerTesseraRestored && applianceTesseraSrc) {
      const targetTesseraCfg = path.join(targetDataDir, 'tessera', 'client.json')
      await mkdir(path.dirname(targetTesseraCfg), { recursive: true })
      await cp(applianceTesseraSrc, targetTesseraCfg, { force: true })
      await chmod(targetTesseraCfg, 0o600).catch(() => {})
    }

    await reloadInMemoryConfigsAndRestartCore()

    return {
      ok: true,
      reload_type: 'backup_restore',
      message: '配置备份已恢复并重新加载核心'
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function factoryResetLocal(): Promise<IApplyResult> {
  const { closeTrafficUsageDatabase } = await import('../traffic/database')
  await closeTrafficUsageDatabase().catch(() => {})

  const { stopSubStoreServer } = await import('../resolve/subStore')
  await stopSubStoreServer().catch(() => {})

  const { stopDockerTesseraProcess } = await import('./dockerTessera')
  await stopDockerTesseraProcess().catch(() => {})

  const { hasCoreProcess, stopCore } = await import('../core/manager')
  const wasRunning = hasCoreProcess()
  if (wasRunning) {
    await stopCore(true).catch(() => {})
  }

  const { dataDir } = await import('../utils/dirs')
  const targetDataDir = dataDir()
  const entriesToClear = [
    'config.yaml',
    'mihomo.yaml',
    'profile.yaml',
    'override.yaml',
    'plugin.yaml',
    'local-config.yaml',
    'local-config.generated.yaml',
    'traffic-usage.db',
    'traffic-usage.db-wal',
    'traffic-usage.db-shm',
    'profiles',
    'override',
    'rules',
    'themes',
    'plugin-vault',
    'sub-store-data',
    'tessera',
    path.join('work', 'config.yaml')
  ]
  await Promise.all(
    entriesToClear.map((rel) => rm(path.join(targetDataDir, rel), { recursive: true, force: true }))
  )
  await rm(path.join(getFallbackDir(), 'gateway.json'), { force: true })
  await rm(path.join(targetDataDir, '.factory-reset'), { force: true })

  const { clearAllSessions, ensureInitialWebPasswordFromEnv } = await import('./auth')
  clearAllSessions()

  await reloadInMemoryConfigsAndRestartCore(wasRunning)
  await ensureInitialWebPasswordFromEnv()

  return {
    ok: true,
    reload_type: 'factory_reset',
    message: isDockerMode()
      ? '容器配置已恢复出厂默认并重启内核'
      : 'Reset fallback configuration to defaults'
  }
}

export async function agentExportBackup(): Promise<Buffer> {
  if (isDockerMode()) {
    return await exportBackupLocal()
  }
  try {
    const res = await requestUnixSocket(
      'GET',
      '/v1/backup/export',
      undefined,
      'application/json',
      60000
    )
    if (res.statusCode >= 400) {
      throw new Error(`Backup export failed (${res.statusCode}): ${res.body.toString('utf-8')}`)
    }
    return res.body
  } catch (err) {
    if (isSocketMissingError(err)) {
      return await exportBackupLocal()
    }
    throw err
  }
}

export async function agentImportBackup(tarGz: Buffer): Promise<IApplyResult> {
  if (isDockerMode()) {
    return await importBackupLocal(tarGz)
  }
  const { hasCoreProcess, stopCore } = await import('../core/manager')
  const wasRunning = hasCoreProcess()
  if (wasRunning) {
    await stopCore(true).catch(() => {})
  }
  let restoredLocally = false
  try {
    const res = await requestUnixSocket(
      'POST',
      '/v1/backup/import',
      tarGz,
      'application/gzip',
      60000
    )
    const parsed = JSON.parse(res.body.toString('utf-8')) as IApplyResult & { error?: string }
    if (res.statusCode >= 400) {
      throw new Error(parsed.error || `Backup import failed (${res.statusCode})`)
    }
    return parsed
  } catch (err) {
    if (isSocketMissingError(err)) {
      restoredLocally = true
      return await importBackupLocal(tarGz)
    }
    throw err
  } finally {
    if (!restoredLocally) {
      await reloadInMemoryConfigsAndRestartCore(wasRunning).catch(() => {})
    }
  }
}

export async function agentStageUpgrade(updBytes: Buffer): Promise<IApplyResult> {
  if (isDockerMode()) {
    throw new Error('.upd firmware upgrade is not supported in Docker mode')
  }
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
  if (isDockerMode()) {
    return await factoryResetLocal()
  }
  try {
    return await agentJson<IApplyResult>('POST', '/v1/factory-reset')
  } catch (err) {
    if (isSocketMissingError(err)) {
      return await factoryResetLocal()
    }
    throw err
  }
}

export async function agentReboot(): Promise<IApplyResult> {
  if (isDockerMode()) {
    throw new Error('Docker 容器模式下不支持重启宿主机系统，请在宿主机重启容器')
  }
  try {
    return await agentJson<IApplyResult>('POST', '/v1/reboot')
  } catch (err) {
    if (isSocketMissingError(err)) {
      return {
        ok: true,
        reload_type: 'reboot',
        message: '开发预览模式下已模拟系统重启请求 (sb-agent 未运行)'
      }
    }
    throw err
  }
}
