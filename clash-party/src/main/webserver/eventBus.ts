type WebEventListener = (channel: string, args: unknown[]) => void

const listeners = new Set<WebEventListener>()
const cachedEvents = new Map<string, unknown[]>()

export function subscribeWebEvents(listener: WebEventListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function hasWebEventSubscribers(): boolean {
  return listeners.size > 0
}

export function setCachedWebEvent(channel: string, ...args: unknown[]): void {
  cachedEvents.set(channel, args)
}

export function clearCachedWebEvent(channel: string): void {
  cachedEvents.delete(channel)
}

export function getCachedWebEvents(): ReadonlyArray<[string, unknown[]]> {
  return Array.from(cachedEvents.entries())
}

export function broadcastWebEvent(channel: string, ...args: unknown[]): void {
  if (listeners.size === 0) return
  for (const listener of listeners) {
    try {
      listener(channel, args)
    } catch {
      // ignore individual client serialization/send failure
    }
  }
}
