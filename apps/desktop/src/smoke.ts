export interface WaitOptions {
  fetchFn?: typeof fetch
  timeoutMs?: number
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Extracts the first same-origin script the SPA entry document loads. */
export function findEntryScript(html: string): string | null {
  const match = /<script[^>]+src="(\/[^"]+\.js)"/i.exec(html)
  return match ? match[1]! : null
}

async function check(baseUrl: string, fetchFn: typeof fetch): Promise<void> {
  const health = await fetchFn(`${baseUrl}/healthz`)
  const body = (await health.json()) as { ok?: boolean }
  if (!health.ok || body.ok !== true) throw new Error('/healthz did not report ok.')

  const index = await fetchFn(`${baseUrl}/`)
  const html = await index.text()
  if (!index.ok) throw new Error(`/ answered ${index.status}.`)
  if (!html.includes('<div id="root"')) {
    throw new Error('/ did not return the web app entry document.')
  }

  const script = findEntryScript(html)
  if (!script) throw new Error('The entry document does not reference an app bundle.')
  const asset = await fetchFn(`${baseUrl}${script}`)
  if (!asset.ok) throw new Error(`${script} answered ${asset.status}.`)
}

/**
 * Polls until `/healthz` answers and the SPA entry document and its bundle
 * load. Rejects with the last failure when the timeout passes.
 */
export async function waitForApp(baseUrl: string, options: WaitOptions = {}): Promise<void> {
  const fetchFn = options.fetchFn ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const timeoutMs = options.timeoutMs ?? 20_000
  const intervalMs = options.intervalMs ?? 250
  const attempts = Math.max(1, Math.ceil(timeoutMs / intervalMs))

  let last: unknown = new Error('no attempt was made')
  for (let i = 0; i < attempts; i += 1) {
    try {
      await check(baseUrl, fetchFn)
      return
    } catch (err) {
      last = err
      await sleep(intervalMs)
    }
  }
  throw new Error(
    `The app did not become ready: ${last instanceof Error ? last.message : String(last)}`,
  )
}
