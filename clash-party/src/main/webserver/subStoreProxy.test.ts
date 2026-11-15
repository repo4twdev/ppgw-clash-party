import fs from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import express, { type NextFunction, type Request, type Response } from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSubStoreAdminApiMiddleware,
  createSubStoreFrontendMiddleware,
  createSubStorePublicLanMiddleware,
  createSubStoreRootAssetFallbackMiddleware,
  invalidateSubStoreAclCache,
  isConstantTimeTokenMatch,
  rewriteSubStoreCssAsset,
  rewriteSubStoreIndexHtml,
  rewriteSubStoreJsAsset
} from './subStoreProxy'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const realFrontendDir = path.resolve(__dirname, '../../../extra/files/sub-store-frontend')

describe('subStoreProxy security, ACL, and SPA rewriting', () => {
  afterEach(() => {
    invalidateSubStoreAclCache()
  })

  it('compares tokens in constant time and rejects empty or mismatched tokens', () => {
    const token = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6'
    expect(isConstantTimeTokenMatch(token, token)).toBe(true)
    expect(isConstantTimeTokenMatch(token, `${token}0`)).toBe(false)
    expect(isConstantTimeTokenMatch('wrong', token)).toBe(false)
    expect(isConstantTimeTokenMatch('', token)).toBe(false)
    expect(isConstantTimeTokenMatch(token, '')).toBe(false)
  })

  it('rewrites Sub-Store frontend index.html and Vite JS chunks for /sub-store-frontend/ subpath', () => {
    const rawHtml = fs.existsSync(path.join(realFrontendDir, 'index.html'))
      ? fs.readFileSync(path.join(realFrontendDir, 'index.html'), 'utf8')
      : '<!doctype html><html><head><script type="module" crossorigin src="/index.js"></script><link rel="stylesheet" href="/css/index-abc.css"><script id="vite-plugin-pwa:register-sw" src="/registerSW.js"></script></head><body></body></html>'

    const rewrittenHtml = rewriteSubStoreIndexHtml(rawHtml, '/sub-store-frontend')
    expect(rewrittenHtml).toContain('<base href="/sub-store-frontend/" />')
    expect(rewrittenHtml).not.toContain('/registerSW.js')
    expect(rewrittenHtml).toContain('src="/sub-store-frontend/index.js"')
    expect(rewrittenHtml).toContain('localStorage.getItem("locale")')
    expect(rewrittenHtml).toContain('localStorage.setItem("locale","zh")')
    const doubleRewrittenHtml = rewriteSubStoreIndexHtml(rewrittenHtml, '/sub-store-frontend')
    expect(doubleRewrittenHtml.match(/id="substore-default-locale"/g)).toHaveLength(1)

    const sampleJs =
      'const u=function(e){return"/"+e},img="/images/icon.png",loc=Sa(localStorage.getItem("locale")||navigator.language);if("/subs"!==window.location.pathname)return;const share=new URL(window.location.origin);'
    const rewrittenJs = rewriteSubStoreJsAsset(sampleJs, '/sub-store-frontend')
    expect(rewrittenJs).toContain('return"/sub-store-frontend/"+e')
    expect(rewrittenJs).toContain('"/sub-store-frontend/images/icon.png"')
    expect(rewrittenJs).toContain('"/sub-store-frontend/subs"!==window.location.pathname')
    expect(rewrittenJs).toContain('new URL(window.location.origin+"/sub-store-frontend/")')
    expect(rewrittenJs).toContain('localStorage.getItem("locale")||"zh"')
    expect(rewrittenJs).not.toContain('navigator.language')

    const sampleCss =
      "@font-face{src:url(/fonts/3x_static_iconfont.woff2),url('/fonts/roboto-light.woff2'),url(data:font/woff2;base64,AAA),url(//example.com/a.woff2)}"
    const rewrittenCss = rewriteSubStoreCssAsset(sampleCss, '/sub-store-frontend')
    expect(rewrittenCss).toContain('url(/sub-store-frontend/fonts/3x_static_iconfont.woff2)')
    expect(rewrittenCss).toContain("url('/sub-store-frontend/fonts/roboto-light.woff2')")
    expect(rewrittenCss).toContain('url(data:font/woff2;base64,AAA)')
    expect(rewrittenCss).toContain('url(//example.com/a.woff2)')
  })

  it('enforces subStoreAllowLan + token + proxy_cidr on public LAN subscription routes while protecting admin APIs', async () => {
    const validToken = '0123456789abcdef0123456789abcdef0123456789abcdef'
    const adminSecret = 'kiosk-admin-secret'
    const seenUpstream: Array<{ method: string; url: string }> = []

    let allowLan = true
    const proxyCidr = '10.10.10.0/24'
    let forcedClientIp = '10.10.10.88'

    const mockSubStore = http.createServer((req, res) => {
      seenUpstream.push({ method: req.method || 'GET', url: req.url || '' })
      if (req.headers.origin) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        res.end('CORS origin not allowed')
        return
      }
      if (req.url === `/${validToken}/download/AirportA?target=ClashMeta`) {
        res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' })
        res.end('proxies:\n  - { name: HK-01, type: ss, server: 1.2.3.4, port: 8388, cipher: aes-128-gcm, password: pass }\n')
        return
      }
      if (req.url === `/${validToken}/api/file/MyClashFile` && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' })
        res.end('# exported file\n')
        return
      }
      if (req.url === `/${validToken}/api/subs` && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'success', data: [{ name: 'AirportA' }] }))
        return
      }
      if (req.url === `/${validToken}/api/settings` && req.method === 'PATCH') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'success' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => mockSubStore.listen(0, '127.0.0.1', resolve))
    const backendPort = (mockSubStore.address() as AddressInfo).port

    const deps = {
      getConfig: async () => ({
        useSubStore: true,
        useCustomSubStore: false,
        subStoreAllowLan: allowLan,
        subStoreToken: validToken
      }),
      getGatewayConfig: async () => ({
        proxy_cidr: proxyCidr
      }),
      getBackendPort: async () => backendPort,
      getFrontendDir: () => realFrontendDir
    }

    const app = express()
    // Simulate client IP for ACL verification
    app.use((req: Request, _res: Response, next: NextFunction) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        configurable: true,
        get: () => forcedClientIp
      })
      next()
    })

    app.use(createSubStorePublicLanMiddleware(deps))

    const requireAdminAuth = (req: Request, res: Response, next: NextFunction): void => {
      if (req.headers['x-test-admin'] !== adminSecret) {
        res.status(401).json({ ok: false, error: 'Authentication required' })
        return
      }
      next()
    }

    app.use('/sub-store-frontend', requireAdminAuth, createSubStoreFrontendMiddleware(deps))
    app.use('/sub-store-api', requireAdminAuth, createSubStoreAdminApiMiddleware(deps))

    const gatewayServer = http.createServer(app)
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', resolve))
    const gatewayPort = (gatewayServer.address() as AddressInfo).port
    const base = `http://127.0.0.1:${gatewayPort}`

    try {
      // 1. Allowed LAN client can fetch /download/* without admin cookie
      const lanOk = await fetch(
        `${base}/sub-store-api/${validToken}/download/AirportA?target=ClashMeta`
      )
      expect(lanOk.status).toBe(200)
      expect(await lanOk.text()).toContain('HK-01')

      // 2. Allowed LAN client can GET /api/file/:name, but PATCH /api/file/:name is blocked without admin auth
      const fileGet = await fetch(`${base}/sub-store-api/${validToken}/api/file/MyClashFile`)
      expect(fileGet.status).toBe(200)

      const filePatch = await fetch(`${base}/sub-store-api/${validToken}/api/file/MyClashFile`, {
        method: 'PATCH',
        body: '{}'
      })
      expect(filePatch.status).toBe(401)

      // 3. Wrong token on /download/* is rejected with 403
      const badTok = await fetch(
        `${base}/sub-store-api/deadbeef/download/AirportA?target=ClashMeta`
      )
      expect(badTok.status).toBe(403)

      // 4. Management API /api/subs is NEVER exposed publicly even with valid subStoreToken
      const unauthAdminApi = await fetch(`${base}/sub-store-api/${validToken}/api/subs`)
      expect(unauthAdminApi.status).toBe(401)

      const authedAdminApi = await fetch(`${base}/sub-store-api/${validToken}/api/subs`, {
        headers: { 'x-test-admin': adminSecret }
      })
      expect(authedAdminApi.status).toBe(200)
      expect(await authedAdminApi.json()).toEqual({
        status: 'success',
        data: [{ name: 'AirportA' }]
      })

      const patchSettingsRes = await fetch(`${base}/sub-store-api/${validToken}/api/settings`, {
        method: 'PATCH',
        headers: {
          'x-test-admin': adminSecret,
          Origin: 'http://192.168.1.100',
          'Content-Type': 'application/json'
        },
        body: '{"appearanceSetting":{"isSimpleMode":false}}'
      })
      expect(patchSettingsRes.status).toBe(200)
      expect(await patchSettingsRes.json()).toEqual({ status: 'success' })

      // 5. Client outside proxy_cidr is rejected on public LAN route
      forcedClientIp = '192.168.99.20'
      invalidateSubStoreAclCache()
      const outsideCidr = await fetch(
        `${base}/sub-store-api/${validToken}/download/AirportA?target=ClashMeta`
      )
      expect(outsideCidr.status).toBe(403)

      // 6. Disabling subStoreAllowLan requires admin authentication even inside proxy_cidr
      forcedClientIp = '10.10.10.88'
      allowLan = false
      invalidateSubStoreAclCache()
      const lanDisabled = await fetch(
        `${base}/sub-store-api/${validToken}/download/AirportA?target=ClashMeta`
      )
      expect(lanDisabled.status).toBe(401)

      // 7. Authenticated frontend SPA serves rewritten HTML and 404s missing .js assets
      if (fs.existsSync(path.join(realFrontendDir, 'index.html'))) {
        const spaRes = await fetch(`${base}/sub-store-frontend/`, {
          headers: { 'x-test-admin': adminSecret }
        })
        expect(spaRes.status).toBe(200)
        expect(await spaRes.text()).toContain('<base href="/sub-store-frontend/" />')

        const missingJs = await fetch(`${base}/sub-store-frontend/nonexistent-chunk.js`, {
          headers: { 'x-test-admin': adminSecret }
        })
        expect(missingJs.status).toBe(404)
      }
    } finally {
      await new Promise<void>((resolve) => gatewayServer.close(() => resolve()))
      await new Promise<void>((resolve) => mockSubStore.close(() => resolve()))
    }
  })

  it('serves CSS, fonts, images, and SPA routes when frontendDir is inside a dot-prefixed directory (.config)', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'substore-dotdir-'))
    const dotFrontendDir = path.join(tmpBase, '.config', 'mihomo-party', 'substore', 'frontend')
    if (fs.existsSync(path.join(realFrontendDir, 'index.html'))) {
      fs.cpSync(realFrontendDir, dotFrontendDir, { recursive: true })
    } else {
      fs.mkdirSync(path.join(dotFrontendDir, 'css'), { recursive: true })
      fs.mkdirSync(path.join(dotFrontendDir, 'fonts'), { recursive: true })
      fs.mkdirSync(path.join(dotFrontendDir, 'images'), { recursive: true })
      fs.writeFileSync(
        path.join(dotFrontendDir, 'index.html'),
        '<!doctype html><html><head><script type="module" src="/index.js"></script></head><body><div id="app"></div></body></html>'
      )
      fs.writeFileSync(
        path.join(dotFrontendDir, 'index.js'),
        'const u=function(e){return"/"+e};'
      )
      fs.writeFileSync(
        path.join(dotFrontendDir, 'css', 'nutui.css'),
        `.nut-button{color:#fff}/*${'x'.repeat(1100)}*/`
      )
      fs.writeFileSync(
        path.join(dotFrontendDir, 'css', 'main.css'),
        '@font-face{src:url(/fonts/3x_static_iconfont.woff2)}'
      )
      fs.writeFileSync(
        path.join(dotFrontendDir, 'fonts', '3x_static_iconfont.woff2'),
        Buffer.alloc(1200, 0x41)
      )
      fs.writeFileSync(path.join(dotFrontendDir, 'images', 'clashmeta_color.png'), Buffer.from([137, 80, 78, 71]))
      fs.writeFileSync(path.join(dotFrontendDir, 'images', 'clash.png'), Buffer.from([137, 80, 78, 71]))
      fs.writeFileSync(path.join(dotFrontendDir, 'manifests.json'), '{"name":"Sub-Store"}')
    }

    const app = express()
    app.use('/sub-store-frontend', createSubStoreFrontendMiddleware({ getFrontendDir: () => dotFrontendDir }))
    app.use(createSubStoreRootAssetFallbackMiddleware({ getFrontendDir: () => dotFrontendDir }))

    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const base = `http://127.0.0.1:${port}`

    try {
      const indexRes = await fetch(`${base}/sub-store-frontend/`)
      expect(indexRes.status).toBe(200)
      expect(indexRes.headers.get('content-type')).toContain('text/html')
      expect(await indexRes.text()).toContain('<base href="/sub-store-frontend/" />')

      const jsRes = await fetch(`${base}/sub-store-frontend/index.js`)
      expect(jsRes.status).toBe(200)
      expect(jsRes.headers.get('content-type')).toContain('javascript')
      expect(await jsRes.text()).toContain('return"/sub-store-frontend/"')

      const nutuiCssRes = await fetch(`${base}/sub-store-frontend/css/nutui.css`)
      expect(nutuiCssRes.status).toBe(200)
      expect(nutuiCssRes.headers.get('content-type')).toContain('text/css')
      expect((await nutuiCssRes.text()).length).toBeGreaterThan(1000)

      const mainCssRes = await fetch(`${base}/sub-store-frontend/css/main.css`)
      expect(mainCssRes.status).toBe(200)
      expect(mainCssRes.headers.get('content-type')).toContain('text/css')
      const mainCssBody = await mainCssRes.text()
      expect(mainCssBody).toContain('url(/sub-store-frontend/fonts/')
      expect(mainCssBody).not.toContain('url(/fonts/')

      const fontRes = await fetch(`${base}/sub-store-frontend/fonts/3x_static_iconfont.woff2`)
      expect(fontRes.status).toBe(200)
      expect((await fontRes.arrayBuffer()).byteLength).toBeGreaterThan(1000)

      const imgRes = await fetch(`${base}/sub-store-frontend/images/clashmeta_color.png`)
      expect(imgRes.status).toBe(200)
      expect(imgRes.headers.get('content-type')).toContain('image/png')

      const manifestRes = await fetch(`${base}/sub-store-frontend/manifests.json`)
      expect(manifestRes.status).toBe(200)
      expect(manifestRes.headers.get('content-type')).toContain('application/json')

      const spaRes = await fetch(
        `${base}/sub-store-frontend/subs?api=http%3A%2F%2F127.0.0.1%2Fsub-store-api%2Ftok`
      )
      expect(spaRes.status).toBe(200)
      expect(spaRes.headers.get('content-type')).toContain('text/html')
      expect(await spaRes.text()).toContain('<base href="/sub-store-frontend/" />')

      const rootImgRes = await fetch(`${base}/images/clash.png`, {
        headers: { Referer: 'http://127.0.0.1/sub-store-frontend/' }
      })
      expect(rootImgRes.status).toBe(200)
      expect(rootImgRes.headers.get('content-type')).toContain('image/png')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      fs.rmSync(tmpBase, { recursive: true, force: true })
    }
  })
})
