type WebEventListener = (channel: string, args: unknown[]) => void
type SubscriberChangeListener = (count: number) => void

const listeners = new Set<WebEventListener>()
const subscriberChangeListeners = new Set<SubscriberChangeListener>()
const cachedEvents = new Map<string, unknown[]>()

function notifySubscriberCountChanged(): void {
  const count = listeners.size
  for (const listener of subscriberChangeListeners) {
    try {
      listener(count)
    } catch {
      // ignore subscriber change listener errors
    }
  }
}

export function onWebEventSubscribersChange(listener: SubscriberChangeListener): () => void {
  subscriberChangeListeners.add(listener)
  return () => {
    subscriberChangeListeners.delete(listener)
  }
}

export function subscribeWebEvents(listener: WebEventListener): () => void {
  const prevSize = listeners.size
  listeners.add(listener)
  if (listeners.size !== prevSize) {
    notifySubscriberCountChanged()
  }
  return () => {
    if (listeners.delete(listener)) {
      notifySubscriberCountChanged()
    }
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
