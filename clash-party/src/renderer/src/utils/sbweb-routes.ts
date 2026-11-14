export type SbWebSection = 'netrec' | 'probe' | 'tunnel'

export const SBWEB_SECTION_HASH: Record<SbWebSection, string> = {
  netrec: '#/traffic',
  probe: '#/rules',
  tunnel: '#/cloudflared'
}

export function buildSbWebUrl(baseUrl: string, section: SbWebSection): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return `${normalizedBase}${SBWEB_SECTION_HASH[section]}`
}
