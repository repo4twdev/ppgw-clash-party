import { spawn, type ChildProcess } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { chmod, mkdir, writeFile } from 'fs/promises'
import { isIP } from 'net'
import path from 'path'
import type { Writable } from 'stream'
import { DEFAULT_GATEWAY_CONFIG, type IGatewayConfig } from '../../shared/gateway'
import { dataDir, logDir } from '../utils/dirs'
import { createCappedLogWritableStream } from '../utils/logFile'
import { createLogger } from '../utils/logger'
import { checkTesseraWebHealth } from '../webserver/tesseraWebProxy'

const log = createLogger('DockerTessera')

export interface ITesseraConfigSummary {
  domains: string[]
  decoders: string[]
  groups: string[]
}

const BACKOFF_DELAYS_MS = [2000, 5000, 10000]

let tesseraProcess: ChildProcess | null = null
let tesseraLogStream: Writable | null = null
let appliedSignature = ''
let desiredEnabled = false
let explicitStopping = false
let restartTimer: NodeJS.Timeout | null = null
let restartAttempt = 0
let lifecycleQueue: Promise<void> = Promise.resolve()

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = lifecycleQueue.then(fn, fn)
  lifecycleQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

function clearRestartTimer(): void {
  if (!restartTimer) return
  clearTimeout(restartTimer)
  restartTimer = null
}

/** Returns the tessera-client executable path for Docker container runtime. */
export function getDockerTesseraBinPath(): string {
  return process.env.PPGW_TESSERA_BIN || '/usr/local/bin/tessera-client'
}

/** Resolves the effective tessera-client JSON configuration path across appliance and Docker modes. */
export function resolveTesseraConfigPath(): string {
  const override = process.env.PPGW_TESSERA_CONFIG?.trim()
  if (override) {
    return override
  }
  if (process.env.PPGW_DOCKER === '1') {
    return path.join(dataDir(), 'tessera', 'client.json')
  }
  return '/etc/ppgw/tessera/client.json'
}

/** Extracts a non-IP hostname from a host:port string for DNS FakeIP bypass rules. */
export function extractRemoteHost(rawRemote: string): string | null {
  const s = rawRemote.trim()
  if (!s) return null
  let host = s
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    if (end > 1) {
      host = s.slice(1, end)
    }
  } else {
    const firstColon = s.indexOf(':')
    const lastColon = s.lastIndexOf(':')
    if (firstColon !== -1 && firstColon === lastColon) {
      host = s.slice(0, lastColon)
    }
  }
  host = host.trim().toLowerCase()
  if (!host || host === 'localhost' || isIP(host) !== 0) {
    return null
  }
  return host
}

/** Reads domains, decoders, and decoder groups from tessera-client JSON config. */
export function readTesseraConfigSummary(configPath = resolveTesseraConfigPath()): ITesseraConfigSummary {
  try {
    let resolvedPath = configPath
    if (
      !existsSync(resolvedPath) &&
      process.env.PPGW_DOCKER !== '1' &&
      !process.env.PPGW_TESSERA_CONFIG
    ) {
      const legacyPath = '/etc/ppgw/tessera.json'
      if (existsSync(legacyPath)) {
        resolvedPath = legacyPath
      }
    }
    if (!existsSync(resolvedPath)) {
      return { domains: [], decoders: [], groups: [] }
    }
    const parsed = JSON.parse(readFileSync(resolvedPath, 'utf-8')) as {
      upstreams?: Array<{ server?: unknown }>
      decoders?: Array<{
        name?: unknown
        paths?: Array<{
          remote?: unknown
          cover_tls?: { server_name?: unknown; ws_host?: unknown }
        }>
      }>
      routing?: {
        decoder_groups?: Array<{ name?: unknown }>
      }
    }
    const domains = new Set<string>()
    const decoders: string[] = []
    const groups: string[] = []
    const addCandidate = (val: unknown): void => {
      if (typeof val !== 'string') return
      const host = extractRemoteHost(val)
      if (host) domains.add(host)
    }
    if (Array.isArray(parsed.upstreams)) {
      for (const u of parsed.upstreams) {
        addCandidate(u?.server)
      }
    }
    if (Array.isArray(parsed.decoders)) {
      for (const dec of parsed.decoders) {
        if (typeof dec?.name === 'string') {
          const name = dec.name.trim()
          if (name && !decoders.includes(name)) {
            decoders.push(name)
          }
        }
        if (!Array.isArray(dec?.paths)) continue
        for (const p of dec.paths) {
          addCandidate(p?.remote)
          addCandidate(p?.cover_tls?.server_name)
          addCandidate(p?.cover_tls?.ws_host)
        }
      }
    }
    if (Array.isArray(parsed.routing?.decoder_groups)) {
      for (const grp of parsed.routing.decoder_groups) {
        if (typeof grp?.name === 'string') {
          const name = grp.name.trim()
          if (name && !groups.includes(name)) {
            groups.push(name)
          }
        }
      }
    }
    return {
      domains: Array.from(domains).sort(),
      decoders,
      groups
    }
  } catch {
    return { domains: [], decoders: [], groups: [] }
  }
}

/** Reports whether the managed Docker tessera-client child process is alive. */
export function isDockerTesseraRunning(): boolean {
  return Boolean(tesseraProcess && tesseraProcess.exitCode === null && !tesseraProcess.killed)
}

function closeLogStream(): void {
  if (!tesseraLogStream) return
  try {
    tesseraLogStream.end()
  } catch {
    // ignore
  }
  tesseraLogStream = null
}

async function stopDockerTesseraProcessInternal(): Promise<void> {
  clearRestartTimer()
  explicitStopping = true
  const child = tesseraProcess
  tesseraProcess = null
  appliedSignature = ''

  if (child) {
    child.stdout?.unpipe()
    child.stderr?.unpipe()
  }

  if (child && child.exitCode === null && !child.killed) {
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolve()
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        finish()
      }, 2500)
      child.once('exit', finish)
      child.once('error', finish)
      try {
        child.kill('SIGTERM')
      } catch {
        finish()
      }
    })
  }

  closeLogStream()
  explicitStopping = false
}

async function waitForTesseraWebReady(
  child: ChildProcess,
  webPort: number,
  maxWaitMs = 3000
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.killed) {
      return false
    }
    const health = await checkTesseraWebHealth(webPort, 300)
    if (health.ok) {
      return true
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  return false
}

function buildProcessSignature(cfg: IGatewayConfig, cfgPath: string): string {
  const socksBindHost = cfg.tessera_allow_lan ? '0.0.0.0' : '127.0.0.1'
  const socksPort = Number(cfg.tessera_socks_port) || 10800
  const webPort = Number(cfg.tessera_web_port) || 19090
  const pw = cfg.tessera_socks_password || ''
  return JSON.stringify({
    socksListen: `${socksBindHost}:${socksPort}`,
    webListen: `127.0.0.1:${webPort}`,
    pw,
    cfgPath
  })
}

async function syncDockerTesseraProcessInternal(gwCfg?: IGatewayConfig): Promise<void> {
  if (process.env.PPGW_DOCKER !== '1') {
    desiredEnabled = false
    return
  }

  const cfg =
    gwCfg ??
    ({
      ...DEFAULT_GATEWAY_CONFIG,
      ...(await (await import('./agentClient')).agentGetGatewayConfig())
    } satisfies IGatewayConfig)

  if (!cfg.tessera_enable) {
    desiredEnabled = false
    restartAttempt = 0
    await stopDockerTesseraProcessInternal()
    return
  }

  const binPath = getDockerTesseraBinPath()
  if (!existsSync(binPath)) {
    desiredEnabled = false
    await stopDockerTesseraProcessInternal()
    await log.warn(`tessera-client binary not found at ${binPath}; skipping Docker TESSERA startup`)
    return
  }

  const cfgPath = resolveTesseraConfigPath()
  const nextSignature = buildProcessSignature(cfg, cfgPath)
  if (isDockerTesseraRunning() && appliedSignature === nextSignature) {
    desiredEnabled = true
    return
  }

  await stopDockerTesseraProcessInternal()
  desiredEnabled = true
  clearRestartTimer()

  const socksBindHost = cfg.tessera_allow_lan ? '0.0.0.0' : '127.0.0.1'
  const socksPort = Number(cfg.tessera_socks_port) || 10800
  const webPort = Number(cfg.tessera_web_port) || 19090
  const pw = cfg.tessera_socks_password || ''

  await mkdir(path.dirname(cfgPath), { recursive: true })
  await mkdir(logDir(), { recursive: true })

  if (!existsSync(cfgPath)) {
    const standby = {
      socks5_listen: `${socksBindHost}:${socksPort}`,
      web_listen: `127.0.0.1:${webPort}`,
      web_allow_iframe: true,
      upstreams: [],
      decoders: [],
      routing: {
        default_interactive: '',
        default_bulk: '',
        backup_decoder: '',
        auto_bulk_threshold_mb: 16,
        decoder_groups: [],
        domain_rules: {}
      }
    }
    await writeFile(cfgPath, JSON.stringify(standby, null, 2), { encoding: 'utf-8', mode: 0o600 })
    await chmod(cfgPath, 0o600).catch(() => {})
  }

  const logStream = createCappedLogWritableStream(() => path.join(logDir(), 'tessera-client.log'))
  logStream.on('error', () => {
    // Ignore late log write errors during shutdown or test directory teardown
  })

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TESSERA_SOCKS_PASSWORD: pw
  }

  const child = spawn(
    binPath,
    [
      '-c',
      cfgPath,
      '-socks5',
      `${socksBindHost}:${socksPort}`,
      '-socks5-skip-loopback-auth',
      '-web',
      `127.0.0.1:${webPort}`,
      '-web-allow-iframe'
    ],
    {
      cwd: path.dirname(cfgPath),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    }
  )

  child.stdout?.pipe(logStream, { end: false })
  child.stderr?.pipe(logStream, { end: false })
  child.on('error', (err) => {
    void log.error('Docker tessera-client process error', err)
  })
  child.on('exit', (code, signal) => {
    const wasCurrent = tesseraProcess === child
    if (wasCurrent) {
      tesseraProcess = null
      appliedSignature = ''
      closeLogStream()
    }
    if (wasCurrent && desiredEnabled && !explicitStopping) {
      const delayMs = BACKOFF_DELAYS_MS[Math.min(restartAttempt, BACKOFF_DELAYS_MS.length - 1)]
      restartAttempt = Math.min(restartAttempt + 1, BACKOFF_DELAYS_MS.length - 1)
      void log.warn(
        `Docker tessera-client exited unexpectedly (code=${code}, signal=${signal}); scheduling restart in ${delayMs}ms`
      )
      clearRestartTimer()
      restartTimer = setTimeout(() => {
        restartTimer = null
        if (desiredEnabled) {
          void syncDockerTesseraProcess()
        }
      }, delayMs)
      restartTimer.unref?.()
    }
  })

  tesseraProcess = child
  tesseraLogStream = logStream
  appliedSignature = nextSignature

  const ready = await waitForTesseraWebReady(child, webPort)
  if (ready) {
    restartAttempt = 0
    await log.info(
      `Docker tessera-client listening on SOCKS5 ${socksBindHost}:${socksPort}, Web 127.0.0.1:${webPort}`
    )
  } else if (child.exitCode === null && !child.killed) {
    await log.warn(`Docker tessera-client spawned (Web 127.0.0.1:${webPort}), still warming up`)
  }
}

/** Synchronizes the managed Docker tessera-client child process with gateway configuration. */
export async function syncDockerTesseraProcess(gwCfg?: IGatewayConfig): Promise<void> {
  await runSerialized(() => syncDockerTesseraProcessInternal(gwCfg))
}

/** Stops the managed Docker tessera-client child process cleanly. */
export async function stopDockerTesseraProcess(): Promise<void> {
  desiredEnabled = false
  restartAttempt = 0
  await runSerialized(stopDockerTesseraProcessInternal)
}
