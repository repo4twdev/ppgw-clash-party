import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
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

  it('delegates nft list queries in Web PTY to sb-agent /v1/nftables when /usr/sbin/nft lacks permissions', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ppgw-pty-nft-'))
    const sockPath = path.join(tmpDir, 'agent.sock')
    const shimDir = path.join(tmpDir, 'shim-bin')
    const fakeNftPath = path.join(tmpDir, 'fake-nft')

    writeFileSync(
      fakeNftPath,
      '#!/bin/sh\necho "netlink: Error: cache initialization failed: Operation not permitted (you must be root)" >&2\nexit 1\n',
      { mode: 0o755 }
    )
    chmodSync(fakeNftPath, 0o755)

    let receivedNftArgs: string[] = []
    const agentSrv = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/nftables') {
        const bodyChunks: Buffer[] = []
        req.on('data', (c: Buffer) => bodyChunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(bodyChunks).toString('utf-8')) as {
            args?: string[]
          }
          receivedNftArgs = parsed.args || []
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              exit_code: 0,
              stdout: 'table ip ppgw {\n  chain prerouting {\n    meta skgid 7890 return\n  }\n}\n',
              stderr: ''
            })
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => agentSrv.listen(sockPath, resolve))

    const prevSock = process.env.PPGW_AGENT_SOCK
    const prevShim = process.env.PPGW_PTY_SHIM_DIR
    const prevRealNft = process.env.PPGW_REAL_NFT_BIN
    const prevDocker = process.env.PPGW_DOCKER
    process.env.PPGW_AGENT_SOCK = sockPath
    process.env.PPGW_PTY_SHIM_DIR = shimDir
    process.env.PPGW_REAL_NFT_BIN = fakeNftPath
    delete process.env.PPGW_DOCKER

    const chunks: string[] = []
    setElectronPtyEventSink((channel, payload) => {
      const msg = payload as { sessionId?: string; data?: string }
      if (channel === 'ptyOutput' && msg?.sessionId === 'test-nft-pty' && msg.data) {
        chunks.push(msg.data)
      }
    })

    try {
      await ptyStart('test-nft-pty')
      await ptyWrite('test-nft-pty', 'nft list table ip ppgw; echo NFT_EXIT_$?\n')

      const deadline = Date.now() + 5000
      while (Date.now() < deadline && !chunks.join('').includes('NFT_EXIT_0')) {
        await new Promise((r) => setTimeout(r, 50))
      }

      const fullOutput = chunks.join('')
      expect(receivedNftArgs).toEqual(['list', 'table', 'ip', 'ppgw'])
      expect(fullOutput).toContain('meta skgid 7890 return')
      expect(fullOutput).toContain('NFT_EXIT_0')
      expect(fullOutput).not.toContain('Operation not permitted')
    } finally {
      await ptyClose('test-nft-pty')
      await new Promise<void>((resolve) => agentSrv.close(() => resolve()))
      if (prevSock === undefined) delete process.env.PPGW_AGENT_SOCK
      else process.env.PPGW_AGENT_SOCK = prevSock
      if (prevShim === undefined) delete process.env.PPGW_PTY_SHIM_DIR
      else process.env.PPGW_PTY_SHIM_DIR = prevShim
      if (prevRealNft === undefined) delete process.env.PPGW_REAL_NFT_BIN
      else process.env.PPGW_REAL_NFT_BIN = prevRealNft
      if (prevDocker === undefined) delete process.env.PPGW_DOCKER
      else process.env.PPGW_DOCKER = prevDocker
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
