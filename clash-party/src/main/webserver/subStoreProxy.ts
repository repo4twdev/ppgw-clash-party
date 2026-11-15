import crypto from 'crypto'
import { existsSync } from 'fs'
import { readFile, stat } from 'fs/promises'
import http from 'http'
import path from 'path'
import type { NextFunction, Request, Response } from 'express'
import { agentGetGatewayConfig } from '../gateway/agentClient'
import { isIpAllowedByAdminCidr, normalizeClientIp } from '../gateway/auth'

async function loadAppConfigLazy(): Promise<Partial<IAppConfig>> {
  const { getAppConfig } = await import('../config')
  return await getAppConfig()
}

async function resolveFrontendDirLazy(): Promise<string> {
  const { subStoreFrontendDir } = await import('../utils/dirs')
  return subStoreFrontendDir()
}

const PUBLIC_SUBSTORE_ROUTE_RE =
  /^\/sub-store-api\/([^/?#]+)\/(download\/.+|share\/.+|api\/file\/[^/?#]+)$/

let cachedProxyCidr = ''
let cachedProxyCidrAt = 0

export function invalidateSubStoreAclCache(): void {
  cachedProxyCidrAt = 0
}

async function getProxyCidrCached(
  loadGatewayConfig: () => Promise<{ proxy_cidr?: string }>
): Promise<string> {
  const now = Date.now()
  if (now - cachedProxyCidrAt < 2000) {
    return cachedProxyCidr
  }
  try {
    const cfg = await loadGatewayConfig()
    cachedProxyCidr = cfg.proxy_cidr || ''
    cachedProxyCidrAt = now
  } catch {
    // keep cached value on transient error
  }
  return cachedProxyCidr
}

export function isConstantTimeTokenMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false
  const digestA = crypto.createHash('sha256').update(provided, 'utf8').digest()
  const digestB = crypto.createHash('sha256').update(expected, 'utf8').digest()
  return crypto.timingSafeEqual(digestA, digestB)
}

export function rewriteSubStoreIndexHtml(html: string, basePrefix = '/sub-store-frontend'): string {
  const normalizedBase = `${basePrefix.replace(/\/+$/, '')}/`
  const defaultLocaleScript =
    '<script id="substore-default-locale">try{if(!localStorage.getItem("locale"))localStorage.setItem("locale","zh")}catch{}</script>'
  let out = html
    .replace(/<script[^>]*src="\/registerSW\.js"[^>]*><\/script>/gi, '')
    .replace(/\b(href|src)="\/(?!\/|sub-store-frontend\/)/g, `$1="${normalizedBase}`)
  if (!/<base\s/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, `<head$1>\n  <base href="${normalizedBase}" />`)
  }
  if (!/id=["']substore-default-locale["']/i.test(out)) {
    if (/<base\b[^>]*>/i.test(out)) {
      out = out.replace(/(<base\b[^>]*>)/i, `$1\n  ${defaultLocaleScript}`)
    } else {
      out = out.replace(/<head([^>]*)>/i, `<head$1>\n  ${defaultLocaleScript}`)
    }
  }
  return out
}

export function rewriteSubStoreCssAsset(css: string, basePrefix = '/sub-store-frontend'): string {
  const normalizedBase = `${basePrefix.replace(/\/+$/, '')}/`
  return css.replace(
    /url\(\s*(["']?)\/(?!\/|sub-store-frontend\/)/gi,
    `url($1${normalizedBase}`
  )
}

export function rewriteSubStoreJsAsset(js: string, basePrefix = '/sub-store-frontend'): string {
  const baseNoSlash = basePrefix.replace(/\/+$/, '')
  const normalizedBase = `${baseNoSlash}/`
  return js
    .replace(
      /return\s*"\/"\s*\+\s*([A-Za-z_$][A-Za-z0-9_$]*)/g,
      `return"${normalizedBase}"+$1`
    )
    .replace(/(["'`])\/images\//g, `$1${normalizedBase}images/`)
    .replace(
      /(["'])\/subs\1(\s*[!=]==?\s*window\.location\.pathname)/g,
      `$1${baseNoSlash}/subs$1$2`
    )
    .replace(
      /(window\.location\.pathname\s*[!=]==?\s*)(["'])\/subs\2/g,
      `$1$2${baseNoSlash}/subs$2`
    )
    .replace(
      /new URL\(window\.location\.origin\)/g,
      `new URL(window.location.origin+"${normalizedBase}")`
    )
    .replace(
      /localStorage\.getItem\((["'])locale\1\)\s*\|\|\s*navigator\.language/g,
      'localStorage.getItem($1locale$1)||"zh"'
    )
}

export interface SubStoreProxyDeps {
  getConfig?: () => Promise<Partial<IAppConfig>>
  getGatewayConfig?: () => Promise<{ proxy_cidr?: string }>
  getBackendPort?: () => Promise<number | null>
  getFrontendDir?: () => string | Promise<string>
}

async function resolveActiveBackendPort(): Promise<number | null> {
  const subStoreMod = await import('../resolve/subStore')
  if (subStoreMod.subStorePort) return subStoreMod.subStorePort
  const cfg = await loadAppConfigLazy()
  if (cfg.useSubStore !== false && !cfg.useCustomSubStore) {
    await subStoreMod.startSubStoreServer()
  }
  return subStoreMod.subStorePort
}

export function proxySubStoreHttp(
  req: Request,
  res: Response,
  port: number,
  targetPath: string
): void {
  const outHeaders: http.OutgoingHttpHeaders = { ...req.headers }
  outHeaders.host = `127.0.0.1:${port}`
  delete outHeaders['accept-encoding']
  delete outHeaders.cookie
  delete outHeaders.origin
  delete outHeaders['x-ppgw-kiosk-token']

  const upstream = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path: targetPath,
      method: req.method,
      headers: outHeaders,
      agent: false,
      timeout: 60000
    },
    (upRes) => {
      const respHeaders = { ...upRes.headers }
      res.writeHead(upRes.statusCode ?? 502, respHeaders)
      if (typeof (res as Response & { flushHeaders?: () => void }).flushHeaders === 'function') {
        res.flushHeaders()
      }
      upRes.pipe(res)
    }
  )

  upstream.on('timeout', () => {
    upstream.destroy(new Error('upstream timeout'))
  })

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({
        ok: false,
        error: `Sub-Store backend (127.0.0.1:${port}) unavailable: ${err.message}`
      })
    } else {
      res.end()
    }
  })

  res.on('close', () => {
    if (!res.writableEnded) {
      upstream.destroy()
    }
  })

  req.pipe(upstream)
}

export function createSubStorePublicLanMiddleware(deps: SubStoreProxyDeps = {}) {
  const loadConfig = deps.getConfig ?? loadAppConfigLazy
  const loadGatewayConfig = deps.getGatewayConfig ?? (() => agentGetGatewayConfig())
  const loadPort = deps.getBackendPort ?? resolveActiveBackendPort

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const rawUrl = req.originalUrl || req.url || '/'
    const qIdx = rawUrl.indexOf('?')
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
    const search = qIdx === -1 ? '' : rawUrl.slice(qIdx)

    if (!pathname.startsWith('/sub-store-api/')) {
      next()
      return
    }

    // Only GET/HEAD on subscription download / share / single-file export may use public LAN access.
    // All management endpoints (/api/subs, /api/settings, POST/PATCH/DELETE, etc.) fall through to admin_cidr + requireAuth.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next()
      return
    }

    const match = pathname.match(PUBLIC_SUBSTORE_ROUTE_RE)
    if (!match) {
      next()
      return
    }

    const providedToken = decodeURIComponent(match[1])
    const cfg = await loadConfig()
    const enabled = cfg.useSubStore !== false
    const useCustom = cfg.useCustomSubStore === true
    const allowLan = cfg.subStoreAllowLan !== false
    const expectedToken = (cfg.subStoreToken || '').trim()

    if (!enabled || useCustom || !expectedToken) {
      res.status(403).json({
        ok: false,
        error: 'Sub-Store LAN subscription access is disabled'
      })
      return
    }

    // When public LAN subscription sharing is disabled, fall through to admin_cidr + requireAuth
    // so authenticated administrators can still preview/download inside the Web UI.
    if (!allowLan) {
      next()
      return
    }

    if (!isConstantTimeTokenMatch(providedToken, expectedToken)) {
      res.status(403).json({ ok: false, error: 'Invalid Sub-Store token' })
      return
    }

    const proxyCidr = await getProxyCidrCached(loadGatewayConfig)
    const clientIp = normalizeClientIp(req.socket.remoteAddress)
    if (!isIpAllowedByAdminCidr(clientIp, proxyCidr)) {
      res.status(403).json({
        ok: false,
        error: `Access denied for ${clientIp} by proxy_cidr policy (${proxyCidr})`
      })
      return
    }

    const port = await loadPort()
    if (!port) {
      res.status(503).json({ ok: false, error: 'Sub-Store backend is not running' })
      return
    }

    const strippedPath = pathname.replace(/^\/sub-store-api/, '')
    proxySubStoreHttp(req, res, port, `${strippedPath}${search}`)
  }
}

export function createSubStoreAdminApiMiddleware(deps: SubStoreProxyDeps = {}) {
  const loadConfig = deps.getConfig ?? loadAppConfigLazy
  const loadPort = deps.getBackendPort ?? resolveActiveBackendPort

  return async (req: Request, res: Response): Promise<void> => {
    const cfg = await loadConfig()
    if (cfg.useSubStore === false) {
      res.status(503).json({ ok: false, error: 'Sub-Store is disabled' })
      return
    }
    if (cfg.useCustomSubStore) {
      res.status(400).json({ ok: false, error: 'Built-in Sub-Store is bypassed by custom backend' })
      return
    }

    const rawUrl = req.originalUrl || req.url || '/'
    const qIdx = rawUrl.indexOf('?')
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
    const search = qIdx === -1 ? '' : rawUrl.slice(qIdx)

    const strippedPath = pathname.replace(/^\/sub-store-api/, '') || '/'
    const firstSeg = decodeURIComponent(strippedPath.split('/').filter(Boolean)[0] || '')
    const expectedToken = (cfg.subStoreToken || '').trim()

    if (!expectedToken || !isConstantTimeTokenMatch(firstSeg, expectedToken)) {
      res.status(403).json({ ok: false, error: 'Invalid Sub-Store token' })
      return
    }

    const port = await loadPort()
    if (!port) {
      res.status(503).json({ ok: false, error: 'Sub-Store backend is not running' })
      return
    }

    proxySubStoreHttp(req, res, port, `${strippedPath}${search}`)
  }
}

export function createSubStoreFrontendMiddleware(deps: SubStoreProxyDeps = {}) {
  const resolveFrontendRoot = deps.getFrontendDir ?? resolveFrontendDirLazy

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next()
      return
    }

    const rawUrl = req.originalUrl || req.url || '/sub-store-frontend/'
    const qIdx = rawUrl.indexOf('?')
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
    const search = qIdx === -1 ? '' : rawUrl.slice(qIdx)

    if (pathname === '/sub-store-frontend') {
      res.redirect(302, `/sub-store-frontend/${search}`)
      return
    }

    const frontendRoot = path.resolve(await resolveFrontendRoot())
    const indexHtmlPath = path.join(frontendRoot, 'index.html')
    if (!existsSync(indexHtmlPath)) {
      res.status(503).json({ ok: false, error: 'Sub-Store frontend assets not found' })
      return
    }

    let subPath = ''
    try {
      subPath = decodeURIComponent(pathname.replace(/^\/sub-store-frontend\/?/, ''))
    } catch {
      res.status(400).end()
      return
    }
    const candidatePath = path.resolve(frontendRoot, subPath || 'index.html')
    if (
      candidatePath !== frontendRoot &&
      !candidatePath.startsWith(`${frontendRoot}${path.sep}`)
    ) {
      res.status(403).end()
      return
    }

    let targetFile = candidatePath
    let isFile = false
    try {
      const st = await stat(targetFile)
      isFile = st.isFile()
    } catch {
      isFile = false
    }

    if (!isFile) {
      const ext = path.extname(subPath).toLowerCase()
      // Missing static asset (.js/.css/.png/etc.) should 404 rather than returning HTML
      if (ext && ext !== '.html') {
        res.status(404).end()
        return
      }
      targetFile = indexHtmlPath
    }

    if (targetFile === indexHtmlPath) {
      const rawHtml = await readFile(indexHtmlPath, 'utf8')
      const rewritten = rewriteSubStoreIndexHtml(rawHtml, '/sub-store-frontend')
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.send(rewritten)
      return
    }

    if (targetFile.endsWith('.js')) {
      const rawJs = await readFile(targetFile, 'utf8')
      const rewrittenJs = rewriteSubStoreJsAsset(rawJs, '/sub-store-frontend')
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
      res.setHeader(
        'Cache-Control',
        /-[0-9a-f]{8}\.js$/i.test(targetFile) ? 'public, max-age=31536000, immutable' : 'no-cache'
      )
      res.send(rewrittenJs)
      return
    }

    if (targetFile.endsWith('.css')) {
      const rawCss = await readFile(targetFile, 'utf8')
      const rewrittenCss = rewriteSubStoreCssAsset(rawCss, '/sub-store-frontend')
      res.setHeader('Content-Type', 'text/css; charset=utf-8')
      res.setHeader(
        'Cache-Control',
        /-[0-9a-f]{8}\.css$/i.test(targetFile) ? 'public, max-age=31536000, immutable' : 'no-cache'
      )
      res.send(rewrittenCss)
      return
    }

    const relTarget = path.relative(frontendRoot, targetFile).split(path.sep).join('/')
    if (!relTarget || relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
      res.status(403).end()
      return
    }
    res.sendFile(relTarget, { root: frontendRoot })
  }
}

export function createSubStoreRootAssetFallbackMiddleware(deps: SubStoreProxyDeps = {}) {
  const resolveFrontendRoot = deps.getFrontendDir ?? resolveFrontendDirLazy

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next()
      return
    }
    const referer = String(req.headers.referer || '')
    if (!referer.includes('/sub-store-frontend')) {
      next()
      return
    }
    const ext = path.extname(req.path).toLowerCase()
    if (!ext || ext === '.html') {
      next()
      return
    }
    const frontendRoot = path.resolve(await resolveFrontendRoot())
    let rel = ''
    try {
      rel = decodeURIComponent(req.path.replace(/^\/+/, ''))
    } catch {
      next()
      return
    }
    const candidate = path.resolve(frontendRoot, rel)
    if (!candidate.startsWith(`${frontendRoot}${path.sep}`)) {
      next()
      return
    }
    try {
      const st = await stat(candidate)
      if (st.isFile()) {
        const relCandidate = path.relative(frontendRoot, candidate).split(path.sep).join('/')
        if (!relCandidate || relCandidate.startsWith('..') || path.isAbsolute(relCandidate)) {
          next()
          return
        }
        res.sendFile(relCandidate, { root: frontendRoot })
        return
      }
    } catch {
      // fall through
    }
    next()
  }
}

export async function checkSubStoreWebHealth(timeoutMs = 1500): Promise<{
  ok: boolean
  enabled: boolean
  running: boolean
  useCustomBackend: boolean
  customBackendUrl: string
  port: number | null
  error?: string
}> {
  const { getSubStoreStatus } = await import('../resolve/subStore')
  const status = await getSubStoreStatus()
  if (!status.enabled) {
    return {
      ok: false,
      enabled: false,
      running: false,
      useCustomBackend: status.useCustomBackend,
      customBackendUrl: status.customBackendUrl,
      port: null,
      error: 'disabled'
    }
  }

  if (status.useCustomBackend) {
    const customUrl = status.customBackendUrl.trim()
    return {
      ok: Boolean(customUrl),
      enabled: true,
      running: Boolean(customUrl),
      useCustomBackend: true,
      customBackendUrl: customUrl,
      port: null,
      ...(customUrl ? {} : { error: 'Custom Sub-Store URL is empty' })
    }
  }

  const port = await resolveActiveBackendPort()
  if (!port || !status.token) {
    return {
      ok: false,
      enabled: true,
      running: false,
      useCustomBackend: false,
      customBackendUrl: '',
      port: null,
      error: 'Sub-Store backend is not running'
    }
  }

  return await new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: `/${encodeURIComponent(status.token)}/api/utils/env`,
        timeout: timeoutMs
      },
      (res) => {
        res.resume()
        const code = res.statusCode ?? 502
        const ok = code >= 200 && code < 400
        resolve({
          ok,
          enabled: true,
          running: ok,
          useCustomBackend: false,
          customBackendUrl: '',
          port,
          ...(ok ? {} : { error: `HTTP ${code}` })
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error('timeout'))
    })
    req.on('error', (err) => {
      resolve({
        ok: false,
        enabled: true,
        running: false,
        useCustomBackend: false,
        customBackendUrl: '',
        port,
        error: err.message
      })
    })
  })
}
