export type SbWebSection = 'netrec' | 'probe' | 'tunnel'

export const SBWEB_SECTION_HASH: Record<SbWebSection, `#/${string}`> = {
  netrec: '#/traffic',
  probe: '#/rules',
  tunnel: '#/cloudflared'
}

export function getSbWebBaseUrl(browserMode: boolean): string {
  return browserMode ? '/ui/' : 'http://127.0.0.1:17880/ui/'
}

export function buildSbWebIframeSrc(baseUrl: string, section: SbWebSection): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return `${normalizedBase}${SBWEB_SECTION_HASH[section]}`
}
