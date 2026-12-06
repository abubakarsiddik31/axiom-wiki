/**
 * A minimal Chrome DevTools Protocol client, used for one job: driving the real
 * toolbar popup. Playwright does not expose the popup that `chrome.action.openPopup()`
 * shows (it never fires a `page` event for it), but the browser lists it as a
 * debuggable target, so the popup is controlled over its own WebSocket.
 */

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export class CdpSession {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly handlers = new Map<string, Array<(params: any) => void>>()

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } }
      if (message.id === undefined) {
        if (message.method) for (const handler of this.handlers.get(message.method) ?? []) handler(message.params)
        return
      }
      const waiting = this.pending.get(message.id)
      if (!waiting) return
      this.pending.delete(message.id)
      if (message.error) waiting.reject(new Error(message.error.message))
      else waiting.resolve(message.result)
    })
    socket.addEventListener('close', () => {
      for (const waiting of this.pending.values()) waiting.reject(new Error('CDP socket closed'))
      this.pending.clear()
    })
  }

  static async connect(url: string): Promise<CdpSession> {
    const socket = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true })
      socket.addEventListener('error', () => reject(new Error(`could not open ${url}`)), { once: true })
    })
    return new CdpSession(socket)
  }

  on(method: string, handler: (params: any) => void): void {
    this.handlers.set(method, [...(this.handlers.get(method) ?? []), handler])
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      // A target that closes mid-call (the popup on Escape) may never answer.
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} got no answer within 8s`))
      }, 8000)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value as T)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  close(): void {
    this.socket.close()
  }
}

export interface DebugTarget {
  id: string
  type: string
  url: string
  title: string
  webSocketDebuggerUrl: string
}

export async function listTargets(port: number): Promise<DebugTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`)
  return (await response.json()) as DebugTarget[]
}

/** The real action popup, driven over CDP. */
export class PopupHandle {
  private constructor(
    private readonly session: CdpSession,
    readonly target: DebugTarget,
    private readonly port: number,
  ) {}

  static async attach(port: number, urlSuffix = 'popup.html', timeoutMs = 8000): Promise<PopupHandle> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const target = (await listTargets(port)).find((entry) => entry.type === 'page' && entry.url.split(/[?#]/)[0]?.endsWith(urlSuffix))
      if (target) {
        const session = await CdpSession.connect(target.webSocketDebuggerUrl)
        await session.send('Runtime.enable')
        await session.send('Page.enable')
        return new PopupHandle(session, target, port)
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('the action popup did not appear as a debuggable target')
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const result = await this.session.send<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value as T
  }

  /** Waits until `predicate` (a JS expression) is truthy inside the popup. */
  async waitFor(predicate: string, timeoutMs = 8000, what = predicate): Promise<void> {
    const deadline = Date.now() + timeoutMs
    let last: unknown
    while (Date.now() < deadline) {
      try {
        last = await this.eval(predicate)
        if (last) return
      } catch (error) {
        last = error
      }
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    throw new Error(`timed out waiting for ${what} in the popup (last: ${String(last)})`)
  }

  text(): Promise<string> {
    return this.eval<string>('document.body.innerText')
  }

  /** Real keystrokes: text goes in with Input.insertText, shortcuts with key events. */
  async type(text: string): Promise<void> {
    await this.session.send('Input.insertText', { text })
  }

  async press(key: string, modifiers = 0): Promise<void> {
    const code = key === 'Enter' ? 'Enter' : key === 'Escape' ? 'Escape' : key
    const vk = key === 'Enter' ? 13 : key === 'Escape' ? 27 : 0
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }
    await this.session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
    await this.session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  async click(selector: string): Promise<void> {
    const point = await this.eval<{ x: number; y: number } | null>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`,
    )
    if (!point) throw new Error(`no element matches ${selector} in the popup`)
    for (const type of ['mousePressed', 'mouseReleased'] as const) {
      await this.session.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 })
    }
  }

  async screenshot(file: string): Promise<void> {
    const { data } = await this.session.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
    const { writeFileSync } = await import('node:fs')
    writeFileSync(file, Buffer.from(data, 'base64'))
  }

  /** Closes the popup the way a click elsewhere would, so the next `openPopup` starts clean. */
  async close(): Promise<void> {
    this.session.close()
    await fetch(`http://127.0.0.1:${this.port}/json/close/${this.target.id}`).catch(() => undefined)
  }
}

/** Console errors and uncaught exceptions of one extension's service worker, over its own debugging socket. */
export class WorkerLog {
  readonly problems: string[] = []
  private session: CdpSession | null = null
  private targetId: string | null = null

  constructor(
    private readonly port: number,
    private readonly extensionId: string,
  ) {}

  /** Follows the worker across restarts: attaches again only when the browser started a new one. */
  async follow(): Promise<void> {
    const target = (await listTargets(this.port)).find((entry) => entry.type === 'service_worker' && entry.url.includes(this.extensionId))
    if (target && target.id !== this.targetId) await this.attach()
  }

  /** (Re)attaches to the extension's current worker. Messages logged before this call are replayed by Runtime.enable. */
  async attach(timeoutMs = 8000): Promise<void> {
    this.session?.close()
    this.session = null
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const target = (await listTargets(this.port)).find((entry) => entry.type === 'service_worker' && entry.url.includes(this.extensionId))
      if (target) {
        const session = await CdpSession.connect(target.webSocketDebuggerUrl)
        session.on('Runtime.consoleAPICalled', (params: { type: string; args: Array<{ value?: unknown; description?: string }> }) => {
          if (params.type === 'error' || params.type === 'warning' || params.type === 'assert') {
            this.problems.push(`console.${params.type}: ${params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ')}`)
          }
        })
        session.on('Runtime.exceptionThrown', (params: { exceptionDetails: { text: string; exception?: { description?: string } } }) => {
          this.problems.push(`exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`)
        })
        await session.send('Runtime.enable')
        this.session = session
        this.targetId = target.id
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('the service worker did not appear as a debuggable target')
  }

  close(): void {
    this.session?.close()
  }
}
