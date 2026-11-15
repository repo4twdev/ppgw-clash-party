import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import {
  clearCachedWebEvent,
  getCachedWebEvents,
  hasWebEventSubscribers,
  subscribeWebEvents
} from '../webserver/eventBus'
import { startWebServer, stopWebServer } from '../webserver'

const mocks = vi.hoisted(() => {
  class FakeSocket {
    static OPEN = 1
    static CONNECTING = 0
    static CLOSED = 3
    readyState = 1
    endpoint: string
    onmessage: ((event: { data: string }) => void) | null = null
    onclose: (() => void) | null = null
    onerror: ((err: unknown) => void) | null = null

    constructor(url: string) {
      this.endpoint = url.replace('ws://localhost', '')
      mocks.sockets.push(this)
    }

    removeAllListeners(): void {
      this.onmessage = null
      this.onclose = null
      this.onerror = null
    }
    close(): void {
      this.readyState = 3
    }
    terminate(): void {
      this.readyState = 3
    }
  }

  return {
    FakeSocket,
    sockets: [] as InstanceType<typeof FakeSocket>[],
    mainWindow: null as {
      isDestroyed: () => boolean
      isVisible: () => boolean
      webContents: { send: (channel: string, ...args: unknown[]) => void }
    } | null,
    hasCoreProcess: vi.fn(() => true),
    recordTrafficUsage: vi.fn(),
    getControledMihomoConfig: vi.fn(async () => ({ 'log-level': 'info' })),
    getAppConfig: vi.fn(async () => ({}))
  }
})

vi.mock('ws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ws')>()
  return {
    ...actual,
    default: Object.assign(
      function MockWebSocket(url: string, opts?: unknown) {
        // Real client WebSockets in /ws/ipc test pass no createConnection option
        if (!opts || typeof opts !== 'object' || !('createConnection' in opts)) {
          return new actual.default(url)
        }
        return new mocks.FakeSocket(url)
      },
      {
        OPEN: 1,
        CONNECTING: 0,
        CLOSED: 3,
        WebSocketServer: actual.WebSocketServer
      }
    ),
    WebSocketServer: actual.WebSocketServer
  }
})

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

vi.mock('electron', () => ({
  app: {
    isReady: () => true,
    isPackaged: false,
    getPath: () => '/tmp',
    getAppPath: () => '/tmp'
  },
  BrowserWindow: {
    getAllWindows: () => []
  }
}))

vi.mock('../window', () => ({
  get mainWindow() {
    return mocks.mainWindow
  }
}))

vi.mock('../resolve/tray', () => ({ tray: null }))
vi.mock('../resolve/floatingWindow', () => ({ floatingWindow: null }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  })
}))
vi.mock('../traffic/recorder', () => ({
  recordTrafficUsage: mocks.recordTrafficUsage
}))
vi.mock('../config', () => ({
  getAppConfig: mocks.getAppConfig,
  getControledMihomoConfig: mocks.getControledMihomoConfig,
  manageSmartOverride: vi.fn()
}))
vi.mock('./manager', () => ({
  getMihomoIpcPath: () => '/tmp/fake-mihomo.sock',
  hasCoreProcess: mocks.hasCoreProcess,
  restartCore: vi.fn()
}))

describe('Mihomo real-time streams and Web Console event delivery', () => {
  const prevDisableAuth = process.env.PPGW_DISABLE_AUTH

  beforeEach(() => {
    vi.stubGlobal('__LEGACY_BUILD__', false)
    mocks.sockets.length = 0
    mocks.mainWindow = null
    mocks.hasCoreProcess.mockReturnValue(true)
    mocks.recordTrafficUsage.mockClear()
    clearCachedWebEvent('mihomoTraffic')
    clearCachedWebEvent('mihomoMemory')
    clearCachedWebEvent('mihomoConnections')
    process.env.PPGW_DISABLE_AUTH = '1'
  })

  afterEach(async () => {
    const api = await import('./mihomoApi')
    api.stopMihomoTraffic()
    api.stopMihomoConnections()
    api.stopMihomoMemory()
    api.stopMihomoLogs()
    await stopWebServer()
    vi.useRealTimers()
    if (prevDisableAuth === undefined) {
      delete process.env.PPGW_DISABLE_AUTH
    } else {
      process.env.PPGW_DISABLE_AUTH = prevDisableAuth
    }
  })

  it('delivers mihomoConnections and mihomoTraffic to Web Console in headless mode and caches initial snapshots', async () => {
    const { broadcastWebEvent } = await import('../webserver/eventBus')
    // Emulate installHeadlessWindowStub()
    mocks.mainWindow = {
      isDestroyed: () => false,
      isVisible: () => hasWebEventSubscribers(),
      webContents: {
        send: (channel: string, ...args: unknown[]) => {
          broadcastWebEvent(channel, ...args)
        }
      }
    }

    const api = await import('./mihomoApi')
    await api.startMihomoTraffic()
    await api.startMihomoConnections()

    const trafficSock = mocks.sockets.find((s) => s.endpoint === '/traffic')
    const connSock = mocks.sockets.find((s) => s.endpoint === '/connections')
    expect(trafficSock).toBeDefined()
    expect(connSock).toBeDefined()
    if (!trafficSock || !connSock) throw new Error('Expected sockets to be created')

    // Emit initial frames BEFORE any browser connects to /ws/ipc
    trafficSock.onmessage?.({ data: JSON.stringify({ up: 1024, down: 4096 }) })
    connSock.onmessage?.({
      data: JSON.stringify({
        uploadTotal: 10240,
        downloadTotal: 81920,
        connections: [{ id: 'c1', upload: 512, download: 2048, chains: ['PROXY'] }]
      })
    })

    expect(mocks.recordTrafficUsage).toHaveBeenCalledTimes(1)
    expect(dictFromEntries(getCachedWebEvents())).toMatchObject({
      mihomoTraffic: [{ up: 1024, down: 4096 }],
      mihomoConnections: [{ uploadTotal: 10240, downloadTotal: 81920 }]
    })

    // Connect a real WebSocket client to /ws/ipc and verify immediate snapshot replay + live streaming
    const srv = await startWebServer({
      port: 0,
      host: '127.0.0.1',
      invokeIpc: async () => undefined
    })
    const port = (srv.address() as { port: number }).port

    const received: Array<{ channel: string; payload: unknown }> = []
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/ipc`)
    client.on('message', (raw) => {
      const parsed = JSON.parse(String(raw)) as {
        type?: string
        channel?: string
        args?: unknown[]
      }
      if (parsed.type === 'event' && parsed.channel) {
        received.push({ channel: parsed.channel, payload: parsed.args?.[0] })
      }
    })

    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve())
      client.once('error', reject)
    })
    await new Promise((r) => setTimeout(r, 50))

    // Initial cached snapshot must arrive immediately on connect
    expect(received).toEqual(
      expect.arrayContaining([
        { channel: 'mihomoTraffic', payload: { up: 1024, down: 4096 } },
        {
          channel: 'mihomoConnections',
          payload: expect.objectContaining({ uploadTotal: 10240, downloadTotal: 81920 })
        }
      ])
    )

    // Subsequent live ticks must also be delivered exactly once
    received.length = 0
    connSock.onmessage?.({
      data: JSON.stringify({
        uploadTotal: 20480,
        downloadTotal: 163840,
        connections: [{ id: 'c1', upload: 2048, download: 8192, chains: ['PROXY'] }]
      })
    })
    await new Promise((r) => setTimeout(r, 50))

    expect(received).toHaveLength(1)
    expect(received[0]).toEqual({
      channel: 'mihomoConnections',
      payload: expect.objectContaining({ uploadTotal: 20480, downloadTotal: 163840 })
    })

    client.close()
  })

  it('broadcasts mihomoConnections to Web Console without waking hidden Electron window', async () => {
    const windowSend = vi.fn()
    mocks.mainWindow = {
      isDestroyed: () => false,
      isVisible: () => false,
      webContents: { send: windowSend }
    }

    const webEvents: Array<{ channel: string; args: unknown[] }> = []
    const unsubscribe = subscribeWebEvents((channel, args) => {
      webEvents.push({ channel, args })
    })

    try {
      const api = await import('./mihomoApi')
      await api.startMihomoConnections()
      const connSock = mocks.sockets.find((s) => s.endpoint === '/connections')
      if (!connSock) throw new Error('Expected connections socket')

      connSock.onmessage?.({
        data: JSON.stringify({ uploadTotal: 100, downloadTotal: 200, connections: [] })
      })

      expect(windowSend).not.toHaveBeenCalled()
      expect(webEvents).toHaveLength(1)
      expect(webEvents[0].channel).toBe('mihomoConnections')
    } finally {
      unsubscribe()
    }
  })

  it('keeps reconnecting traffic and connections streams past MAX_RETRY while core process is alive', async () => {
    vi.useFakeTimers()
    mocks.hasCoreProcess.mockReturnValue(true)

    const api = await import('./mihomoApi')
    await api.startMihomoTraffic()
    expect(mocks.sockets).toHaveLength(1)

    // Simulate 15 consecutive socket closes (> MAX_RETRY = 10)
    for (let i = 0; i < 15; i++) {
      const latest = mocks.sockets[mocks.sockets.length - 1]
      latest.onclose?.()
      await vi.advanceTimersByTimeAsync(5000)
    }

    expect(mocks.sockets.length).toBe(16)
  })
})

function dictFromEntries(entries: ReadonlyArray<[string, unknown[]]>): Record<string, unknown[]> {
  return Object.fromEntries(entries)
}
