import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync
} from 'fs'
import { writeFile } from 'fs/promises'
import http from 'http'
import { platform } from 'os'
import { join, sep } from 'path'
import { createGunzip } from 'zlib'
import AdmZip from 'adm-zip'
import { getAppConfig, getControledMihomoConfig } from '../config'
import { hasInstalledMihomoCore, userMihomoCoreDir, writableMihomoCoreDir } from './dirs'
import * as chromeRequest from './chromeRequest'
import { createLogger } from './logger'

const log = createLogger('GitHub')

const GITHUB_PROXIES = [
  'https://gh-proxy.org',
  'https://ghfast.top',
  'https://down.clashparty.org',
  'https://download.mihomo.party'
]

type LocalProxyConfig = { protocol: 'http'; host: string; port: number } | false

function cleanupTempFile(filePath: string): void {
  try {
    if (existsSync(filePath)) rmSync(filePath)
  } catch (error) {
    log.warn(`Failed to remove temporary file ${filePath}`, error)
  }
}

function buildDownloadUrls(githubUrl: string, proxyPref = ''): string[] {
  if (proxyPref === 'direct') return [githubUrl]
  if (proxyPref && proxyPref !== 'auto') return [`${proxyPref}/${githubUrl}`]
  return [...GITHUB_PROXIES.map((p) => `${p}/${githubUrl}`), githubUrl]
}

async function getLocalMihomoProxy(): Promise<LocalProxyConfig> {
  try {
    const { hasCoreProcess } = await import('../core/manager')
    if (!hasCoreProcess()) return false
    const cfg = await getControledMihomoConfig()
    const mixedPort = typeof cfg?.['mixed-port'] === 'number' ? cfg['mixed-port'] : 0
    const httpPort = typeof cfg?.port === 'number' ? cfg.port : 0
    const port = mixedPort > 0 ? mixedPort : httpPort > 0 ? httpPort : 0
    if (port > 0) {
      return { protocol: 'http', host: '127.0.0.1', port }
    }
  } catch {
    // ignore proxy probe failure
  }
  return false
}

export interface GitHubTag {
  name: string
  zipball_url: string
  tarball_url: string
}

export interface MihomoUpgradeResult {
  upgraded: boolean
  alreadyLatest?: boolean
  version: string
  core: string
}

interface VersionCache {
  data: GitHubTag[]
  timestamp: number
}

const CACHE_EXPIRY = 5 * 60 * 1000

const GITHUB_API_CONFIG = {
  BASE_URL: 'https://api.github.com',
  API_VERSION: '2022-11-28',
  TAGS_PER_PAGE: 100
}

const PLATFORM_MAP: Record<string, string> = {
  'win32-x64': 'mihomo-windows-amd64-compatible',
  'win32-ia32': 'mihomo-windows-386',
  'win32-arm64': 'mihomo-windows-arm64',
  'darwin-x64': 'mihomo-darwin-amd64-compatible',
  'darwin-arm64': 'mihomo-darwin-arm64',
  'linux-x64': 'mihomo-linux-amd64-compatible',
  'linux-arm64': 'mihomo-linux-arm64'
}

const SMART_PLATFORM_MAP: Record<string, string> = {
  'win32-x64': 'mihomo-windows-amd64-v2-go120',
  'win32-ia32': 'mihomo-windows-386-go120',
  'win32-arm64': 'mihomo-windows-arm64',
  'darwin-x64': 'mihomo-darwin-amd64-v2-go120',
  'darwin-arm64': 'mihomo-darwin-arm64',
  'linux-x64': 'mihomo-linux-amd64-compatible',
  'linux-arm64': 'mihomo-linux-arm64'
}

const versionCache = new Map<string, VersionCache>()
let coreInstallTail: Promise<void> = Promise.resolve()

function runExclusiveCoreInstall<T>(operation: () => Promise<T>): Promise<T> {
  const current = coreInstallTail.then(operation, operation)
  coreInstallTail = current.then(
    () => undefined,
    () => undefined
  )
  return current
}

async function grantApplianceCoreCapabilities(
  coreName: string,
  installedPath: string
): Promise<void> {
  if (platform() !== 'linux') return
  const expectedPrefix = userMihomoCoreDir() + sep
  if (!installedPath.startsWith(expectedPrefix)) return

  const socketPath = process.env.PPGW_AGENT_SOCK || '/run/ppgw-agent.sock'
  if (!existsSync(socketPath)) return

  const body = Buffer.from(JSON.stringify({ core: coreName }), 'utf-8')
  try {
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: '/v1/core/grant-caps',
          method: 'POST',
          headers: {
            Host: 'localhost',
            'Content-Type': 'application/json',
            'Content-Length': body.length,
            Connection: 'close'
          },
          timeout: 5000
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300) {
              resolve()
            } else {
              reject(
                new Error(
                  `sb-agent HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString('utf-8')}`
                )
              )
            }
          })
        }
      )
      req.on('timeout', () => {
        req.destroy(new Error('sb-agent grant-caps request timed out'))
      })
      req.on('error', reject)
      req.write(body)
      req.end()
    })
    log.info(`Granted Linux network capabilities for ${coreName} via sb-agent`)
  } catch (error) {
    log.warn(`Failed to grant Linux capabilities for ${coreName} via sb-agent`, error)
  }
}

/**
 * 获取 GitHub 仓库的标签列表（带缓存）
 * @param owner 仓库所有者
 * @param repo 仓库名称
 * @param forceRefresh 是否强制刷新缓存
 * @returns 标签列表
 */
export async function getGitHubTags(
  owner: string,
  repo: string,
  forceRefresh = false
): Promise<GitHubTag[]> {
  const cacheKey = `${owner}/${repo}`

  // 检查缓存
  if (!forceRefresh && versionCache.has(cacheKey)) {
    const cache = versionCache.get(cacheKey)
    if (cache && Date.now() - cache.timestamp < CACHE_EXPIRY) {
      log.debug(`Returning cached tags for ${owner}/${repo}`)
      return cache.data
    }
  }

  const apiUrl = `${GITHUB_API_CONFIG.BASE_URL}/repos/${owner}/${repo}/tags?per_page=${GITHUB_API_CONFIG.TAGS_PER_PAGE}`
  const localProxy = await getLocalMihomoProxy()
  const proxyCandidates: LocalProxyConfig[] = localProxy ? [localProxy, false] : [false]
  let lastError: unknown

  for (const proxy of proxyCandidates) {
    try {
      log.debug(`Fetching tags for ${owner}/${repo} (proxy=${Boolean(proxy)})`)
      const response = await chromeRequest.get<GitHubTag[]>(apiUrl, {
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': GITHUB_API_CONFIG.API_VERSION
        },
        proxy,
        responseType: 'json',
        timeout: 15000
      })

      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }
      if (!Array.isArray(response.data)) {
        throw new Error('Unexpected GitHub tags response format')
      }

      // 更新缓存
      versionCache.set(cacheKey, {
        data: response.data,
        timestamp: Date.now()
      })

      log.debug(`Successfully fetched ${response.data.length} tags for ${owner}/${repo}`)
      return response.data
    } catch (error) {
      log.warn(`Failed to fetch tags for ${owner}/${repo} (proxy=${Boolean(proxy)})`, error)
      lastError = error
    }
  }

  log.error(`Failed to fetch tags for ${owner}/${repo}`, lastError)
  if (lastError instanceof Error) {
    throw new Error(`GitHub API error: ${lastError.message}`)
  }
  throw new Error('Failed to fetch version list')
}

/**
 * 清除版本缓存
 * @param owner 仓库所有者
 * @param repo 仓库名称
 */
export function clearVersionCache(owner: string, repo: string): void {
  const cacheKey = `${owner}/${repo}`
  const hasCache = versionCache.has(cacheKey)
  versionCache.delete(cacheKey)
  log.debug(`Cache ${hasCache ? 'cleared' : 'not found'} for ${owner}/${repo}`)
}

async function fetchGitHubText(url: string, timeoutMs = 20000): Promise<string> {
  const { githubProxy = '' } = await getAppConfig()
  const localProxy = await getLocalMihomoProxy()
  const attempts: Array<{ url: string; proxy: LocalProxyConfig }> = []

  if (localProxy && (!githubProxy || githubProxy === 'auto' || githubProxy === 'direct')) {
    attempts.push({ url, proxy: localProxy })
  }
  for (const candidateUrl of buildDownloadUrls(url, githubProxy)) {
    attempts.push({ url: candidateUrl, proxy: false })
  }

  let lastError: unknown
  for (const attempt of attempts) {
    try {
      const response = await chromeRequest.get<string>(attempt.url, {
        proxy: attempt.proxy,
        responseType: 'text',
        timeout: timeoutMs
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }
      const text = String(response.data ?? '').trim()
      if (!text || text.startsWith('<')) {
        throw new Error(`Invalid version metadata from ${attempt.url}`)
      }
      return text
    } catch (error) {
      log.warn(`Metadata fetch failed from ${attempt.url}, trying next`, error)
      lastError = error
    }
  }

  throw lastError instanceof Error
    ? new Error(`Download error: ${lastError.message}`)
    : new Error('Failed to fetch version metadata')
}

/**
 * 下载 GitHub Release 资产
 * @param url 下载 URL
 * @param outputPath 输出路径
 */
export async function downloadGitHubAsset(
  url: string,
  outputPath: string,
  timeoutMs = 120000
): Promise<void> {
  const { githubProxy = '' } = await getAppConfig()
  const localProxy = await getLocalMihomoProxy()
  const attempts: Array<{ url: string; proxy: LocalProxyConfig }> = []

  if (localProxy && (!githubProxy || githubProxy === 'auto' || githubProxy === 'direct')) {
    attempts.push({ url, proxy: localProxy })
  }
  for (const candidateUrl of buildDownloadUrls(url, githubProxy)) {
    attempts.push({ url: candidateUrl, proxy: false })
  }

  let lastError: unknown
  for (const attempt of attempts) {
    try {
      log.debug(`Downloading asset from ${attempt.url} (proxy=${Boolean(attempt.proxy)})`)
      const response = await chromeRequest.get(attempt.url, {
        proxy: attempt.proxy,
        responseType: 'arraybuffer',
        timeout: timeoutMs
      })
      // chromeRequest 对任何状态码都 resolve，所以这里必须自己判断。否则镜像返回的
      // 404/502 错误页会被当成下载成功写进内核文件，而且直接 return、不再尝试后续镜像。
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }
      const buffer = Buffer.from(response.data as Buffer)
      if (buffer.length === 0) {
        throw new Error('Downloaded asset is empty')
      }
      await writeFile(outputPath, buffer)
      log.debug(`Successfully downloaded asset to ${outputPath}`)
      return
    } catch (error) {
      log.warn(`Download failed from ${attempt.url}, trying next`, error)
      lastError = error
    }
  }
  log.error(`Failed to download asset from all sources`, lastError)
  throw lastError instanceof Error
    ? new Error(`Download error: ${lastError.message}`)
    : new Error('Failed to download core file')
}

function validateExtractedCoreBinary(filePath: string): void {
  const stats = statSync(filePath)
  if (stats.size < 4) {
    throw new Error('Extracted core binary is empty or truncated')
  }
  const header = Buffer.alloc(4)
  const fd = openSync(filePath, 'r')
  try {
    readSync(fd, header, 0, 4, 0)
  } finally {
    closeSync(fd)
  }

  const plat = platform()
  if (plat === 'linux') {
    if (header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
      throw new Error('Extracted core binary is not a valid Linux ELF executable')
    }
  } else if (plat === 'win32') {
    if (header[0] !== 0x4d || header[1] !== 0x5a) {
      throw new Error('Extracted core binary is not a valid Windows PE executable')
    }
  } else if (plat === 'darwin') {
    const magic = header.readUInt32BE(0)
    const validMachO = new Set([
      0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca
    ])
    if (!validMachO.has(magic)) {
      throw new Error('Extracted core binary is not a valid macOS Mach-O executable')
    }
  }
}

async function downloadAndInstallCoreBinary(options: {
  downloadURL: string
  targetCoreName: string
  exeFile: string
  urlExt: 'zip' | 'gz'
  shouldStopRunningCore: boolean
}): Promise<void> {
  const { downloadURL, targetCoreName, exeFile, urlExt, shouldStopRunningCore } = options
  const isWin = platform() === 'win32'
  const coreDir = writableMihomoCoreDir()
  const tempArchive = join(coreDir, `temp-${targetCoreName}.${urlExt}`)
  const targetFile = `${targetCoreName}${isWin ? '.exe' : ''}`
  const targetPath = join(coreDir, targetFile)
  const stagingPath = `${targetPath}.download`

  try {
    // 先在后台把压缩包下载并解压校验到临时文件，全部成功后才停旧内核并原子替换，
    // 避免停核后因网络走代理失败或下载残片把现网内核搞挂。
    await downloadGitHubAsset(downloadURL, tempArchive)

    if (urlExt === 'zip') {
      log.debug(`Extracting ZIP file ${tempArchive}`)
      const zip = new AdmZip(tempArchive)
      const entries = zip.getEntries()
      const entry = entries.find((e) => e.entryName.includes(exeFile))
      if (!entry) {
        throw new Error(`Executable file not found in zip: ${exeFile}`)
      }
      await writeFile(stagingPath, entry.getData())
    } else {
      log.debug(`Extracting GZ file ${tempArchive}`)
      const readStream = createReadStream(tempArchive)
      const writeStream = createWriteStream(stagingPath)

      await new Promise<void>((resolve, reject) => {
        const gunzip = createGunzip()
        const onError = (error: Error): void => {
          log.error('Gzip decompression failed', error)
          readStream.destroy()
          gunzip.destroy()
          writeStream.destroy()
          reject(new Error(`Gzip decompression failed: ${error.message}`))
        }

        readStream.on('error', onError)
        gunzip.on('error', onError)
        writeStream.on('error', onError)

        readStream
          .pipe(gunzip)
          .pipe(writeStream)
          .on('finish', () => {
            log.debug('Gunzip finished')
            resolve()
          })
      })
    }

    validateExtractedCoreBinary(stagingPath)
    chmodSync(stagingPath, 0o755)

    if (shouldStopRunningCore) {
      const { hasCoreProcess, stopCore } = await import('../core/manager')
      if (hasCoreProcess()) {
        log.debug('Stopping active core before replacing executable')
        await stopCore(true)
      }
    }

    renameSync(stagingPath, targetPath)
    log.debug(`Installed core binary to ${targetPath}`)
    await grantApplianceCoreCapabilities(targetCoreName, targetPath)
  } finally {
    cleanupTempFile(tempArchive)
    cleanupTempFile(stagingPath)
  }
}

/**
 * 安装特定版本的 mihomo 核心
 * @param version 版本号
 */
export async function installMihomoCore(version: string): Promise<void> {
  return runExclusiveCoreInstall(async () => {
    try {
      log.info(`Installing mihomo core version ${version}`)

      const plat = platform()
      const arch = process.arch
      const key = `${plat}-${arch}`
      const name = PLATFORM_MAP[key]

      if (!name) {
        throw new Error(`Unsupported platform "${plat}-${arch}"`)
      }

      const isWin = plat === 'win32'
      const urlExt: 'zip' | 'gz' = isWin ? 'zip' : 'gz'
      const downloadURL = `https://github.com/MetaCubeX/mihomo/releases/download/${version}/${name}-${version}.${urlExt}`
      const exeFile = `${name}${isWin ? '.exe' : ''}`
      const { core: currentAppCore } = await getAppConfig()

      await downloadAndInstallCoreBinary({
        downloadURL,
        targetCoreName: 'mihomo-specific',
        exeFile,
        urlExt,
        shouldStopRunningCore: currentAppCore === 'mihomo-specific'
      })

      log.info(`Successfully installed mihomo core version ${version}`)
    } catch (error) {
      log.error('Failed to install mihomo core', error)
      throw new Error(
        `Failed to install core: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  })
}

/**
 * 在线更新内置内核（mihomo / mihomo-smart / mihomo-alpha）到目标可写目录并按需重启
 */
export async function upgradeMihomoCore(targetCore?: string): Promise<MihomoUpgradeResult> {
  return runExclusiveCoreInstall(async () => {
    const appConfig = await getAppConfig()
    const currentAppCore = appConfig.core || 'mihomo-smart'
    const core = targetCore || currentAppCore

    if (core === 'mihomo-specific') {
      throw new Error('Please select a version from "Select Specific Version"')
    }
    if (core !== 'mihomo' && core !== 'mihomo-smart' && core !== 'mihomo-alpha') {
      throw new Error(`Unsupported core type: ${core}`)
    }

    const plat = platform()
    const arch = process.arch
    const key = `${plat}-${arch}`
    const name = core === 'mihomo-smart' ? SMART_PLATFORM_MAP[key] : PLATFORM_MAP[key]
    if (!name) {
      throw new Error(`Unsupported platform "${plat}-${arch}"`)
    }

    const isWin = plat === 'win32'
    const urlExt: 'zip' | 'gz' = isWin ? 'zip' : 'gz'
    const exeFile = `${name}${isWin ? '.exe' : ''}`

    let versionUrl: string
    let downloadPrefix: string
    if (core === 'mihomo-smart') {
      versionUrl =
        'https://github.com/vernesong/mihomo/releases/download/Prerelease-Alpha/version.txt'
      downloadPrefix = 'https://github.com/vernesong/mihomo/releases/download/Prerelease-Alpha'
    } else if (core === 'mihomo-alpha') {
      versionUrl =
        'https://github.com/MetaCubeX/mihomo/releases/download/Prerelease-Alpha/version.txt'
      downloadPrefix = 'https://github.com/MetaCubeX/mihomo/releases/download/Prerelease-Alpha'
    } else {
      versionUrl = 'https://github.com/MetaCubeX/mihomo/releases/latest/download/version.txt'
      downloadPrefix = 'https://github.com/MetaCubeX/mihomo/releases/download'
    }

    const latestVersion = await fetchGitHubText(versionUrl)
    const isCurrentActiveCore = core === currentAppCore
    const { hasCoreProcess, restartCore } = await import('../core/manager')
    const { mihomoVersion } = await import('../core/mihomoApi')

    if (isCurrentActiveCore && hasCoreProcess() && hasInstalledMihomoCore(core)) {
      try {
        const currentVer = await mihomoVersion()
        if (currentVer?.version?.trim() === latestVersion) {
          return {
            upgraded: false,
            alreadyLatest: true,
            version: latestVersion,
            core
          }
        }
      } catch {
        // ignore version probe failure and continue upgrade
      }
    }

    const downloadURL =
      core === 'mihomo'
        ? `${downloadPrefix}/${latestVersion}/${name}-${latestVersion}.${urlExt}`
        : `${downloadPrefix}/${name}-${latestVersion}.${urlExt}`

    await downloadAndInstallCoreBinary({
      downloadURL,
      targetCoreName: core,
      exeFile,
      urlExt,
      shouldStopRunningCore: isCurrentActiveCore
    })

    if (isCurrentActiveCore) {
      await restartCore()
    }

    return {
      upgraded: true,
      version: latestVersion,
      core
    }
  })
}
