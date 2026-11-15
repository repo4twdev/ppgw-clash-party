import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { describe, expect, it } from 'vitest'
import {
  buildSbWebIframeSrc,
  getSbWebBaseUrl,
  SBWEB_SECTION_HASH,
  type SbWebSection
} from './sbweb'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webrootUiDir = path.resolve(__dirname, '../../../../../sniffbox/webroot/ui')

describe('sbweb URL builder & Sniffbox SvelteKit route alignment', () => {
  it('builds leading-slash hash routes for both Browser and Electron Kiosk modes', () => {
    const browserBase = getSbWebBaseUrl(true)
    const kioskBase = getSbWebBaseUrl(false)

    expect(browserBase).toBe('/ui/')
    expect(kioskBase).toBe('http://127.0.0.1:17880/ui/')

    expect(buildSbWebIframeSrc(browserBase, 'netrec')).toBe('/ui/#/traffic')
    expect(buildSbWebIframeSrc(browserBase, 'probe')).toBe('/ui/#/rules')
    expect(buildSbWebIframeSrc(browserBase, 'tunnel')).toBe('/ui/#/cloudflared')

    expect(buildSbWebIframeSrc(kioskBase, 'netrec')).toBe('http://127.0.0.1:17880/ui/#/traffic')
    expect(buildSbWebIframeSrc('/ui', 'netrec')).toBe('/ui/#/traffic')
  })

  it('matches actual SvelteKit hash-router dictionary keys and mihomo mode gate in sniffbox webroot', () => {
    const indexHtml = fs.readFileSync(path.join(webrootUiDir, 'index.html'), 'utf8')
    const bundleMatch = indexHtml.match(/import\("\/ui\/(bundle\.[^"]+\.js)"\)/)
    expect(bundleMatch).not.toBeNull()

    const bundleName = bundleMatch ? bundleMatch[1] : ''
    const bundlePath = path.join(webrootUiDir, bundleName)
    expect(fs.existsSync(bundlePath)).toBe(true)

    const bundleCode = fs.readFileSync(bundlePath, 'utf8')
    const dictMatch = bundleCode.match(/dictionary:(\{[^}]+\})/)
    expect(dictMatch).not.toBeNull()

    const dictRaw = dictMatch ? dictMatch[1] : '{}'
    const routeKeys = Array.from(dictRaw.matchAll(/"([^"]+)":\[/g), (m) => m[1])
    expect(routeKeys).toEqual(expect.arrayContaining(['/', '/traffic', '/rules', '/cloudflared']))

    const sections: SbWebSection[] = ['netrec', 'probe', 'tunnel']
    for (const sec of sections) {
      const hash = SBWEB_SECTION_HASH[sec]
      expect(hash.startsWith('#/')).toBe(true)
      const svelteRoute = hash.slice(1)
      expect(routeKeys).toContain(svelteRoute)
    }

    expect(bundleCode).toContain('/^(yaml|suburl|mihomo)$/')
  })
})
