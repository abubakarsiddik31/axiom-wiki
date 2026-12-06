/** Errors from the Scout listener, and the plain-language text shown for them. */

/** The listener could not be reached at all (refused, reset, or timed out). */
export class ScoutNetworkError extends Error {
  readonly timedOut: boolean
  constructor(message: string, timedOut = false) {
    super(message)
    this.name = 'ScoutNetworkError'
    this.timedOut = timedOut
  }
}

/** The listener answered with a non-2xx status. */
export class ScoutHttpError extends Error {
  readonly status: number
  /** The `error` text the listener sent, when it sent one. */
  readonly serverMessage?: string
  constructor(status: number, serverMessage?: string) {
    super(serverMessage ?? `HTTP ${status}`)
    this.name = 'ScoutHttpError'
    this.status = status
    if (serverMessage) this.serverMessage = serverMessage
  }
}

export const OFFLINE_MESSAGE = "Axiom isn't running. Start it, then try again."

/** One short sentence a person can act on. Never includes the token or a stack trace. */
export function describeError(error: unknown): string {
  if (error instanceof ScoutNetworkError) {
    return error.timedOut ? "Axiom didn't answer in time. Check that it is running." : OFFLINE_MESSAGE
  }
  if (error instanceof ScoutHttpError) {
    switch (error.status) {
      case 400:
        return error.serverMessage ? `Axiom rejected the save: ${error.serverMessage}` : 'Axiom rejected the save.'
      case 401:
        return "Axiom didn't accept the token. Pair again in the extension settings."
      case 403:
        return 'Axiom refused the request. Use the address 127.0.0.1 and the default setup.'
      case 404:
        return 'Axiom no longer has that item.'
      case 409:
        return error.serverMessage ?? 'That item cannot be retried right now.'
      case 413:
        return 'The page was too large for Axiom to accept.'
      default:
        return error.status >= 500 ? `Axiom hit an internal error (HTTP ${error.status}).` : `Axiom answered with HTTP ${error.status}.`
    }
  }
  if (error instanceof Error && error.message) return error.message
  return 'Something went wrong.'
}

/** True when the failure means the listener is unreachable (so polling should back off). */
export function isOffline(error: unknown): boolean {
  return error instanceof ScoutNetworkError
}
