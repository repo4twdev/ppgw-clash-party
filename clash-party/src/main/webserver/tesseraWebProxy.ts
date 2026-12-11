import http from 'http'
import type { Request, Response } from 'express'

export function getTesseraWebTarget(portOverride?: number): { hostname: string; port: number } {
  const raw = process.env.PPGW_TESSERA_WEB_TARGET
  if (raw) {
    try {
      const u = new URL(raw)
      return {
        hostname: u.hostname || '127.0.0.1',
        port: Number(u.port || portOverride || 19090)
      }
    } catch {
      // fall through to default loopback target
    }
  }
  const p = Number(portOverride)
  return {
    hostname: '127.0.0.1',
    port: Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 19090
  }
}

export function resolveTesseraEntryRedirect(originalUrl: string): string | null {
  const qIdx = originalUrl.indexOf('?')
  const pathname = qIdx >= 0 ? originalUrl.slice(0, qIdx) : originalUrl
  const search = qIdx >= 0 ? originalUrl.slice(qIdx) : ''
  if (pathname === '/tessera') {
    return `/tessera/${search}`
  }
  return null
}

export function rewriteTesseraPath(originalUrl: string): {
  targetPath: string
  strippedPrefix: boolean
} {
  if (
    originalUrl === '/tessera' ||
    originalUrl.startsWith('/tessera/') ||
    originalUrl.startsWith('/tessera?')
  ) {
    const stripped = originalUrl.replace(/^\/tessera/, '')
    if (!stripped) {
      return { targetPath: '/', strippedPrefix: true }
    }
    if (stripped.startsWith('?')) {
      return { targetPath: `/${stripped}`, strippedPrefix: true }
    }
    return { targetPath: stripped, strippedPrefix: true }
  }
  return { targetPath: originalUrl || '/', strippedPrefix: false }
}

export async function checkTesseraWebHealth(
  portOverride?: number,
  timeoutMs = 1500
): Promise<{ ok: boolean; target: string; error?: string }> {
  const { hostname, port } = getTesseraWebTarget(portOverride)
  const target = `http://${hostname}:${port}`
  return await new Promise((resolve) => {
    const req = http.request(
      {
        hostname,
        port,
        path: '/api/auth/status',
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

export function proxyTesseraHttp(
  req: Request,
  res: Response,
  portOverride?: number,
  onConfigMutated?: () => void
): void {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const redirectLocation = resolveTesseraEntryRedirect(req.originalUrl)
    if (redirectLocation) {
      res.redirect(302, redirectLocation)
      return
    }
  }

  const { hostname, port } = getTesseraWebTarget(portOverride)
  const { targetPath, strippedPrefix } = rewriteTesseraPath(req.originalUrl)

  const outHeaders: http.OutgoingHttpHeaders = { ...req.headers }
  const originalHost = typeof req.headers.host === 'string' ? req.headers.host : ''
  if (originalHost) {
    outHeaders['x-forwarded-host'] = originalHost
  }
  outHeaders['x-forwarded-prefix'] = '/tessera'
  outHeaders.host = `${hostname}:${port}`
  delete outHeaders['x-ppgw-kiosk-token']
  if (typeof outHeaders.origin === 'string' && outHeaders.origin.length > 0) {
    outHeaders.origin = `http://${hostname}:${port}`
  }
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
      delete respHeaders['x-frame-options']
      if (
        strippedPrefix &&
        typeof respHeaders.location === 'string' &&
        respHeaders.location.startsWith('/') &&
        !respHeaders.location.startsWith('/tessera/')
      ) {
        respHeaders.location = `/tessera${respHeaders.location}`
      }

      const contentType = String(respHeaders['content-type'] || '')
      const purePath = targetPath.split('?')[0]
      const statusCode = upRes.statusCode ?? 502
      if (
        onConfigMutated &&
        statusCode >= 200 &&
        statusCode < 300 &&
        (req.method === 'PUT' || req.method === 'POST') &&
        (purePath === '/api/config' || purePath === '/api/reload')
      ) {
        onConfigMutated()
      }
      const shouldRewriteText =
        req.method === 'GET' &&
        (purePath === '/' || purePath === '/index.html' || purePath === '/app.js') &&
        (contentType.includes('text/html') || contentType.includes('javascript'))

      if (!shouldRewriteText) {
        res.writeHead(statusCode, respHeaders)
        upRes.pipe(res)
        return
      }

      const chunks: Buffer[] = []
      upRes.on('data', (chunk: Buffer) => chunks.push(chunk))
      upRes.on('end', () => {
        let body = Buffer.concat(chunks).toString('utf-8')
        body = body
          .replace(/href="\/metrics"/g, 'href="metrics"')
          .replace(/href:\s*'\/metrics'/g, "href: 'metrics'")
        const buf = Buffer.from(body, 'utf-8')
        delete respHeaders['content-length']
        delete respHeaders['content-encoding']
        delete respHeaders['transfer-encoding']
        respHeaders['content-length'] = String(buf.length)
        res.writeHead(upRes.statusCode ?? 502, respHeaders)
        res.end(buf)
      })
    }
  )

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({
        ok: false,
        error: `tessera-client upstream (${hostname}:${port}) unavailable: ${err.message}`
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
