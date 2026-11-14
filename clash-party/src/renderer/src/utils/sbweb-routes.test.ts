import { describe, expect, it } from 'vitest'
import { buildSbWebUrl, SBWEB_SECTION_HASH } from './sbweb-routes'

describe('sbweb hash route mapping', () => {
  it('uses leading-slash hash routes expected by SvelteKit', () => {
    expect(SBWEB_SECTION_HASH.netrec).toBe('#/traffic')
    expect(SBWEB_SECTION_HASH.probe).toBe('#/rules')
    expect(SBWEB_SECTION_HASH.tunnel).toBe('#/cloudflared')
    for (const hash of Object.values(SBWEB_SECTION_HASH)) {
      expect(hash.startsWith('#/')).toBe(true)
    }
  })

  it('builds valid sb-web URLs with and without trailing slash', () => {
    expect(buildSbWebUrl('/ui/', 'netrec')).toBe('/ui/#/traffic')
    expect(buildSbWebUrl('/ui/', 'probe')).toBe('/ui/#/rules')
    expect(buildSbWebUrl('/ui/', 'tunnel')).toBe('/ui/#/cloudflared')
    expect(buildSbWebUrl('http://127.0.0.1:17880/ui', 'tunnel')).toBe(
      'http://127.0.0.1:17880/ui/#/cloudflared'
    )
  })
})
