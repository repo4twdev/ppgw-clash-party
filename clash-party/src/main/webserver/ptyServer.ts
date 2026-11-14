import { spawn, type ChildProcess } from 'child_process'
import { accessSync, constants, existsSync } from 'fs'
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

function buildPtyEnv(): NodeJS.ProcessEnv {
  const existingPath = process.env.PATH || ''
  const mergedPath = existingPath.includes('/usr/sbin')
    ? existingPath
    : existingPath
      ? `${DEFAULT_PATH}:${existingPath}`
      : DEFAULT_PATH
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
