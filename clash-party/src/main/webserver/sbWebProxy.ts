import http from 'http'
import net from 'net'
import type { Duplex } from 'stream'
import type { Request, Response } from 'express'

export function getSbWebTarget(): { hostname: string; port: number } {
  const raw = process.env.PPGW_SBWEB_TARGET || 'http://127.0.0.1:17880'
  try {
    const u = new URL(raw)
    return {
      hostname: u.hostname || '127.0.0.1',
      port: Number(u.port || 17880)
    }
  } catch {
    return { hostname: '127.0.0.1', port: 17880 }
  }
}

export function resolveSbWebEntryRedirect(originalUrl: string): string | null {
  const qIdx = originalUrl.indexOf('?')
  const pathname = qIdx >= 0 ? originalUrl.slice(0, qIdx) : originalUrl
  const search = qIdx >= 0 ? originalUrl.slice(qIdx) : ''
  if (pathname === '/sb-web' || pathname === '/sb-web/') {
    return `/ui/${search}`
  }
  return null
}

export function rewriteSbWebPath(originalUrl: string): {
  targetPath: string
  strippedPrefix: boolean
} {
  if (
    originalUrl === '/sb-web' ||
    originalUrl.startsWith('/sb-web/') ||
    originalUrl.startsWith('/sb-web?')
  ) {
    const stripped = originalUrl.replace(/^\/sb-web/, '')
    if (!stripped || stripped === '/') {
      return { targetPath: '/ui/', strippedPrefix: true }
    }
    if (stripped.startsWith('?')) {
      return { targetPath: `/ui/${stripped}`, strippedPrefix: true }
    }
    return { targetPath: stripped, strippedPrefix: true }
  }
  return { targetPath: originalUrl || '/ui/', strippedPrefix: false }
}

export async function checkSbWebHealth(
  timeoutMs = 1500
): Promise<{ ok: boolean; target: string; error?: string }> {
  const { hostname, port } = getSbWebTarget()
  const target = `http://${hostname}:${port}`
  return await new Promise((resolve) => {
    const req = http.request(
      {
        hostname,
        port,
        path: '/ui/',
        method: 'GET',
        agent: false,
        timeout: timeoutMs
      },
      (res) => {
        res.resume()
        const code = res.statusCode ?? 502
        resolve({
          ok: code >= 200 && code < 500,
          target,
          ...(code >= 500 ? { error: `HTTP ${code}` } : {})
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error('timeout'))
    })
    req.on('error', (err) => {
      resolve({ ok: false, target, error: err.message })
    })
    req.end()
  })
}

export function proxySbWebHttp(req: Request, res: Response): void {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const redirectLocation = resolveSbWebEntryRedirect(req.originalUrl)
    if (redirectLocation) {
      res.redirect(302, redirectLocation)
      return
    }
  }

  const { hostname, port } = getSbWebTarget()
  const { targetPath, strippedPrefix } = rewriteSbWebPath(req.originalUrl)

  const outHeaders: http.OutgoingHttpHeaders = { ...req.headers }
  outHeaders.host = `${hostname}:${port}`
  delete outHeaders['accept-encoding']

  const upstream = http.request(
    {
      hostname,
      port,
      path: targetPath,
      method: req.method,
      headers: outHeaders,
      agent: false,
      timeout: 30000
    },
    (upRes) => {
      const respHeaders = { ...upRes.headers }
      if (
        strippedPrefix &&
        typeof respHeaders.location === 'string' &&
        respHeaders.location.startsWith('/')
      ) {
        respHeaders.location = `/sb-web${respHeaders.location}`
      }
      if (String(respHeaders['content-type'] || '').includes('text/event-stream')) {
        upstream.setTimeout(0)
      }
      res.writeHead(upRes.statusCode ?? 502, respHeaders)
      if (typeof (res as Response & { flushHeaders?: () => void }).flushHeaders === 'function') {
        res.flushHeaders()
      }
      upRes.pipe(res)
    }
  )

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({
        ok: false,
        error: `sb-web upstream (${hostname}:${port}) unavailable: ${err.message}`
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

export function proxySbWebUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
  const { hostname, port } = getSbWebTarget()
  const { targetPath } = rewriteSbWebPath(req.url || '/ui/')

  const upstream = net.connect(port, hostname, () => {
    const lines: string[] = [`${req.method || 'GET'} ${targetPath} HTTP/${req.httpVersion}`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]
      const v = req.rawHeaders[i + 1]
      if (k.toLowerCase() === 'host') {
        lines.push(`Host: ${hostname}:${port}`)
      } else {
        lines.push(`${k}: ${v}`)
      }
    }
    lines.push('', '')
    upstream.write(lines.join('\r\n'))
    if (head && head.length > 0) {
      upstream.write(head)
    }
    socket.pipe(upstream).pipe(socket)
  })

  upstream.on('error', () => {
    socket.destroy()
  })
  socket.on('error', () => {
    upstream.destroy()
  })
}
