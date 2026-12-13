import crypto from 'crypto'
import http from 'http'
import path from 'path'
import { fileURLToPath } from 'url'
import { existsSync } from 'fs'
import express, { type NextFunction, type Request, type Response } from 'express'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  agentExportBackup,
  agentGetGatewayConfig,
  agentImportBackup,
  agentStageUpgrade
} from '../gateway/agentClient'
import {
  buildSessionSetCookie,
  createSession,
  ensureInitialWebPasswordFromEnv,
  getDefaultWebPort,
  getWebAuthStatus,
  isIpAllowedByAdminCidr,
  isPasswordInitialized,
  isValidSession,
  isWebAuthDisabled,
  normalizeClientIp,
  parseSessionCookie,
  revokeSession,
  SESSION_COOKIE_NAME,
  updateWebPassword,
  verifyPassword
} from '../gateway/auth'
import { getCachedWebEvents, subscribeWebEvents } from './eventBus'
import {
  handlePtyConnection,
  ptyClose,
  ptyStart,
  ptyWrite,
  setElectronPtyEventSink
} from './ptyServer'
import { checkSbWebHealth, proxySbWebHttp, proxySbWebUpgrade } from './sbWebProxy'
import { checkTesseraWebHealth, proxyTesseraHttp } from './tesseraWebProxy'
import {
  checkSubStoreWebHealth,
  createSubStoreAdminApiMiddleware,
  createSubStoreFrontendMiddleware,
  createSubStorePublicLanMiddleware,
  createSubStoreRootAssetFallbackMiddleware,
  invalidateSubStoreAclCache,
  isConstantTimeTokenMatch
} from './subStoreProxy'

export { ptyClose, ptyStart, ptyWrite, setElectronPtyEventSink }

export type WebIpcInvoker = (channel: string, args: unknown[]) => Promise<unknown>

export const KIOSK_INTERNAL_TOKEN = crypto.randomBytes(24).toString('hex')

let cachedAdminCidr = ''
let cachedAdminCidrAt = 0
let cachedTesseraWebPort = 19090
let cachedSniffboxEnable = true
let cachedTesseraEnable = false
let cachedTesseraMihomoNode = true

export function invalidateWebAclCache(): void {
  cachedAdminCidrAt = 0
  invalidateSubStoreAclCache()
}

async function refreshGatewayWebCacheIfNeeded(): Promise<void> {
  const now = Date.now()
  if (now - cachedAdminCidrAt < 2000) {
    return
  }
  try {
    const cfg = await agentGetGatewayConfig()
    cachedAdminCidr = cfg.admin_cidr || ''
    cachedTesseraWebPort = cfg.tessera_web_port || 19090
    cachedSniffboxEnable = cfg.sniffbox_enable !== false
    cachedTesseraEnable = Boolean(cfg.tessera_enable)
    cachedTesseraMihomoNode = cfg.tessera_mihomo_node !== false
    cachedAdminCidrAt = now
  } catch {
    // retain previous cached ACL & port if transient error
  }
}

async function getAdminCidrCached(): Promise<string> {
  await refreshGatewayWebCacheIfNeeded()
  return cachedAdminCidr
}

function isRequestAuthenticated(
  cookieHeader: string | undefined,
  kioskHeader?: string | undefined
): boolean {
  if (isWebAuthDisabled()) {
    return true
  }
  if (kioskHeader && kioskHeader === KIOSK_INTERNAL_TOKEN) {
    return true
  }
  const token = parseSessionCookie(cookieHeader)
  return isValidSession(token)
}

function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error(`Payload exceeds limit (${maxBytes} bytes)`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export interface StartWebServerOptions {
  port?: number
  host?: string
  rendererDir?: string
  invokeIpc: WebIpcInvoker
}

let activeServer: http.Server | null = null
let activeWebPort: number | null = null
let activeHeartbeatTimer: NodeJS.Timeout | null = null
let activeWssIpc: WebSocketServer | null = null
let activeWssPty: WebSocketServer | null = null

const WS_HEARTBEAT_INTERVAL_MS = 30_000
export const WS_EVENT_DROP_BUFFER_BYTES = 512 * 1024
export const WS_TERMINATE_BUFFER_BYTES = 4 * 1024 * 1024
const DROPPABLE_STREAM_CHANNELS = new Set([
  'mihomoLogs',
  'mihomoConnections',
  'mihomoTraffic',
  'mihomoMemory'
])

export type IpcWebSocket = WebSocket & { isAlive?: boolean }

export function deliverWebEventToClient(
  ws: Pick<WebSocket, 'readyState' | 'OPEN' | 'bufferedAmount' | 'send' | 'terminate'>,
  channel: string,
  args: unknown[],
  subscribedChannels: Set<string> | null
): void {
  if (ws.readyState !== ws.OPEN) return
  if (subscribedChannels !== null && !subscribedChannels.has(channel)) return
  if (ws.bufferedAmount > WS_TERMINATE_BUFFER_BYTES) {
    ws.terminate()
    return
  }
  if (DROPPABLE_STREAM_CHANNELS.has(channel) && ws.bufferedAmount > WS_EVENT_DROP_BUFFER_BYTES) {
    return
  }
  ws.send(JSON.stringify({ type: 'event', channel, args }))
}

export function getActiveWebServerPort(): number {
  return activeWebPort ?? getDefaultWebPort()
}

async function getTesseraWebPortSafe(): Promise<number> {
  await refreshGatewayWebCacheIfNeeded()
  return cachedTesseraWebPort || 19090
}

let tesseraReloadTimer: NodeJS.Timeout | null = null

function triggerMihomoReloadAfterTesseraConfigSave(): void {
  cachedAdminCidrAt = 0
  if (tesseraReloadTimer) {
    clearTimeout(tesseraReloadTimer)
  }
  tesseraReloadTimer = setTimeout(() => {
    tesseraReloadTimer = null
    void (async () => {
      await refreshGatewayWebCacheIfNeeded()
      if (!cachedTesseraEnable) return
      if ((process.env.PPGW_DOCKER === '1' || cachedSniffboxEnable !== false) && !cachedTesseraMihomoNode) {
        return
      }
      const [{ hasCoreProcess, restartCore }, { mihomoHotReloadConfig }] = await Promise.all([
        import('../core/manager'),
        import('../core/mihomoApi')
      ])
      if (!hasCoreProcess()) return
      try {
        await mihomoHotReloadConfig()
      } catch {
        await restartCore().catch(() => {})
      }
    })().catch(() => {})
  }, 350)
  tesseraReloadTimer.unref?.()
}

function createKioskTokenExchangeMiddleware(basePrefix: string) {
  const normalized = basePrefix.replace(/\/+$/, '')
  return (req: Request, res: Response, next: NextFunction): void => {
    if (
      req.method === 'GET' &&
      typeof req.query.kioskToken === 'string' &&
      isConstantTimeTokenMatch(req.query.kioskToken, KIOSK_INTERNAL_TOKEN)
    ) {
      const sessionToken = createSession()
      res.setHeader('Set-Cookie', buildSessionSetCookie(sessionToken))
      const u = new URL(req.originalUrl || `${normalized}/`, 'http://localhost')
      u.searchParams.delete('kioskToken')
      const cleanSearch = u.searchParams.toString()
      const cleanPath = u.pathname === normalized ? `${normalized}/` : u.pathname
      res.redirect(302, `${cleanPath}${cleanSearch ? `?${cleanSearch}` : ''}`)
      return
    }
    next()
  }
}

export async function startWebServer(options: StartWebServerOptions): Promise<http.Server> {
  if (activeServer) return activeServer

  await ensureInitialWebPasswordFromEnv()

  const isDockerMode = process.env.PPGW_DOCKER === '1'
  const port = options.port ?? getDefaultWebPort()
  const host = options.host ?? (process.env.PPGW_WEB_HOST || '0.0.0.0')
  const moduleDir =
    typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
  const rendererDir =
    options.rendererDir || process.env.PPGW_RENDERER_DIST || path.join(moduleDir, '../renderer')

  const app = express()
  app.disable('x-powered-by')

  // 0. Public LAN Sub-Store subscription export guard (enforces subStoreAllowLan + constant-time token + proxy_cidr)
  app.use(createSubStorePublicLanMiddleware())

  // 1. admin_cidr ACL guard across all HTTP routes
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    const adminCidr = await getAdminCidrCached()
    const clientIp = normalizeClientIp(req.socket.remoteAddress)
    if (!isIpAllowedByAdminCidr(clientIp, adminCidr)) {
      res.status(403).json({
        ok: false,
        error: `Access denied for ${clientIp} by admin_cidr policy (${adminCidr})`
      })
      return
    }
    next()
  })

  // 2. Auth endpoints (JSON body)
  app.get('/api/auth/status', async (req: Request, res: Response) => {
    try {
      const status = await getWebAuthStatus(req.headers.cookie, req.socket.remoteAddress)
      res.json(status)
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/auth/setup-password', express.json(), async (req: Request, res: Response) => {
    try {
      const cfg = await agentGetGatewayConfig()
      if (isPasswordInitialized(cfg)) {
        res.status(403).json({ ok: false, error: 'Web password is already initialized' })
        return
      }
      const password = String(req.body?.password || '')
      await updateWebPassword('', password, true)
      invalidateWebAclCache()
      const sessionToken = createSession()
      res.setHeader('Set-Cookie', buildSessionSetCookie(sessionToken))
      res.json({ ok: true })
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/auth/login', express.json(), async (req: Request, res: Response) => {
    try {
      const cfg = await agentGetGatewayConfig()
      if (!isPasswordInitialized(cfg)) {
        res.status(400).json({ ok: false, error: 'Password not initialized yet' })
        return
      }
      const password = String(req.body?.password || '')
      if (!verifyPassword(password, cfg.clash_web_password_hash)) {
        res.status(401).json({ ok: false, error: 'Invalid password' })
        return
      }
      const sessionToken = createSession()
      res.setHeader('Set-Cookie', buildSessionSetCookie(sessionToken))
      res.json({ ok: true })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const token = parseSessionCookie(req.headers.cookie)
    revokeSession(token)
    res.setHeader('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0`)
    res.json({ ok: true })
  })

  // Auth middleware for privileged HTTP endpoints & /sb-web reverse proxy
  const requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const kioskHdr =
      typeof req.headers['x-ppgw-kiosk-token'] === 'string'
        ? req.headers['x-ppgw-kiosk-token']
        : typeof req.query.kioskToken === 'string'
          ? req.query.kioskToken
          : undefined
    if (!isRequestAuthenticated(req.headers.cookie, kioskHdr)) {
      res.status(401).json({ ok: false, error: 'Authentication required' })
      return
    }
    next()
  }

  // 3. Appliance binary backup & .upd firmware endpoints
  app.get('/api/appliance/backup.tar.gz', requireAuth, async (_req: Request, res: Response) => {
    try {
      const archive = await agentExportBackup()
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      res.setHeader('Content-Type', 'application/gzip')
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="ppgw-clash-backup-${stamp}.tar.gz"`
      )
      res.send(archive)
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/appliance/backup', requireAuth, async (req: Request, res: Response) => {
    try {
      const body = await readRawBody(req, 128 * 1024 * 1024)
      const result = await agentImportBackup(body)
      invalidateWebAclCache()
      res.json(result)
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/appliance/upgrade', requireAuth, async (req: Request, res: Response) => {
    try {
      const body = await readRawBody(req, 512 * 1024 * 1024)
      const result = await agentStageUpgrade(body)
      res.json(result)
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 4. Reverse proxy Sniffbox Telemetry (/ui, /sniffbox, /data, /upgrade/geo, /sb-web) -> loopback 127.0.0.1:17880
  if (!isDockerMode) {
    app.get('/api/sbweb/health', requireAuth, async (_req: Request, res: Response) => {
      const health = await checkSbWebHealth()
      res.json(health)
    })

    app.use(
      ['/sb-web', '/ui', '/sniffbox', '/data', '/upgrade/geo'],
      requireAuth,
      (req: Request, res: Response) => {
        proxySbWebHttp(req, res)
      }
    )

    app.use(
      ['/configs', '/connections', '/proxies', '/group', '/providers', '/rules'],
      requireAuth,
      (req: Request, res: Response, next: NextFunction) => {
        if (req.method === 'GET' && String(req.headers.accept || '').includes('text/html')) {
          next()
          return
        }
        proxySbWebHttp(req, res)
      }
    )
  }

  // 4a-2. Reverse proxy TESSERA client web UI (/tessera/*) -> loopback 127.0.0.1:<tessera_web_port> (Kiosk, Web & Docker)
  app.get('/api/tessera/health', requireAuth, async (_req: Request, res: Response) => {
    const portOverride = await getTesseraWebPortSafe()
    const health = await checkTesseraWebHealth(portOverride)
    res.json(health)
  })

  app.use('/tessera', createKioskTokenExchangeMiddleware('/tessera'))
  app.use('/tessera', requireAuth, (req: Request, res: Response) => {
    proxyTesseraHttp(
      req,
      res,
      cachedTesseraWebPort || 19090,
      triggerMihomoReloadAfterTesseraConfigSave
    )
  })

  // 4b. Sub-Store Frontend & Backend reverse proxy (works across Kiosk, Web & Docker)
  app.get('/api/substore/health', requireAuth, async (_req: Request, res: Response) => {
    const health = await checkSubStoreWebHealth()
    res.json(health)
  })

  app.use('/sub-store-frontend', createKioskTokenExchangeMiddleware('/sub-store-frontend'))
  app.use('/sub-store-frontend', requireAuth, createSubStoreFrontendMiddleware())
  app.use('/sub-store-api', requireAuth, createSubStoreAdminApiMiddleware())

  // 5. Built React renderer static assets + SPA fallback
  const resolvedRendererRoot = path.resolve(rendererDir)
  if (existsSync(resolvedRendererRoot)) {
    app.use(express.static(resolvedRendererRoot))
    app.use(createSubStoreRootAssetFallbackMiddleware())
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/') || req.path.startsWith('/ws/')) {
        next()
        return
      }
      const indexHtml = path.join(resolvedRendererRoot, 'index.html')
      if (existsSync(indexHtml)) {
        res.sendFile('index.html', { root: resolvedRendererRoot })
      } else {
        next()
      }
    })
  }

  const server = http.createServer(app)
  const wssIpc = new WebSocketServer({ noServer: true })
  const wssPty = new WebSocketServer({ noServer: true })
  activeWssIpc = wssIpc
  activeWssPty = wssPty

  const heartbeatTimer = setInterval(() => {
    for (const client of wssIpc.clients) {
      const ipcClient = client as IpcWebSocket
      if (ipcClient.isAlive === false || ipcClient.bufferedAmount > WS_TERMINATE_BUFFER_BYTES) {
        ipcClient.terminate()
        continue
      }
      ipcClient.isAlive = false
      if (ipcClient.readyState === ipcClient.OPEN) {
        try {
          ipcClient.ping()
        } catch {
          ipcClient.terminate()
        }
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref()
  activeHeartbeatTimer = heartbeatTimer

  wssIpc.on('connection', (rawWs: WebSocket) => {
    const ws = rawWs as IpcWebSocket
    ws.isAlive = true
    let subscribedChannels: Set<string> | null = null
    let unsubscribed = false

    const unsubscribe = subscribeWebEvents((channel, args) => {
      deliverWebEventToClient(ws, channel, args, subscribedChannels)
    })

    const cleanup = (): void => {
      if (unsubscribed) return
      unsubscribed = true
      unsubscribe()
    }

    ws.on('pong', () => {
      ws.isAlive = true
    })

    for (const [channel, args] of getCachedWebEvents()) {
      deliverWebEventToClient(ws, channel, args, subscribedChannels)
    }

    ws.on('message', async (raw) => {
      ws.isAlive = true
      let parsed: {
        id?: string | number
        type?: string
        channel?: string
        channels?: unknown[]
        args?: unknown[]
      }
      try {
        parsed = JSON.parse(String(raw))
      } catch {
        return
      }

      if (parsed.type === 'ping') {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', id: parsed.id }))
        }
        return
      }

      if (parsed.type === 'subscribe' && Array.isArray(parsed.channels)) {
        subscribedChannels = new Set(
          parsed.channels.filter((channel): channel is string => typeof channel === 'string')
        )
        for (const [channel, args] of getCachedWebEvents()) {
          deliverWebEventToClient(ws, channel, args, subscribedChannels)
        }
        return
      }

      if (parsed.type !== 'invoke' || !parsed.channel) return

      const args = Array.isArray(parsed.args) ? parsed.args : []
      let result: unknown
      try {
        result = await options.invokeIpc(parsed.channel, args)
        if (
          parsed.channel === 'gatewayApplyConfig' ||
          parsed.channel === 'applianceSetWebPassword'
        ) {
          invalidateWebAclCache()
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        result = { invokeError: message }
      }

      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ id: parsed.id, type: 'result', result }))
      }
    })

    ws.on('close', cleanup)
    ws.on('error', cleanup)
  })

  wssPty.on('connection', (ws: WebSocket) => {
    handlePtyConnection(ws)
  })

  server.on('upgrade', async (req, socket, head) => {
    try {
      const adminCidr = await getAdminCidrCached()
      const clientIp = normalizeClientIp(req.socket.remoteAddress)
      if (!isIpAllowedByAdminCidr(clientIp, adminCidr)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }

      const u = new URL(req.url || '/', 'http://localhost')
      const kioskParam = u.searchParams.get('kioskToken') || undefined
      if (!isRequestAuthenticated(req.headers.cookie, kioskParam)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }

      if (u.pathname === '/ws/ipc') {
        wssIpc.handleUpgrade(req, socket, head, (ws) => {
          wssIpc.emit('connection', ws, req)
        })
        return
      }

      if (u.pathname === '/ws/pty') {
        wssPty.handleUpgrade(req, socket, head, (ws) => {
          wssPty.emit('connection', ws, req)
        })
        return
      }

      if (
        !isDockerMode &&
        (u.pathname.startsWith('/sb-web') ||
          u.pathname.startsWith('/ui') ||
          u.pathname.startsWith('/sniffbox'))
      ) {
        proxySbWebUpgrade(req, socket, head)
        return
      }

      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
    } catch {
      socket.destroy()
    }
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

  activeServer = server
  const addr = server.address()
  if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
    activeWebPort = addr.port
    process.env.PPGW_WEB_PORT = String(addr.port)
  } else {
    activeWebPort = port
  }
  return server
}

export async function stopWebServer(): Promise<void> {
  if (activeHeartbeatTimer) {
    clearInterval(activeHeartbeatTimer)
    activeHeartbeatTimer = null
  }
  if (activeWssIpc) {
    for (const client of activeWssIpc.clients) {
      client.terminate()
    }
    activeWssIpc.close()
    activeWssIpc = null
  }
  if (activeWssPty) {
    for (const client of activeWssPty.clients) {
      client.terminate()
    }
    activeWssPty.close()
    activeWssPty = null
  }
  if (!activeServer) return
  const srv = activeServer
  activeServer = null
  activeWebPort = null
  await new Promise<void>((resolve) => srv.close(() => resolve()))
}
