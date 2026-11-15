import http from 'http'
import type { AddressInfo } from 'net'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveSbWebEntryRedirect, rewriteSbWebPath } from './sbWebProxy'
import {
  getActiveWebServerPort,
  KIOSK_INTERNAL_TOKEN,
  startWebServer,
  stopWebServer
} from './index'

describe('sbWebProxy routing & reverse proxy integration', () => {
  const prevTarget = process.env.PPGW_SBWEB_TARGET

  afterEach(async () => {
    await stopWebServer()
    if (prevTarget === undefined) {
      delete process.env.PPGW_SBWEB_TARGET
    } else {
      process.env.PPGW_SBWEB_TARGET = prevTarget
    }
  })

  it('resolves bare /sb-web entry redirects to /ui/ while preserving query strings and subpaths', () => {
    expect(resolveSbWebEntryRedirect('/sb-web')).toBe('/ui/')
    expect(resolveSbWebEntryRedirect('/sb-web/')).toBe('/ui/')
    expect(resolveSbWebEntryRedirect('/sb-web?kioskToken=abc')).toBe('/ui/?kioskToken=abc')
    expect(resolveSbWebEntryRedirect('/sb-web/?kioskToken=abc')).toBe('/ui/?kioskToken=abc')
    expect(resolveSbWebEntryRedirect('/sb-web/sniffbox/info')).toBeNull()
    expect(resolveSbWebEntryRedirect('/ui/')).toBeNull()

    expect(rewriteSbWebPath('/sb-web/sniffbox/info')).toEqual({
      targetPath: '/sniffbox/info',
      strippedPrefix: true
    })
    expect(rewriteSbWebPath('/ui/')).toEqual({
      targetPath: '/ui/',
      strippedPrefix: false
    })
  })

  it('redirects GET /sb-web to /ui/ and proxies /ui/ and /sniffbox/* to sb-web upstream', async () => {
    const seenPaths: string[] = []
    const upstream = http.createServer((req, res) => {
      seenPaths.push(req.url || '')
      if (req.url?.startsWith('/ui/')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><title>Sniffbox UI</title>')
        return
      }
      if (req.url?.startsWith('/sniffbox/info')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ mode: 'mihomo' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = (upstream.address() as AddressInfo).port
    process.env.PPGW_SBWEB_TARGET = `http://127.0.0.1:${upstreamPort}`

    try {
      await startWebServer({
        port: 0,
        host: '127.0.0.1',
        invokeIpc: async () => undefined
      })

      const webPort = getActiveWebServerPort()
      const tok = encodeURIComponent(KIOSK_INTERNAL_TOKEN)

      const redirRes = await fetch(`http://127.0.0.1:${webPort}/sb-web?kioskToken=${tok}`, {
        redirect: 'manual'
      })
      expect(redirRes.status).toBe(302)
      expect(redirRes.headers.get('location')).toBe(`/ui/?kioskToken=${tok}`)

      const uiRes = await fetch(`http://127.0.0.1:${webPort}/ui/?kioskToken=${tok}`)
      expect(uiRes.status).toBe(200)
      expect(await uiRes.text()).toContain('Sniffbox UI')

      const apiRes = await fetch(
        `http://127.0.0.1:${webPort}/sb-web/sniffbox/info?kioskToken=${tok}`
      )
      expect(apiRes.status).toBe(200)
      expect(await apiRes.json()).toEqual({ mode: 'mihomo' })
      expect(seenPaths.some((p) => p.startsWith('/sniffbox/info'))).toBe(true)
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })
})
