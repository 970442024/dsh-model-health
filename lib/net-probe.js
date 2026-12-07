/**
 * Network reachability probe.
 *
 * A plain TCP connect is used on purpose:
 *   - costs no tokens and cannot be rate-limited,
 *   - works through DNS outages when given an IP literal,
 *   - distinguishes "my link is down" from "that upstream is unhappy", which is
 *     exactly the distinction auto-continue needs before re-sending anything.
 */

import { connect as netConnect } from 'node:net'

/** Parse "host:port" (IPv6 in brackets supported). Default port is 443. */
export function parseTarget(target, defaultPort = 443) {
  const text = String(target ?? '').trim()
  if (!text) return undefined
  const bracketed = text.match(/^\[([^\]]+)\](?::(\d+))?$/)
  if (bracketed) {
    return { host: bracketed[1], port: Number(bracketed[2]) || defaultPort }
  }
  const at = text.lastIndexOf(':')
  if (at > 0 && at > text.lastIndexOf(']')) {
    const host = text.slice(0, at)
    const portText = text.slice(at + 1)
    const port = Number(portText)
    // A numeric but unusable port ("host:0", "host:99999") is still a host:port
    // attempt — keep the host and fall back to the default port instead of
    // silently treating "host:0" as a hostname.
    if (host && /^\d+$/.test(portText)) {
      return { host, port: Number.isFinite(port) && port > 0 && port < 65536 ? port : defaultPort }
    }
  }
  return { host: text, port: defaultPort }
}

/** Single TCP reachability probe. Never throws. */
export function probeTcp(target, timeoutMs = 3000, options = {}) {
  const parsed = typeof target === 'object' && target !== null ? target : parseTarget(target)
  if (!parsed?.host) return Promise.resolve(false)
  // An already-aborted signal must not wait for a timeout: the caller said stop.
  if (options.signal?.aborted) return Promise.resolve(false)
  const timeout = Math.max(50, Number(timeoutMs) || 3000)
  return new Promise((resolve) => {
    let done = false
    let socket
    let onAbort
    const finish = (ok) => {
      if (done) return
      done = true
      if (onAbort) {
        try {
          options.signal?.removeEventListener('abort', onAbort)
        } catch {
          // ignore
        }
      }
      try {
        socket?.destroy()
      } catch {
        // ignore: destroying an errored socket can throw on some platforms
      }
      resolve(ok)
    }
    try {
      socket = netConnect({ host: parsed.host, port: parsed.port })
    } catch {
      resolve(false)
      return
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    if (options.signal) {
      onAbort = () => finish(false)
      try {
        options.signal.addEventListener('abort', onAbort, { once: true })
      } catch {
        // ignore
      }
    }
  })
}

/**
 * True when *any* configured target is reachable.
 * Sequential by design: the first success is enough and parallel probes on a dead
 * link just multiply timeouts.
 */
export async function networkReachable(hosts, options = {}) {
  const list = (Array.isArray(hosts) ? hosts : []).filter((item) => typeof item === 'string' && item.length > 0)
  if (list.length === 0) return false
  const timeout = Math.max(200, Number(options.timeoutMs) || 3000)
  for (const host of list) {
    if (await probeTcp(host, timeout, options)) return true
    if (options.signal?.aborted) return false
  }
  return false
}

export const DEFAULT_PROBE_TARGETS = Object.freeze(['223.5.5.5:53', '1.1.1.1:443'])
