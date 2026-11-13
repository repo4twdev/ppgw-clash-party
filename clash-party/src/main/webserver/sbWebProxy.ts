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

function rewriteSbWebPath(originalUrl: string): string {
  const stripped = originalUrl.replace(/^\/sb-web/, '')
  if (!stripped || stripped === '/') {
    return '/ui/'
  }
  return stripped
}

export function proxySbWebHttp(req: Request, res: Response): void {
  const { hostname, port } = getSbWebTarget()
  const targetPath = rewriteSbWebPath(req.originalUrl)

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
      // Rewrite root-relative redirects from sb-web so they stay under /sb-web
      if (typeof respHeaders.location === 'string' && respHeaders.location.startsWith('/')) {
        respHeaders.location = `/sb-web${respHeaders.location}`
      }
      res.writeHead(upRes.statusCode ?? 502, respHeaders)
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

  req.pipe(upstream)
}

export function proxySbWebUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer
): void {
  const { hostname, port } = getSbWebTarget()
  const targetPath = rewriteSbWebPath(req.url || '/sb-web/')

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
