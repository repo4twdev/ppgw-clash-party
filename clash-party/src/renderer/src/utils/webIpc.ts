import type { IWebAuthStatus } from '../../../shared/gateway'

type IpcListener = (event: Electron.IpcRendererEvent, ...args: unknown[]) => void

export const isBrowserMode = typeof window !== 'undefined' && !window.electron

let dockerModeFlag = false
let authDisabledFlag = false
let webPortFlag = 80

export function setWebRuntimeFlags(status?: Partial<IWebAuthStatus> | null): void {
  if (!status) return
  if (typeof status.dockerMode === 'boolean') {
    dockerModeFlag = status.dockerMode
  }
  if (typeof status.authDisabled === 'boolean') {
    authDisabledFlag = status.authDisabled
  }
  if (typeof status.webPort === 'number' && status.webPort > 0) {
    webPortFlag = status.webPort
  }
}

export function isDockerRuntime(): boolean {
  return dockerModeFlag
}

export function isWebAuthDisabledRuntime(): boolean {
  return authDisabledFlag
}

export function getWebPortRuntime(): number {
  return webPortFlag
}

const STICKY_EVENT_CHANNELS = new Set(['mihomoTraffic', 'mihomoMemory', 'mihomoConnections'])
const LONG_IPC_CHANNELS = new Set([
  'mihomoUpgrade',
  'installSpecificMihomoCore',
  'downloadSmartModel',
  'mihomoUpgradeGeo',
  'mihomoUpgradeUI',
  'downloadSubStore'
])
const WS_HEARTBEAT_INTERVAL_MS = 25000

const listenerMap = new Map<string, Set<IpcListener>>()
const latestStickyEvents = new Map<string, unknown[]>()
let ws: WebSocket | null = null
let wsConnected = false
let reqSeq = 0
const pendingCalls = new Map<
  number,
  { resolve: (val: unknown) => void; reject: (err: unknown) => void; timer: number }
>()
const sendQueue: string[] = []
let reconnectTimer: number | undefined
let heartbeatTimer: number | undefined
let subscriptionSyncScheduled = false
let lastSyncedChannelsSignature = ''

function sendSubscribedChannels(socket: WebSocket): void {
  if (socket.readyState !== WebSocket.OPEN) return
  const channels = Array.from(listenerMap.keys()).sort()
  lastSyncedChannelsSignature = channels.join('\u0000')
  socket.send(JSON.stringify({ type: 'subscribe', channels }))
}

function scheduleWebSubscriptionSync(): void {
  if (!isBrowserMode || subscriptionSyncScheduled) return
  const nextSignature = Array.from(listenerMap.keys()).sort().join('\u0000')
  if (nextSignature === lastSyncedChannelsSignature) return
  subscriptionSyncScheduled = true
  queueMicrotask(() => {
    subscriptionSyncScheduled = false
    if (ws && wsConnected && ws.readyState === WebSocket.OPEN) {
      sendSubscribedChannels(ws)
    }
  })
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== undefined) {
    window.clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
  }
}

function startHeartbeat(socket: WebSocket): void {
  stopHeartbeat()
  heartbeatTimer = window.setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'ping', id: ++reqSeq }))
    }
  }, WS_HEARTBEAT_INTERVAL_MS)
}

function dispatchServerEvent(channel: string, args: unknown[]): void {
  if (STICKY_EVENT_CHANNELS.has(channel)) {
    latestStickyEvents.set(channel, args)
  }
  const listeners = listenerMap.get(channel)
  if (!listeners || listeners.size === 0) return
  const fakeEvent = {} as Electron.IpcRendererEvent
  for (const fn of Array.from(listeners)) {
    try {
      fn(fakeEvent, ...args)
    } catch {
      // ignore listener errors
    }
  }
}

export function connectWebIpcSocket(): void {
  if (!isBrowserMode) return
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const url = `${proto}//${window.location.host}/ws/ipc`
  const socket = new WebSocket(url)
  ws = socket

  socket.onopen = () => {
    wsConnected = true
    if (reconnectTimer !== undefined) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    startHeartbeat(socket)
    sendSubscribedChannels(socket)
    while (sendQueue.length > 0 && socket.readyState === WebSocket.OPEN) {
      const payload = sendQueue.shift()
      if (payload) socket.send(payload)
    }
  }

  socket.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number
        type?: string
        channel?: string
        args?: unknown[]
        result?: unknown
      }
      if (msg.type === 'event' && msg.channel) {
        dispatchServerEvent(msg.channel, Array.isArray(msg.args) ? msg.args : [])
        return
      }
      if (msg.type === 'result' && typeof msg.id === 'number') {
        const pending = pendingCalls.get(msg.id)
        if (pending) {
          pendingCalls.delete(msg.id)
          window.clearTimeout(pending.timer)
          pending.resolve(msg.result)
        }
      }
    } catch {
      // ignore malformed messages
    }
  }

  socket.onclose = (ev) => {
    wsConnected = false
    if (ws === socket) {
      ws = null
      stopHeartbeat()
    }
    // 1008 / HTTP 401 upgrade rejection -> trigger auth recheck
    if (ev.code === 1008) {
      window.dispatchEvent(new CustomEvent('ppgw-web-unauthenticated'))
      return
    }
    if (reconnectTimer === undefined) {
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = undefined
        connectWebIpcSocket()
      }, 1500)
    }
  }

  socket.onerror = () => {
    // onclose will handle reconnect
  }
}

function invokeOverWebSocket(channel: string, args: unknown[]): Promise<unknown> {
  // Fast local no-ops in browser mode for desktop window-only calls
  if (
    channel === 'setTitleBarOverlay' ||
    channel === 'setNativeTheme' ||
    channel === 'updateTrayIconImmediate' ||
    channel === 'setAlwaysOnTop' ||
    channel === 'showMainWindow' ||
    channel === 'closeMainWindow' ||
    channel === 'triggerMainWindow' ||
    channel === 'openDevTools'
  ) {
    return Promise.resolve(undefined)
  }
  if (channel === 'isAlwaysOnTop') {
    return Promise.resolve(false)
  }
  if (channel === 'platform') {
    return Promise.resolve('linux')
  }
  if (channel === 'getKioskInternalToken') {
    return Promise.resolve('')
  }

  connectWebIpcSocket()

  return new Promise((resolve, reject) => {
    const id = ++reqSeq
    const timeoutMs = LONG_IPC_CHANNELS.has(channel) ? 180000 : 45000
    const timer = window.setTimeout(() => {
      pendingCalls.delete(id)
      reject(new Error(`Web IPC timeout (${channel})`))
    }, timeoutMs)

    pendingCalls.set(id, { resolve, reject, timer })
    const serialized = JSON.stringify({ id, type: 'invoke', channel, args })

    if (ws && wsConnected && ws.readyState === WebSocket.OPEN) {
      ws.send(serialized)
    } else {
      sendQueue.push(serialized)
    }
  })
}

export function installWebIpcShim(): void {
  if (!isBrowserMode) return

  const shimElectron = {
    ipcRenderer: {
      invoke: (channel: string, ...args: unknown[]): Promise<unknown> =>
        invokeOverWebSocket(channel, args),
      send: (_channel: string, ..._args: unknown[]): void => {
        // send channels (tray/floatingWindow/rendererFirstContentReady) are no-ops in browser
      },
      on: (channel: string, listener: IpcListener): (() => void) => {
        let set = listenerMap.get(channel)
        const isNewChannel = !set
        if (!set) {
          set = new Set()
          listenerMap.set(channel, set)
        }
        set.add(listener)
        if (isNewChannel) {
          scheduleWebSubscriptionSync()
        }
        const cachedArgs = latestStickyEvents.get(channel)
        if (cachedArgs) {
          queueMicrotask(() => {
            if (listenerMap.get(channel)?.has(listener)) {
              try {
                listener({} as Electron.IpcRendererEvent, ...cachedArgs)
              } catch {
                // ignore listener errors
              }
            }
          })
        }
        return () => {
          set?.delete(listener)
          if (set && set.size === 0) {
            listenerMap.delete(channel)
            scheduleWebSubscriptionSync()
          }
        }
      },
      removeListener: (channel: string, listener: IpcListener): void => {
        const set = listenerMap.get(channel)
        if (!set) return
        set.delete(listener)
        if (set.size === 0) {
          listenerMap.delete(channel)
          scheduleWebSubscriptionSync()
        }
      },
      removeAllListeners: (channel: string): void => {
        if (listenerMap.delete(channel)) {
          scheduleWebSubscriptionSync()
        }
      }
    },
    process: {
      platform: 'linux' as NodeJS.Platform,
      isKiosk: false
    }
  }

  const shimApi = {
    webUtils: {
      getPathForFile: (file: File) => file.name
    }
  }

  Object.defineProperty(window, 'electron', {
    value: shimElectron,
    configurable: true,
    writable: false
  })
  Object.defineProperty(window, 'api', {
    value: shimApi,
    configurable: true,
    writable: false
  })
}

export async function fetchWebAuthStatus(): Promise<IWebAuthStatus> {
  const res = await fetch('/api/auth/status', { credentials: 'same-origin' })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`)
  }
  const status = (await res.json()) as IWebAuthStatus
  setWebRuntimeFlags(status)
  return status
}

// Install immediately on module import so any subsequent ipc.ts imports have window.electron ready
installWebIpcShim()
