type WebEventListener = (channel: string, args: unknown[]) => void

const listeners = new Set<WebEventListener>()

export function subscribeWebEvents(listener: WebEventListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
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
