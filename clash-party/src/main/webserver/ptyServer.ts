import { spawn, type ChildProcess } from 'child_process'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'fs'
import os from 'os'
import path from 'path'
import type { WebSocket } from 'ws'
import { broadcastWebEvent } from './eventBus'

interface PtyClientMsg {
  type: 'input' | 'ping'
  data?: string
}

export interface PtySession {
  write: (data: string) => void
  close: () => void
}

const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

function resolveAccessibleCwd(): string {
  const candidates = [process.env.PPGW_DATA_DIR, process.env.HOME, '/var/lib/ppgw', '/tmp']
  for (const dir of candidates) {
    if (!dir) continue
    try {
      if (existsSync(dir)) {
        accessSync(dir, constants.R_OK | constants.X_OK)
        return dir
      }
    } catch {
      // try next candidate
    }
  }
  return '/tmp'
}

const NFT_HELPER_CJS = `'use strict'
const { spawnSync } = require('child_process')
const fs = require('fs')
const http = require('http')

const args = process.argv.slice(2)
const realNft = process.env.PPGW_REAL_NFT_BIN || '/usr/sbin/nft'
const sock = process.env.PPGW_AGENT_SOCK || '/run/ppgw-agent.sock'

let fallbackStderr = ''
let fallbackCode = 1

if (fs.existsSync(realNft)) {
  const res = spawnSync(realNft, args, { encoding: 'utf-8' })
  if (!res.error && res.status === 0) {
    if (res.stdout) process.stdout.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
    process.exit(0)
  }
  const errMsg = (res.stderr || '') + (res.error ? String(res.error.message || res.error) : '')
  if (!/Operation not permitted|Permission denied|you must be root|EACCES/i.test(errMsg)) {
    if (res.stdout) process.stdout.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
    process.exit(typeof res.status === 'number' ? res.status : 1)
  }
  fallbackStderr = res.stderr || errMsg + '\\n'
  fallbackCode = typeof res.status === 'number' ? res.status : 1
}

if (!fs.existsSync(sock)) {
  process.stderr.write(
    fallbackStderr || 'Error: nft permission denied and sb-agent socket (' + sock + ') is unavailable\\n'
  )
  process.exit(fallbackCode)
}

const payload = Buffer.from(JSON.stringify({ args }), 'utf-8')
const req = http.request(
  {
    socketPath: sock,
    path: '/v1/nftables',
    method: 'POST',
    headers: {
      Host: 'localhost',
      Connection: 'close',
      'Content-Type': 'application/json',
      'Content-Length': payload.length
    },
    timeout: 10000
  },
  (res) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf-8')
      try {
        const parsed = text ? JSON.parse(text) : {}
        if (typeof parsed.exit_code === 'number') {
          if (parsed.stdout) process.stdout.write(String(parsed.stdout))
          if (parsed.stderr) process.stderr.write(String(parsed.stderr))
          process.exit(parsed.exit_code)
        }
        if (parsed.error) {
          process.stderr.write('Error: ' + parsed.error + '\\n')
          process.exit(1)
        }
      } catch {
        // fall through
      }
      process.stderr.write(
        fallbackStderr || 'Error: invalid response from sb-agent (' + res.statusCode + ')\\n'
      )
      process.exit(fallbackCode)
    })
  }
)

req.on('timeout', () => {
  req.destroy(new Error('sb-agent /v1/nftables timed out'))
})
req.on('error', (err) => {
  process.stderr.write(
    fallbackStderr || 'Error: failed to query sb-agent nftables: ' + err.message + '\\n'
  )
  process.exit(fallbackCode)
})
req.write(payload)
req.end()
`

function shellSingleQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`
}

function writeExecutableIfChanged(targetPath: string, content: string, mode: number): void {
  try {
    if (existsSync(targetPath) && readFileSync(targetPath, 'utf-8') === content) {
      chmodSync(targetPath, mode)
      return
    }
  } catch {
    // rewrite via atomic rename below
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
  try {
    writeFileSync(tmpPath, content, { mode })
    chmodSync(tmpPath, mode)
    renameSync(tmpPath, targetPath)
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

export function ensurePtyShimDir(): string | null {
  if (process.platform !== 'linux' || process.env.PPGW_DOCKER === '1') {
    return null
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  if (uid === 0) {
    return null
  }
  try {
    const shimDir = process.env.PPGW_PTY_SHIM_DIR || path.join(os.tmpdir(), `ppgw-pty-bin-${uid}`)
    mkdirSync(shimDir, { recursive: true })
    const helperPath = path.join(shimDir, 'nft-helper.cjs')
    const wrapperPath = path.join(shimDir, 'nft')
    writeExecutableIfChanged(helperPath, NFT_HELPER_CJS, 0o644)
    const wrapperScript = [
      '#!/bin/sh',
      'if [ "$(id -u)" = "0" ]; then',
      '  exec "${PPGW_REAL_NFT_BIN:-/usr/sbin/nft}" "$@"',
      'fi',
      `ELECTRON_RUN_AS_NODE=1 exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(helperPath)} "$@"`,
      ''
    ].join('\n')
    writeExecutableIfChanged(wrapperPath, wrapperScript, 0o755)
    return shimDir
  } catch {
    return null
  }
}

export function buildPtyEnv(): NodeJS.ProcessEnv {
  const existingPath = process.env.PATH || ''
  const basePath = existingPath.includes('/usr/sbin')
    ? existingPath
    : existingPath
      ? `${DEFAULT_PATH}:${existingPath}`
      : DEFAULT_PATH
  const shimDir = ensurePtyShimDir()
  const mergedPath =
    shimDir && !basePath.split(':').includes(shimDir) ? `${shimDir}:${basePath}` : basePath
  return {
    ...process.env,
    PATH: mergedPath,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor'
  }
}

export function createPtySession(callbacks: {
  onOutput: (data: string) => void
  onExit: (code: number) => void
}): PtySession {
  const hasScript = existsSync('/usr/bin/script') || existsSync('/bin/script')
  const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
  const cwd = resolveAccessibleCwd()
  const env = buildPtyEnv()

  let proc: ChildProcess
  if (hasScript) {
    proc = spawn('script', ['-qfc', `${shell} -i`, '/dev/null'], { cwd, env })
  } else {
    proc = spawn(shell, ['-i'], { cwd, env })
  }

  let closed = false

  proc.stdout?.on('data', (chunk: Buffer) => {
    callbacks.onOutput(chunk.toString('utf-8'))
  })

  proc.stderr?.on('data', (chunk: Buffer) => {
    callbacks.onOutput(chunk.toString('utf-8'))
  })

  proc.on('exit', (code) => {
    if (closed) return
    closed = true
    callbacks.onExit(code ?? 0)
  })

  proc.on('error', (err) => {
    callbacks.onOutput(`\r\n[terminal error: ${err.message}]\r\n`)
    if (!closed) {
      closed = true
      callbacks.onExit(1)
    }
  })

  return {
    write: (data: string): void => {
      if (!closed && proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(data)
      }
    },
    close: (): void => {
      if (closed) return
      closed = true
      try {
        proc.kill('SIGHUP')
      } catch {
        // ignore
      }
    }
  }
}

export function handlePtyConnection(ws: WebSocket): void {
  const sendJson = (payload: unknown): void => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload))
    }
  }

  const session = createPtySession({
    onOutput: (data) => {
      sendJson({ type: 'output', data })
    },
    onExit: (code) => {
      sendJson({ type: 'exit', code })
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
  })

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as PtyClientMsg
      if (msg.type === 'input' && typeof msg.data === 'string') {
        session.write(msg.data)
      } else if (msg.type === 'ping') {
        sendJson({ type: 'pong' })
      }
    } catch {
      session.write(String(raw))
    }
  })

  ws.on('close', () => {
    session.close()
  })
}

const ipcPtySessions = new Map<string, PtySession>()

type PtyEventSink = (channel: 'ptyOutput' | 'ptyExit', payload: unknown) => void
let electronPtySink: PtyEventSink | null = null

export function setElectronPtyEventSink(sink: PtyEventSink | null): void {
  electronPtySink = sink
}

function emitPtyEvent(channel: 'ptyOutput' | 'ptyExit', payload: unknown): void {
  electronPtySink?.(channel, payload)
  broadcastWebEvent(channel, payload)
}

export async function ptyStart(sessionId: string): Promise<{ ok: boolean }> {
  const id = String(sessionId || 'default')
  const prev = ipcPtySessions.get(id)
  if (prev) {
    prev.close()
    ipcPtySessions.delete(id)
  }

  const session = createPtySession({
    onOutput: (data) => {
      emitPtyEvent('ptyOutput', { sessionId: id, data })
    },
    onExit: (code) => {
      ipcPtySessions.delete(id)
      emitPtyEvent('ptyExit', { sessionId: id, code })
    }
  })
  ipcPtySessions.set(id, session)
  return { ok: true }
}

export async function ptyWrite(sessionId: string, data: string): Promise<void> {
  const session = ipcPtySessions.get(String(sessionId || 'default'))
  if (session && typeof data === 'string') {
    session.write(data)
  }
}

export async function ptyClose(sessionId: string): Promise<void> {
  const id = String(sessionId || 'default')
  const session = ipcPtySessions.get(id)
  if (session) {
    ipcPtySessions.delete(id)
    session.close()
  }
}
