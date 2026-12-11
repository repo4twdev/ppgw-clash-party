import http from 'http'
import type { AddressInfo } from 'net'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveTesseraEntryRedirect, rewriteTesseraPath } from './tesseraWebProxy'
import {
  getActiveWebServerPort,
  KIOSK_INTERNAL_TOKEN,
  startWebServer,
  stopWebServer
} from './index'

describe('tesseraWebProxy routing & reverse proxy integration', () => {
  const prevTarget = process.env.PPGW_TESSERA_WEB_TARGET

  afterEach(async () => {
    await stopWebServer()
    if (prevTarget === undefined) {
      delete process.env.PPGW_TESSERA_WEB_TARGET
    } else {
      process.env.PPGW_TESSERA_WEB_TARGET = prevTarget
    }
  })

  it('resolves bare /tessera entry redirect and strips /tessera prefix cleanly', () => {
    expect(resolveTesseraEntryRedirect('/tessera')).toBe('/tessera/')
    expect(resolveTesseraEntryRedirect('/tessera?kioskToken=abc')).toBe('/tessera/?kioskToken=abc')
    expect(resolveTesseraEntryRedirect('/tessera/')).toBeNull()
    expect(resolveTesseraEntryRedirect('/tessera/api/status')).toBeNull()

    expect(rewriteTesseraPath('/tessera')).toEqual({ targetPath: '/', strippedPrefix: true })
    expect(rewriteTesseraPath('/tessera/')).toEqual({ targetPath: '/', strippedPrefix: true })
    expect(rewriteTesseraPath('/tessera?foo=1')).toEqual({
      targetPath: '/?foo=1',
      strippedPrefix: true
    })
    expect(rewriteTesseraPath('/tessera/api/status')).toEqual({
      targetPath: '/api/status',
      strippedPrefix: true
    })
  })

  it('requires auth, rewrites Origin & strips X-Frame-Options, and proxies /tessera/*', async () => {
    let seenPostOrigin = ''
    let seenPostHost = ''
    let seenXfh = ''
    const upstream = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Frame-Options': 'DENY'
        })
        res.end('<!doctype html><a href="/metrics">m</a>')
        return
      }
      if (req.url === '/api/auth/status') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Frame-Options': 'DENY'
        })
        res.end(JSON.stringify({ auth_required: false, authenticated: true }))
        return
      }
      if (req.url === '/api/config' && req.method === 'POST') {
        seenPostOrigin = String(req.headers.origin || '')
        seenPostHost = String(req.headers.host || '')
        seenXfh = String(req.headers['x-forwarded-host'] || '')
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Frame-Options': 'DENY'
        })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = (upstream.address() as AddressInfo).port
    process.env.PPGW_TESSERA_WEB_TARGET = `http://127.0.0.1:${upstreamPort}`

    try {
      await startWebServer({
        port: 0,
        host: '127.0.0.1',
        invokeIpc: async () => undefined
      })
      const webPort = getActiveWebServerPort()
      const tok = encodeURIComponent(KIOSK_INTERNAL_TOKEN)

      // Unauthenticated request to /tessera/ must be blocked with 401
      const unauthRes = await fetch(`http://127.0.0.1:${webPort}/tessera/`)
      expect(unauthRes.status).toBe(401)

      // /tessera?kioskToken=... swaps token into session cookie and redirects to /tessera/
      const entryRes = await fetch(`http://127.0.0.1:${webPort}/tessera?kioskToken=${tok}`, {
        redirect: 'manual'
      })
      expect(entryRes.status).toBe(302)
      expect(entryRes.headers.get('location')).toBe('/tessera/')
      const setCookie = entryRes.headers.get('set-cookie') || ''
      const cookiePair = setCookie.split(';')[0]
      expect(cookiePair).toContain('=')

      // Authenticated GET /tessera/ strips X-Frame-Options and rewrites /metrics href
      const htmlRes = await fetch(`http://127.0.0.1:${webPort}/tessera/`, {
        headers: { Cookie: cookiePair }
      })
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers.get('x-frame-options')).toBeNull()
      expect(await htmlRes.text()).toContain('href="metrics"')

      // Health endpoint works
      const healthRes = await fetch(`http://127.0.0.1:${webPort}/api/tessera/health`, {
        headers: { Cookie: cookiePair }
      })
      expect(healthRes.status).toBe(200)
      expect(await healthRes.json()).toMatchObject({ ok: true })

      // Authenticated POST /tessera/api/config rewrites Origin to match upstream Host
      const postRes = await fetch(`http://127.0.0.1:${webPort}/tessera/api/config`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          Origin: `http://127.0.0.1:${webPort}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ test: true })
      })
      expect(postRes.status).toBe(200)
      expect(seenPostHost).toBe(`127.0.0.1:${upstreamPort}`)
      expect(seenPostOrigin).toBe(`http://127.0.0.1:${upstreamPort}`)
      expect(seenXfh).toBe(`127.0.0.1:${webPort}`)
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })
})
