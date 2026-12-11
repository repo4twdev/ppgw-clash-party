import { spawn, type ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import { cp, mkdir, rename, rm, utimes, writeFile } from 'fs/promises'
import http from 'http'
import path from 'path'
import type { Writable } from 'stream'
import AdmZip from 'adm-zip'
import { Cron } from 'croner'
import { getAppConfig, getControledMihomoConfig, patchAppConfig } from '../config'
import { generateSubStoreToken } from '../config/app'
import { gatewayGetConfig, gatewayGetStatus } from '../gateway'
import * as chromeRequest from '../utils/chromeRequest'
import {
  logDir,
  mihomoWorkDir,
  resourcesFilesDir,
  subStoreBundlePath,
  subStoreDataDir,
  subStoreDir,
  subStoreFrontendDir,
  subStoreLogPath
} from '../utils/dirs'
import { createCappedLogWritableStream } from '../utils/logFile'
import { createLogger } from '../utils/logger'
import { defaultProfile } from '../utils/template'
import { parse, stringify } from '../utils/yaml'
import { findAvailablePort } from './server'

const log = createLogger('SubStore')

export const PREFERRED_SUBSTORE_PORT = 38324

const SUBSTORE_BUNDLE_RELEASE_URL =
  'https://github.com/sub-store-org/Sub-Store/releases/latest/download/sub-store.bundle.js'
const SUBSTORE_FRONTEND_RELEASE_URL =
  'https://github.com/sub-store-org/Sub-Store-Front-End/releases/latest/download/dist.zip'

const GITHUB_PROXIES = [
  'https://gh-proxy.org',
  'https://ghfast.top',
  'https://down.clashparty.org',
  'https://download.mihomo.party'
]

export let subStorePort: number | null = null

let subStoreProcess: ChildProcess | null = null
let subStoreLogStream: Writable | null = null
let activeOutboundProxyUrl: string | null = null
let subStoreInitialized = false
let appliedConfigSignature = ''
let lifecycleQueue: Promise<void> = Promise.resolve()
let customSyncCronJob: Cron | null = null
let customDownloadCronJob: Cron | null = null
let customUploadCronJob: Cron | null = null

function computeSubStoreConfigSignature(config: Partial<IAppConfig>): string {
  return JSON.stringify({
    useSubStore: config.useSubStore ?? true,
    useCustomSubStore: config.useCustomSubStore ?? false,
    customSubStoreUrl: (config.customSubStoreUrl ?? '').trim(),
    subStoreToken: (config.subStoreToken ?? '').trim(),
    useProxyInSubStore: config.useProxyInSubStore ?? false,
    subStoreBackendSyncCron: (config.subStoreBackendSyncCron ?? '').trim(),
    subStoreBackendDownloadCron: (config.subStoreBackendDownloadCron ?? '').trim(),
    subStoreBackendUploadCron: (config.subStoreBackendUploadCron ?? '').trim()
  })
}

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = lifecycleQueue.then(fn, fn)
  lifecycleQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

function buildGithubDownloadCandidates(githubUrl: string, proxyPref = ''): string[] {
  const trimmed = proxyPref.trim().replace(/\/+$/, '')
  if (trimmed === 'direct') return [githubUrl]
  if (trimmed && trimmed !== 'auto') return [`${trimmed}/${githubUrl}`, githubUrl]
  return [...GITHUB_PROXIES.map((p) => `${p}/${githubUrl}`), githubUrl]
}

export interface OutboundProxyInfo {
  url: string
  httpProxy?: {
    protocol: 'http' | 'https' | 'socks5'
    host: string
    port: number
  }
}

export async function resolveSubStoreOutboundProxy(): Promise<OutboundProxyInfo | null> {
  try {
    const mihomoCfg = await getControledMihomoConfig()
    const mixedPort = Number(mihomoCfg['mixed-port'] || 0)
    if (Number.isInteger(mixedPort) && mixedPort > 0) {
      return {
        url: `http://127.0.0.1:${mixedPort}`,
        httpProxy: { protocol: 'http', host: '127.0.0.1', port: mixedPort }
      }
    }
    const httpPort = Number(mihomoCfg.port || 0)
    if (Number.isInteger(httpPort) && httpPort > 0) {
      return {
        url: `http://127.0.0.1:${httpPort}`,
        httpProxy: { protocol: 'http', host: '127.0.0.1', port: httpPort }
      }
    }
    const socksPort = Number(mihomoCfg['socks-port'] || 0)
    if (Number.isInteger(socksPort) && socksPort > 0) {
      return {
        url: `socks5://127.0.0.1:${socksPort}`,
        httpProxy: { protocol: 'socks5', host: '127.0.0.1', port: socksPort }
      }
    }
  } catch {
    // ignore and try appliance fallback
  }

  if (process.env.PPGW_DOCKER !== '1') {
    try {
      const gwCfg = await gatewayGetConfig()
      if (gwCfg.sniffbox_enable !== false) {
        return {
          url: 'socks5://127.0.0.1:1080',
          httpProxy: { protocol: 'socks5', host: '127.0.0.1', port: 1080 }
        }
      }
    } catch {
      // ignore
    }
  }

  return null
}

async function ensureBundledSubStoreAssets(): Promise<void> {
  await mkdir(subStoreDir(), { recursive: true })
  await mkdir(subStoreDataDir(), { recursive: true })
  await mkdir(logDir(), { recursive: true })

  // Ensure Node v24+ treats sub-store.bundle.js as CommonJS even if an ancestor package.json sets "type": "module"
  const cjsPkgPath = path.join(subStoreDir(), 'package.json')
  if (!existsSync(cjsPkgPath)) {
    await writeFile(cjsPkgPath, '{"type":"commonjs"}\n', 'utf8')
  }

  const targetBundle = subStoreBundlePath()
  if (!existsSync(targetBundle)) {
    const bundled = path.join(resourcesFilesDir(), 'sub-store.bundle.js')
    if (existsSync(bundled)) {
      await cp(bundled, targetBundle, { force: true })
    }
  }

  const targetFrontendIndex = path.join(subStoreFrontendDir(), 'index.html')
  if (!existsSync(targetFrontendIndex)) {
    const bundledFrontend = path.join(resourcesFilesDir(), 'sub-store-frontend')
    if (existsSync(path.join(bundledFrontend, 'index.html'))) {
      await cp(bundledFrontend, subStoreFrontendDir(), { recursive: true, force: true })
    }
  }
}

function probeLoopbackHttpReady(port: number, token: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: `/${encodeURIComponent(token)}/api/utils/env`,
        timeout: timeoutMs
      },
      (res) => {
        res.resume()
        resolve((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 400)
      }
    )
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
  })
}

async function waitForSubStoreReady(
  child: ChildProcess,
  port: number,
  token: string,
  maxWaitMs = 8000
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.killed) {
      return false
    }
    if (await probeLoopbackHttpReady(port, token, 600)) {
      return true
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  return false
}

async function stopSubStoreServerInternal(): Promise<void> {
  const child = subStoreProcess
  subStoreProcess = null
  subStorePort = null
  activeOutboundProxyUrl = null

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

  if (subStoreLogStream) {
    subStoreLogStream.end()
    subStoreLogStream = null
  }
}

function resolveMmdbAssetPath(filename: string): string | undefined {
  const workCandidate = path.join(mihomoWorkDir(), filename)
  if (existsSync(workCandidate)) return workCandidate
  const resCandidate = path.join(resourcesFilesDir(), filename)
  if (existsSync(resCandidate)) return resCandidate
  return undefined
}

async function startSubStoreServerInternal(): Promise<void> {
  await stopSubStoreServerInternal()

  const config = await getAppConfig()
  appliedConfigSignature = computeSubStoreConfigSignature(config)
  subStoreInitialized = true
  const {
    useSubStore = true,
    useCustomSubStore = false,
    useProxyInSubStore = false,
    subStoreToken = '',
    subStoreBackendSyncCron = '',
    subStoreBackendDownloadCron = '',
    subStoreBackendUploadCron = ''
  } = config

  if (!useSubStore || useCustomSubStore) {
    return
  }

  const token = subStoreToken.trim() || generateSubStoreToken()
  if (token !== subStoreToken) {
    await patchAppConfig({ subStoreToken: token })
  }

  await ensureBundledSubStoreAssets()
  const bundlePath = subStoreBundlePath()
  if (!existsSync(bundlePath)) {
    await log.warn(`Sub-Store bundle not found at ${bundlePath}; skipping start`)
    return
  }

  const port = await findAvailablePort(PREFERRED_SUBSTORE_PORT)
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'SUB_STORE_BACKEND_DEFAULT_PROXY',
    'SUB_STORE_BACKEND_MERGE',
    'SUB_STORE_FRONTEND_HOST',
    'SUB_STORE_FRONTEND_PORT',
    'SUB_STORE_FRONTEND_PATH'
  ]) {
    delete env[key]
  }

  env.ELECTRON_RUN_AS_NODE = '1'
  const filteredNodeOptions = (env.NODE_OPTIONS || '')
    .replace(/--max-old-space-size(?:=|\s+)\d+/g, '')
    .trim()
  env.NODE_OPTIONS = filteredNodeOptions
    ? `${filteredNodeOptions} --max-old-space-size=192`
    : '--max-old-space-size=192'
  env.SUB_STORE_BACKEND_API_HOST = '127.0.0.1'
  env.SUB_STORE_BACKEND_API_PORT = String(port)
  env.SUB_STORE_DATA_BASE_PATH = subStoreDataDir()
  env.SUB_STORE_BACKEND_PREFIX = '1'
  env.SUB_STORE_FRONTEND_BACKEND_PATH = `/${token}`
  env.SUB_STORE_BACKEND_CUSTOM_NAME = 'PPGW × Clash Party'
  env.SUB_STORE_BODY_JSON_LIMIT = '20mb'
  env.SUB_STORE_CORS_ALLOWED_ORIGINS = '*'

  const countryMmdb = resolveMmdbAssetPath('country.mmdb')
  const asnMmdb = resolveMmdbAssetPath('ASN.mmdb')
  if (countryMmdb) env.SUB_STORE_MMDB_COUNTRY_PATH = countryMmdb
  if (asnMmdb) env.SUB_STORE_MMDB_ASN_PATH = asnMmdb

  if (subStoreBackendSyncCron.trim()) {
    env.SUB_STORE_BACKEND_SYNC_CRON = subStoreBackendSyncCron.trim()
  } else {
    delete env.SUB_STORE_BACKEND_SYNC_CRON
  }
  if (subStoreBackendDownloadCron.trim()) {
    env.SUB_STORE_BACKEND_DOWNLOAD_CRON = subStoreBackendDownloadCron.trim()
  } else {
    delete env.SUB_STORE_BACKEND_DOWNLOAD_CRON
  }
  if (subStoreBackendUploadCron.trim()) {
    env.SUB_STORE_BACKEND_UPLOAD_CRON = subStoreBackendUploadCron.trim()
  } else {
    delete env.SUB_STORE_BACKEND_UPLOAD_CRON
  }

  let resolvedProxyUrl: string | null = null
  if (useProxyInSubStore) {
    const proxyInfo = await resolveSubStoreOutboundProxy()
    if (proxyInfo) {
      resolvedProxyUrl = proxyInfo.url
      env.SUB_STORE_BACKEND_DEFAULT_PROXY = proxyInfo.url
      env.HTTP_PROXY = proxyInfo.url
      env.HTTPS_PROXY = proxyInfo.url
      env.ALL_PROXY = proxyInfo.url
      env.NO_PROXY = '127.0.0.1,localhost,::1'
    }
  }

  const logStream = createCappedLogWritableStream(subStoreLogPath)
  logStream.on('error', () => {
    // Ignore late log write errors during shutdown or test directory teardown
  })
  const child = spawn(process.execPath, [bundlePath], {
    cwd: subStoreDataDir(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })

  child.stdout?.pipe(logStream, { end: false })
  child.stderr?.pipe(logStream, { end: false })
  child.on('error', (err) => {
    void log.error('Sub-Store backend process error', err)
  })
  child.on('exit', (code, signal) => {
    if (subStoreProcess === child) {
      subStoreProcess = null
      subStorePort = null
      activeOutboundProxyUrl = null
      void log.warn(`Sub-Store backend exited unexpectedly (code=${code}, signal=${signal})`)
    }
  })

  subStoreProcess = child
  subStorePort = port
  subStoreLogStream = logStream
  activeOutboundProxyUrl = resolvedProxyUrl

  const ready = await waitForSubStoreReady(child, port, token)
  if (ready) {
    await log.info(
      `Sub-Store backend listening on 127.0.0.1:${port} (proxy=${resolvedProxyUrl || 'direct'})`
    )
  } else {
    await log.warn(`Sub-Store backend spawned on 127.0.0.1:${port}, still warming up`)
  }
}

export async function startSubStoreServer(): Promise<void> {
  await runSerialized(startSubStoreServerInternal)
}

export async function stopSubStoreServer(): Promise<void> {
  await runSerialized(stopSubStoreServerInternal)
}

export async function restartSubStoreServer(): Promise<void> {
  await runSerialized(startSubStoreServerInternal)
  await startSubStoreCron()
}

export async function syncSubStoreWithConfig(config: IAppConfig): Promise<void> {
  if (!subStoreInitialized) return
  const nextSig = computeSubStoreConfigSignature(config)
  if (nextSig === appliedConfigSignature) return
  appliedConfigSignature = nextSig
  await restartSubStoreServer()
}

export async function syncSubStoreOutboundProxyIfNeeded(): Promise<void> {
  const { useSubStore = true, useCustomSubStore = false, useProxyInSubStore = false } =
    await getAppConfig()
  if (!useSubStore || useCustomSubStore || !useProxyInSubStore || !subStoreProcess) {
    return
  }
  const nextProxy = (await resolveSubStoreOutboundProxy())?.url ?? null
  if (nextProxy !== activeOutboundProxyUrl) {
    await restartSubStoreServer()
  }
}

export function stopSubStoreCron(): void {
  if (customSyncCronJob) {
    customSyncCronJob.stop()
    customSyncCronJob = null
  }
  if (customDownloadCronJob) {
    customDownloadCronJob.stop()
    customDownloadCronJob = null
  }
  if (customUploadCronJob) {
    customUploadCronJob.stop()
    customUploadCronJob = null
  }
}

export async function startSubStoreCron(): Promise<void> {
  stopSubStoreCron()
  const {
    useSubStore = true,
    useCustomSubStore = false,
    customSubStoreUrl = '',
    subStoreBackendSyncCron = '',
    subStoreBackendDownloadCron = '',
    subStoreBackendUploadCron = ''
  } = await getAppConfig()

  // Built-in Sub-Store runs native CronJobs via SUB_STORE_BACKEND_*_CRON env vars.
  // Only schedule external HTTP Cron triggers when pointing at a custom Sub-Store backend.
  if (!useSubStore || !useCustomSubStore || !customSubStoreUrl.trim()) {
    return
  }

  const baseUrl = customSubStoreUrl.trim().replace(/\/+$/, '')

  if (subStoreBackendSyncCron.trim()) {
    try {
      customSyncCronJob = new Cron(subStoreBackendSyncCron.trim(), async () => {
        try {
          await chromeRequest.get(`${baseUrl}/api/sync/artifacts`, { timeout: 60000 })
        } catch (err) {
          await log.warn('Custom Sub-Store sync cron failed', err)
        }
      })
    } catch (err) {
      await log.warn('Invalid subStoreBackendSyncCron expression', err)
    }
  }

  if (subStoreBackendDownloadCron.trim()) {
    try {
      customDownloadCronJob = new Cron(subStoreBackendDownloadCron.trim(), async () => {
        try {
          await chromeRequest.get(`${baseUrl}/api/utils/backup?action=download`, { timeout: 60000 })
        } catch (err) {
          await log.warn('Custom Sub-Store download cron failed', err)
        }
      })
    } catch (err) {
      await log.warn('Invalid subStoreBackendDownloadCron expression', err)
    }
  }

  if (subStoreBackendUploadCron.trim()) {
    try {
      customUploadCronJob = new Cron(subStoreBackendUploadCron.trim(), async () => {
        try {
          await chromeRequest.get(`${baseUrl}/api/utils/backup?action=upload`, { timeout: 60000 })
        } catch (err) {
          await log.warn('Custom Sub-Store upload cron failed', err)
        }
      })
    } catch (err) {
      await log.warn('Invalid subStoreBackendUploadCron expression', err)
    }
  }
}

export async function getSubStoreInternalBaseUrl(): Promise<string> {
  const {
    useSubStore = true,
    useCustomSubStore = false,
    customSubStoreUrl = '',
    subStoreToken = ''
  } = await getAppConfig()

  if (!useSubStore) {
    throw new Error('Sub-Store is disabled')
  }

  if (useCustomSubStore) {
    const trimmed = customSubStoreUrl.trim().replace(/\/+$/, '')
    if (!trimmed) {
      throw new Error('Custom Sub-Store backend URL is empty')
    }
    return trimmed
  }

  if (!subStoreProcess || !subStorePort) {
    await startSubStoreServer()
  }
  if (!subStorePort) {
    throw new Error('Built-in Sub-Store backend is not running')
  }

  const latestCfg = await getAppConfig()
  const token = (latestCfg.subStoreToken || subStoreToken).trim()
  return `http://127.0.0.1:${subStorePort}/${token}`
}

const SUBSTORE_CANONICAL_PATH_RE = /(\/(?:download|api\/file|share)\/.*)$/

export function extractSubStoreRelativePath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  if (
    trimmed.startsWith('/download/') ||
    trimmed.startsWith('/api/file/') ||
    trimmed.startsWith('/share/')
  ) {
    return trimmed
  }

  try {
    const parsed = new URL(trimmed)
    const fullPath = `${parsed.pathname}${parsed.search}`
    const match = fullPath.match(SUBSTORE_CANONICAL_PATH_RE)
    if (match) {
      return match[1]
    }
  } catch {
    const match = trimmed.match(SUBSTORE_CANONICAL_PATH_RE)
    if (match) return match[1]
  }

  return null
}

function ensureClashMetaTarget(relativePath: string): string {
  const qIdx = relativePath.indexOf('?')
  const pathname = qIdx === -1 ? relativePath : relativePath.slice(0, qIdx)
  const search = qIdx === -1 ? '' : relativePath.slice(qIdx + 1)

  if (!pathname.startsWith('/download/')) {
    return relativePath
  }

  // e.g. /download/sub/ClashMeta or /download/collection/col/ClashMeta already specifies target
  const segments = pathname.split('/').filter(Boolean)
  const isCollection = segments[1] === 'collection'
  if ((isCollection && segments.length >= 4) || (!isCollection && segments.length >= 3)) {
    return relativePath
  }

  const params = new URLSearchParams(search)
  if (!params.has('target')) {
    params.set('target', 'ClashMeta')
  }
  const nextQuery = params.toString()
  return nextQuery ? `${pathname}?${nextQuery}` : pathname
}

export function completeStandalonePureProxiesYaml(
  rawYaml: string,
  maxAliasCount?: number
): string {
  try {
    const parsed = parse(rawYaml, { maxAliasCount }) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rawYaml
    }
    const proxies = parsed.proxies
    if (!Array.isArray(proxies) || proxies.length === 0) {
      return rawYaml
    }
    const hasGroups = Array.isArray(parsed['proxy-groups']) && parsed['proxy-groups'].length > 0
    const hasRules = Array.isArray(parsed.rules) && parsed.rules.length > 0
    if (hasGroups || hasRules) {
      return rawYaml
    }

    const proxyNames = proxies
      .map((node) =>
        node && typeof node === 'object' && !Array.isArray(node)
          ? String((node as Record<string, unknown>).name ?? '').trim()
          : ''
      )
      .filter(Boolean)

    if (proxyNames.length === 0) {
      return rawYaml
    }

    parsed['proxy-groups'] = [
      {
        name: 'PROXY',
        type: 'select',
        proxies: ['AUTO', ...proxyNames, 'DIRECT']
      },
      {
        name: 'AUTO',
        type: 'url-test',
        url: 'https://www.gstatic.com/generate_204',
        interval: 300,
        tolerance: 50,
        proxies: [...proxyNames]
      },
      {
        name: 'FINAL',
        type: 'select',
        proxies: ['PROXY', 'DIRECT']
      }
    ]
    parsed.rules = [...(defaultProfile.rules || ['MATCH,FINAL'])]
    return stringify(parsed)
  } catch {
    return rawYaml
  }
}

export async function resolveSubStoreProfileUrl(
  rawUrl: string | undefined,
  isSubStore = false
): Promise<string | undefined> {
  if (!rawUrl) return rawUrl
  const trimmed = rawUrl.trim()
  if (!trimmed) return rawUrl

  const isRelativeSubStore =
    trimmed.startsWith('/download/') ||
    trimmed.startsWith('/api/file/') ||
    trimmed.startsWith('/share/')

  if (!isSubStore && !isRelativeSubStore) {
    return rawUrl
  }

  const relPath = extractSubStoreRelativePath(trimmed)
  if (!relPath) {
    return rawUrl
  }

  const normalizedRel = ensureClashMetaTarget(relPath)
  const baseUrl = await getSubStoreInternalBaseUrl()
  return `${baseUrl}${normalizedRel}`
}

export async function getSubStoreStatus(): Promise<ISubStoreStatus> {
  const {
    useSubStore = true,
    subStoreAllowLan = true,
    subStoreToken = '',
    useCustomSubStore = false,
    customSubStoreUrl = '',
    useProxyInSubStore = false
  } = await getAppConfig()

  let activeLanIp = ''
  try {
    const status = await gatewayGetStatus()
    if (status?.active_ipv4) {
      activeLanIp = status.active_ipv4.split('/')[0].trim()
    }
  } catch {
    // ignore
  }

  const running = useCustomSubStore
    ? Boolean(useSubStore && customSubStoreUrl.trim())
    : Boolean(useSubStore && subStoreProcess && subStoreProcess.exitCode === null && subStorePort)

  return {
    enabled: useSubStore,
    running,
    backendPort: subStorePort,
    useCustomBackend: useCustomSubStore,
    customBackendUrl: customSubStoreUrl,
    allowLan: subStoreAllowLan,
    useProxy: useProxyInSubStore,
    token: subStoreToken,
    activeLanIp
  }
}

export async function resetSubStoreToken(): Promise<string> {
  const nextToken = generateSubStoreToken()
  await patchAppConfig({ subStoreToken: nextToken })
  await restartSubStoreServer()
  try {
    const { getProfileConfig } = await import('../config/profile')
    const { isLocalProfile } = await import('../../shared/local-config')
    const profileCfg = await getProfileConfig()
    const currentItem = profileCfg.items.find((item) => item.id === profileCfg.current)
    if (isLocalProfile(currentItem)) {
      const { compileLocalRuntime } = await import('../local/service')
      const { restartCore } = await import('../core/manager')
      await compileLocalRuntime()
      await restartCore()
    }
  } catch {
    // Non-fatal before core initialization or in isolated test environments
  }
  return nextToken
}

async function fetchSubStoreList(endpoint: string): Promise<ISubStoreSub[]> {
  const baseUrl = await getSubStoreInternalBaseUrl()
  const res = await chromeRequest.get<{ status?: string; data?: ISubStoreSub[] }>(
    `${baseUrl}${endpoint}`,
    {
      responseType: 'json',
      proxy: baseUrl.startsWith('http://127.0.0.1:') ? false : undefined,
      timeout: 10000
    }
  )
  if (res.status >= 200 && res.status < 300 && Array.isArray(res.data?.data)) {
    return res.data.data
  }
  return []
}

export async function subStoreSubs(): Promise<ISubStoreSub[]> {
  try {
    return await fetchSubStoreList('/api/subs')
  } catch (err) {
    await log.warn('Failed to fetch Sub-Store subs', err)
    return []
  }
}

export async function subStoreCollections(): Promise<ISubStoreSub[]> {
  try {
    return await fetchSubStoreList('/api/collections')
  } catch (err) {
    await log.warn('Failed to fetch Sub-Store collections', err)
    return []
  }
}

export async function subStoreFiles(): Promise<ISubStoreSub[]> {
  try {
    return await fetchSubStoreList('/api/files')
  } catch (err) {
    await log.warn('Failed to fetch Sub-Store files', err)
    return []
  }
}

async function downloadBufferWithFallback(githubUrl: string): Promise<Buffer> {
  const { githubProxy = '', useProxyInSubStore = false } = await getAppConfig()
  const candidates = buildGithubDownloadCandidates(githubUrl, githubProxy)
  const proxyInfo = await resolveSubStoreOutboundProxy()
  const httpProxy =
    proxyInfo?.httpProxy && proxyInfo.httpProxy.protocol !== 'socks5'
      ? proxyInfo.httpProxy
      : undefined

  const attemptModes: Array<chromeRequest.RequestOptions['proxy']> = useProxyInSubStore && httpProxy
    ? [httpProxy, false]
    : httpProxy
      ? [false, httpProxy]
      : [false]

  let lastError: unknown
  for (const proxyOpt of attemptModes) {
    for (const url of candidates) {
      try {
        const res = await chromeRequest.get<Buffer>(url, {
          responseType: 'arraybuffer',
          proxy: proxyOpt,
          timeout: 30000
        })
        if (res.status < 200 || res.status >= 300) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`)
        }
        const buf = Buffer.from(res.data)
        if (buf.length < 1024) {
          throw new Error(`Downloaded asset too small (${buf.length} bytes)`)
        }
        return buf
      } catch (err) {
        lastError = err
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Failed to download ${githubUrl}`)
}

export async function downloadSubStore(): Promise<void> {
  await log.info('Downloading latest Sub-Store backend and frontend releases...')
  const [bundleBuf, frontendZipBuf] = await Promise.all([
    downloadBufferWithFallback(SUBSTORE_BUNDLE_RELEASE_URL),
    downloadBufferWithFallback(SUBSTORE_FRONTEND_RELEASE_URL)
  ])

  const bundleHead = bundleBuf.subarray(0, 128).toString('utf8').trimStart()
  if (bundleHead.startsWith('<!DOCTYPE') || bundleHead.startsWith('<html')) {
    throw new Error('Invalid Sub-Store backend bundle response (received HTML)')
  }

  const baseDir = subStoreDir()
  await mkdir(baseDir, { recursive: true })
  const tempRoot = path.join(baseDir, `.update-${Date.now()}`)
  const stagingBundle = path.join(tempRoot, 'sub-store.bundle.js')
  const stagingZip = path.join(tempRoot, 'dist.zip')
  const extractDir = path.join(tempRoot, 'extracted')

  await mkdir(extractDir, { recursive: true })
  try {
    await writeFile(stagingBundle, bundleBuf)
    await writeFile(stagingZip, frontendZipBuf)

    const zip = new AdmZip(stagingZip)
    zip.extractAllTo(extractDir, true)

    const nestedDist = path.join(extractDir, 'dist')
    const frontendSrc = existsSync(path.join(nestedDist, 'index.html')) ? nestedDist : extractDir
    const stagingIndex = path.join(frontendSrc, 'index.html')
    if (!existsSync(stagingIndex)) {
      throw new Error('Sub-Store frontend archive missing index.html')
    }

    const now = new Date()
    await utimes(stagingBundle, now, now)
    await utimes(stagingIndex, now, now)

    await runSerialized(async () => {
      await stopSubStoreServerInternal()
      await rename(stagingBundle, subStoreBundlePath())
      await rm(subStoreFrontendDir(), { recursive: true, force: true })
      await cp(frontendSrc, subStoreFrontendDir(), { recursive: true, force: true })
      await utimes(path.join(subStoreFrontendDir(), 'index.html'), now, now)
      await startSubStoreServerInternal()
    })

    await log.info('Sub-Store backend and frontend hot-updated successfully')
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
  }
}
