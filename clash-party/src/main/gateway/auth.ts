import crypto from 'crypto'
import type { IGatewayConfig, IWebAuthStatus } from '../../shared/gateway'
import { agentApplyGatewayConfig, agentGetGatewayConfig } from './agentClient'

export const SESSION_COOKIE_NAME = 'ppgw_session'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

const activeSessions = new Map<string, number>()

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex')
  const derived = crypto.scryptSync(password, salt, 32).toString('hex')
  return `scrypt$${salt}$${derived}`
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt$')) return false
  const parts = storedHash.split('$')
  if (parts.length !== 3) return false
  const [, salt, expectedHex] = parts
  try {
    const actual = crypto.scryptSync(password, salt, 32)
    const expected = Buffer.from(expectedHex, 'hex')
    if (actual.length !== expected.length) return false
    return crypto.timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

export function isPasswordInitialized(cfg: IGatewayConfig): boolean {
  return Boolean(cfg.clash_web_password_hash && cfg.clash_web_password_hash.trim().length > 0)
}

export function isWebAuthDisabled(): boolean {
  const raw = (process.env.PPGW_DISABLE_AUTH || '').trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

export function getDefaultWebPort(): number {
  const fallbackPort = process.env.PPGW_DOCKER === '1' ? 8080 : 80
  const raw = Number(process.env.PPGW_WEB_PORT || fallbackPort)
  return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : fallbackPort
}

export async function ensureInitialWebPasswordFromEnv(): Promise<void> {
  const envPwd = (process.env.PPGW_WEB_PASSWORD || '').trim()
  if (!envPwd) return
  if (envPwd.length < 4) {
    process.stderr.write(
      '[ppgw-auth] PPGW_WEB_PASSWORD ignored because it must be at least 4 characters\n'
    )
    return
  }
  const cfg = await agentGetGatewayConfig()
  if (!isPasswordInitialized(cfg)) {
    cfg.clash_web_password_hash = hashPassword(envPwd)
    await agentApplyGatewayConfig(cfg)
  }
}

export function createSession(): string {
  pruneExpiredSessions()
  const token = crypto.randomBytes(32).toString('hex')
  activeSessions.set(token, Date.now() + SESSION_TTL_MS)
  return token
}

export function revokeSession(token: string | undefined): void {
  if (token) activeSessions.delete(token)
}

export function clearAllSessions(): void {
  activeSessions.clear()
}

export function isValidSession(token: string | undefined): boolean {
  if (!token) return false
  const exp = activeSessions.get(token)
  if (!exp) return false
  if (Date.now() > exp) {
    activeSessions.delete(token)
    return false
  }
  activeSessions.set(token, Date.now() + SESSION_TTL_MS)
  return true
}

function pruneExpiredSessions(): void {
  const now = Date.now()
  for (const [k, exp] of activeSessions.entries()) {
    if (now > exp) activeSessions.delete(k)
  }
}

export function parseSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k === SESSION_COOKIE_NAME && v) {
      return decodeURIComponent(v)
    }
  }
  return undefined
}

export function buildSessionSetCookie(token: string, maxAgeSecs = 7 * 24 * 3600): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSecs}`
}

export function normalizeClientIp(rawIp: string | undefined): string {
  if (!rawIp) return '127.0.0.1'
  const trimmed = rawIp.trim()
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7)
  }
  return trimmed
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.trim().split('.')
  if (parts.length !== 4) return null
  let acc = 0
  for (const p of parts) {
    const n = Number(p)
    if (!Number.isInteger(n) || n < 0 || n > 255 || p === '') return null
    acc = ((acc << 8) | n) >>> 0
  }
  return acc
}

function ipv4MatchesCidr(ipUint: number, entry: string): boolean {
  const trimmed = entry.trim()
  if (!trimmed) return false
  if (!trimmed.includes('/')) {
    const target = ipv4ToUint32(trimmed)
    return target !== null && target === ipUint
  }
  const [netStr, prefixStr] = trimmed.split('/')
  const net = ipv4ToUint32(netStr)
  const prefix = Number(prefixStr)
  if (net === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
  if (prefix === 0) return true
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  return (ipUint & mask) === (net & mask)
}

export function isIpAllowedByAdminCidr(rawIp: string | undefined, adminCidr: string): boolean {
  const ip = normalizeClientIp(rawIp)
  if (ip === '127.0.0.1' || ip === '::1') return true
  const trimmedAcl = (adminCidr || '').trim()
  if (!trimmedAcl) return true
  const ipUint = ipv4ToUint32(ip)
  if (ipUint === null) {
    // Non-loopback IPv6 when IPv4 admin_cidr ACL is set: deny unless explicitly loopback
    return false
  }
  const entries = trimmedAcl
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (entries.length === 0) return true
  return entries.some((entry) => ipv4MatchesCidr(ipUint, entry))
}

export async function getWebAuthStatus(
  cookieHeader?: string,
  rawClientIp?: string
): Promise<IWebAuthStatus> {
  const cfg = await agentGetGatewayConfig()
  const dockerMode = process.env.PPGW_DOCKER === '1'
  const authDisabled = isWebAuthDisabled()
  const webPort = getDefaultWebPort()
  if (authDisabled) {
    return {
      initialized: true,
      authenticated: true,
      adminCidr: cfg.admin_cidr || '',
      clientIp: normalizeClientIp(rawClientIp),
      dockerMode,
      authDisabled: true,
      webPort
    }
  }
  const initialized = isPasswordInitialized(cfg)
  const token = parseSessionCookie(cookieHeader)
  return {
    initialized,
    authenticated: initialized && isValidSession(token),
    adminCidr: cfg.admin_cidr || '',
    clientIp: normalizeClientIp(rawClientIp),
    dockerMode,
    authDisabled: false,
    webPort
  }
}

export async function updateWebPassword(
  currentPassword: string,
  newPassword: string,
  bypassCurrentCheck = false
): Promise<void> {
  if (!newPassword || newPassword.length < 4) {
    throw new Error('Password must be at least 4 characters')
  }
  const cfg = await agentGetGatewayConfig()
  if (!bypassCurrentCheck && isPasswordInitialized(cfg)) {
    if (!verifyPassword(currentPassword, cfg.clash_web_password_hash)) {
      throw new Error('Current password is incorrect')
    }
  }
  cfg.clash_web_password_hash = hashPassword(newPassword)
  await agentApplyGatewayConfig(cfg)
  clearAllSessions()
}
