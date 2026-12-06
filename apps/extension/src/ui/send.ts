import type { Reply, Request } from '../lib/messages.js'

/** Sends a request to the service worker and unwraps the reply. Throws with the worker's plain-language message. */
export async function send<T>(request: Request): Promise<T> {
  const reply = (await chrome.runtime.sendMessage(request)) as Reply<T> | undefined
  if (!reply) throw new Error('The extension did not answer. Try again.')
  if (!reply.ok) throw new Error(reply.error)
  return reply.data
}
