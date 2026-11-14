import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  getActiveWebServerPort,
  KIOSK_INTERNAL_TOKEN,
  ptyClose,
  ptyStart,
  ptyWrite,
  setElectronPtyEventSink,
  startWebServer,
  stopWebServer
} from './index'

describe('ptyServer & /ws/pty integration', () => {
  afterEach(async () => {
    setElectronPtyEventSink(null)
    await stopWebServer()
  })

  it('spawns IPC PTY session safely even when HOME is invalid and executes commands', async () => {
    const prevHome = process.env.HOME
    process.env.HOME = '/nonexistent-ppgw-home-dir'

    const chunks: string[] = []
    setElectronPtyEventSink((channel, payload) => {
      const msg = payload as { sessionId?: string; data?: string }
      if (channel === 'ptyOutput' && msg?.sessionId === 'test-ipc-pty' && msg.data) {
        chunks.push(msg.data)
      }
    })

    try {
      const started = await ptyStart('test-ipc-pty')
      expect(started.ok).toBe(true)

      await ptyWrite('test-ipc-pty', 'echo PPGW_IPC_PTY_READY\n')

      const deadline = Date.now() + 5000
      while (Date.now() < deadline && !chunks.join('').includes('PPGW_IPC_PTY_READY')) {
        await new Promise((r) => setTimeout(r, 50))
      }

      expect(chunks.join('')).toContain('PPGW_IPC_PTY_READY')
    } finally {
      await ptyClose('test-ipc-pty')
      if (prevHome === undefined) {
        delete process.env.HOME
      } else {
        process.env.HOME = prevHome
      }
    }
  })

  it('accepts /ws/pty WebSocket upgrade and streams interactive shell output', async () => {
    await startWebServer({
      port: 0,
      host: '127.0.0.1',
      invokeIpc: async () => undefined
    })

    const port = getActiveWebServerPort()
    expect(port).toBeGreaterThan(0)

    const received: string[] = []
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/pty?kioskToken=${encodeURIComponent(KIOSK_INTERNAL_TOKEN)}`
    )

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket connect timeout')), 5000)
      ws.once('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; data?: string }
        if (msg.type === 'output' && typeof msg.data === 'string') {
          received.push(msg.data)
        }
      } catch {
        // ignore
      }
    })

    ws.send(JSON.stringify({ type: 'input', data: 'echo PPGW_WS_PTY_OK\n' }))

    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !received.join('').includes('PPGW_WS_PTY_OK')) {
      await new Promise((r) => setTimeout(r, 50))
    }

    ws.close()
    expect(received.join('')).toContain('PPGW_WS_PTY_OK')
  })
})

