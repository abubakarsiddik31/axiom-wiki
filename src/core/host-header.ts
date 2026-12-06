/**
 * Host-header helpers shared by every listener that binds to loopback (the web
 * server and the Scout listener).
 *
 * DNS rebinding: a hostile page can point its own domain at 127.0.0.1, so the
 * browser treats requests to it as same-origin while the TCP connection lands
 * on our loopback socket. The request still carries `Host: evil.example`, so a
 * loopback listener that only answers loopback Host names refuses it.
 */

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

/** True when a Host header names this machine's loopback interface (port ignored). */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!
  return LOOPBACK_HOSTNAMES.has(name.toLowerCase())
}

/** True when a listener bound to `host` is reachable only from this machine. */
export function isLoopbackBindHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}
