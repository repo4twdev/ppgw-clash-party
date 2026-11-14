import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  broadcastWebEvent,
  clearLastWebEvent,
  getLastWebEvent,
  hasWebEventSubscribers,
  subscribeWebEvents
} from './eventBus'
import {
  getActiveWebServerPort,
  KIOSK_INTERNAL_TOKEN,
  startWebServer,
  stopWebServer
} from './index'

describe('eventBus & /ws/ipc mihomoConnections broadcast', () => {
  afterEach(async () => {
    clearLastWebEvent('mihomoConnections')
    await stopWebServer()
  })

  it('tracks active subscribers via hasWebEventSubscribers and caches mihomoConnections snapshots', () => {
    expect(hasWebEventSubscribers()).toBe(false)

    const snapshot = {
      downloadTotal: 1024,
      uploadTotal: 2048,
      connections: [{ id: 'conn-1' }]
    }
    broadcastWebEvent('mihomoConnections', snapshot)
    expect(getLastWebEvent('mihomoConnections')).toEqual([snapshot])

    const received: unknown[][] = []
    const unsubscribe = subscribeWebEvents((channel, args) => {
      if (channel === 'mihomoConnections') received.push(args)
    })
    expect(hasWebEventSubscribers()).toBe(true)

    const nextSnapshot = { downloadTotal: 4096, uploadTotal: 8192, connections: [] }
    broadcastWebEvent('mihomoConnections', nextSnapshot)
    expect(received).toEqual([[nextSnapshot]])
    expect(getLastWebEvent('mihomoConnections')).toEqual([nextSnapshot])

    unsubscribe()
    expect(hasWebEventSubscribers()).toBe(false)

    clearLastWebEvent('mihomoConnections')
    expect(getLastWebEvent('mihomoConnections')).toBeUndefined()
  })

  it('replays cached mihomoConnections snapshot on /ws/ipc connect and forwards live updates', async () => {
    const initialSnapshot = {
      downloadTotal: 512,
      uploadTotal: 256,
      connections: [{ id: 'conn-initial' }]
    }
    broadcastWebEvent('mihomoConnections', initialSnapshot)

    await startWebServer({
      port: 0,
      host: '127.0.0.1',
      invokeIpc: async () => undefined
    })

    const port = getActiveWebServerPort()
    expect(port).toBeGreaterThan(0)

    const events: Array<{ channel?: string; args?: unknown[] }> = []
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/ipc?kioskToken=${encodeURIComponent(KIOSK_INTERNAL_TOKEN)}`
    )

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string; channel?: string; args?: unknown[] }
      if (msg.type === 'event') {
        events.push(msg)
      }
    })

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

    const deadline1 = Date.now() + 3000
    while (Date.now() < deadline1 && events.length < 1) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(events[0]).toEqual({
      type: 'event',
      channel: 'mihomoConnections',
      args: [initialSnapshot]
    })

    const liveSnapshot = {
      downloadTotal: 1536,
      uploadTotal: 768,
      connections: [{ id: 'conn-live' }]
    }
    broadcastWebEvent('mihomoConnections', liveSnapshot)

    const deadline2 = Date.now() + 3000
    while (Date.now() < deadline2 && events.length < 2) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(events[1]).toEqual({
      type: 'event',
      channel: 'mihomoConnections',
      args: [liveSnapshot]
    })

    ws.close()
  })
})
