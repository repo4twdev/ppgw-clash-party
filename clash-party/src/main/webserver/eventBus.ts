type WebEventListener = (channel: string, args: unknown[]) => void

const listeners = new Set<WebEventListener>()
const REPLAYABLE_CHANNELS = new Set<string>(['mihomoConnections'])
const lastEvents = new Map<string, unknown[]>()

export function subscribeWebEvents(listener: WebEventListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function hasWebEventSubscribers(): boolean {
  return listeners.size > 0
}

export function getLastWebEvent(channel: string): unknown[] | undefined {
  return lastEvents.get(channel)
}

export function clearLastWebEvent(channel: string): void {
  lastEvents.delete(channel)
}

export function broadcastWebEvent(channel: string, ...args: unknown[]): void {
  if (REPLAYABLE_CHANNELS.has(channel)) {
    lastEvents.set(channel, args)
  }
  if (listeners.size === 0) return
  for (const listener of listeners) {
    try {
      listener(channel, args)
    } catch {
      // ignore individual client serialization/send failure
    }
  }
}
