import { spawn, type ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import type { WebSocket } from 'ws'

interface PtyClientMsg {
  type: 'input' | 'ping'
  data?: string
}

export function handlePtyConnection(ws: WebSocket): void {
  const hasScript = existsSync('/usr/bin/script') || existsSync('/bin/script')
  const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'

  let proc: ChildProcess
  if (hasScript) {
    proc = spawn('script', ['-qfc', `${shell} -i`, '/dev/null'], {
      cwd: process.env.HOME || '/root',
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor'
      }
    })
  } else {
    proc = spawn(shell, ['-i'], {
      cwd: process.env.HOME || '/root',
      env: {
        ...process.env,
        TERM: 'xterm-256color'
      }
    })
  }

  const sendJson = (payload: unknown): void => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload))
    }
  }

  proc.stdout?.on('data', (chunk: Buffer) => {
    sendJson({ type: 'output', data: chunk.toString('utf-8') })
  })

  proc.stderr?.on('data', (chunk: Buffer) => {
    sendJson({ type: 'output', data: chunk.toString('utf-8') })
  })

  proc.on('exit', (code) => {
    sendJson({ type: 'exit', code: code ?? 0 })
    try {
      ws.close()
    } catch {
      // ignore
    }
  })

  proc.on('error', (err) => {
    sendJson({ type: 'output', data: `\r\n[terminal error: ${err.message}]\r\n` })
  })

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as PtyClientMsg
      if (msg.type === 'input' && typeof msg.data === 'string') {
        proc.stdin?.write(msg.data)
      } else if (msg.type === 'ping') {
        sendJson({ type: 'pong' })
      }
    } catch {
      // Fallback: treat raw string as input
      proc.stdin?.write(String(raw))
    }
  })

  ws.on('close', () => {
    try {
      proc.kill('SIGHUP')
    } catch {
      // ignore
    }
  })
}
