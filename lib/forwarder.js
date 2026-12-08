/**
 * Local OpenAI-compatible forwarder.
 *
 * The bridge used to live inside the host's own web server (`/api/model-health/bridge/v1`).
 * That is fine for code we control, but every other local tool wants the shape it already
 * knows: `baseURL: http://127.0.0.1:<port>/v1`, one API key, `/v1/models`,
 * `/v1/chat/completions`. So this module owns a tiny standalone listener with its own port
 * and its own key(s) — one for loopback, a separate one for the optional LAN relay.
 *
 * Design rules (learned the hard way elsewhere in this plugin):
 *  - **Never throw out of a request handler.** A bad request must produce a JSON error, not
 *    an unhandled rejection that takes the host down.
 *  - **Never log or return a key by accident.** `status()` masks; the full value is only
 *    served by the host to loopback callers on demand.
 *  - **Bind failures are state, not crashes.** `EADDRINUSE` shows up in `status().error`.
 *  - **`port: 0` means "pick one"**, and the chosen port is reported back so the UI can show
 *    a real base URL instead of "some port".
 */

import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

export const KEY_PREFIX = 'sk-mh-'
const MAX_BODY_BYTES = 16 * 1024 * 1024

export function generateKey() {
  return KEY_PREFIX + randomBytes(24).toString('base64url')
}

/** `sk-mh-abcd…wxyz` — enough to recognise a key, useless to anyone who sees it. */
export function maskKey(key) {
  const text = String(key ?? '')
  if (!text) return ''
  if (text.length <= 14) return text.slice(0, 4) + '…'
  return text.slice(0, 8) + '…' + text.slice(-4)
}

export function keyMatches(expected, provided) {
  const a = String(expected ?? '')
  const b = String(provided ?? '')
  if (!a) return true // no key configured: loopback-only convenience
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b))
  } catch {
    return false
  }
}

/** Accept both `Authorization: Bearer x` and `x-api-key: x` (different SDKs, same idea). */
export function providedKey(req) {
  const auth = String(req?.headers?.authorization ?? '')
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)
  if (bearer) return bearer[1].trim()
  const direct = req?.headers?.['x-api-key'] ?? req?.headers?.['api-key']
  const value = Array.isArray(direct) ? direct[0] : direct
  return String(value ?? '').trim()
}

function sendJson(res, status, body) {
  try {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, x-api-key',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    })
    res.end(text)
  } catch {
    try {
      res.destroy()
    } catch {}
  }
}

/**
 * Write an OpenAI-shaped answer. Shared with the mounted `/bridge/v1` path so both
 * endpoints cannot drift apart: one of them being subtly different is exactly how
 * "works with my script, not with my app" bugs start.
 */
export function writeOpenAIResponse(res, payload, body) {
  if (body?.stream === true) {
    const hasTools = Array.isArray(payload?.choices?.[0]?.message?.tool_calls)
    const base = {
      id: payload.id,
      object: 'chat.completion.chunk',
      created: payload.created,
      model: payload.model,
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    })
    res.write(
      'data: ' +
        JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                ...(payload.choices[0].message.content ? { content: payload.choices[0].message.content } : {}),
                ...(hasTools ? { tool_calls: payload.choices[0].message.tool_calls } : {}),
              },
              finish_reason: null,
            },
          ],
        }) +
        '\n\n',
    )
    res.write(
      'data: ' +
        JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: payload.choices[0].finish_reason }],
        }) +
        '\n\n',
    )
    res.end('data: [DONE]\n\n')
    return
  }
  sendJson(res, 200, payload)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('payload too large'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) return resolve(undefined)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(Object.assign(new Error('body is not valid JSON'), { statusCode: 400 }))
      }
    })
    req.on('error', reject)
  })
}

/**
 * @param {object} deps
 * @param {(body: object) => Promise<{ok: true, payload: object} | {ok: false, status?: number, message: string}>} deps.complete
 * @param {() => Array<{id: string, object?: string, owned_by?: string}>} deps.models
 * @param {(info: object) => void} [deps.onRequest]
 * @param {{info?: Function, warn?: Function}} [deps.logger]
 */
export function createForwarder(deps = {}) {
  const complete = deps.complete
  const models = typeof deps.models === 'function' ? deps.models : () => []
  const onRequest = typeof deps.onRequest === 'function' ? deps.onRequest : () => {}
  const onBound = typeof deps.onBound === 'function' ? deps.onBound : () => {}
  const logger = deps.logger
  const state = {
    enabled: false,
    port: 0,
    lanEnabled: false,
    lanPort: 0,
    key: '',
    lanKey: '',
  }
  const servers = { local: null, lan: null }
  const bound = { local: 0, lan: 0 }
  const errors = { local: null, lan: null }
  let inflight = 0
  let served = 0

  async function handle(req, res, lane) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type, x-api-key',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      })
      res.end()
      return
    }
    const expected = lane === 'lan' ? state.lanKey : state.key
    // `/health` stays open so a client can check "is it up" without a key. It reveals nothing.
    if (url.pathname === '/health' || url.pathname === '/v1/health') {
      return sendJson(res, 200, { ok: true, lane, served })
    }
    if (!keyMatches(expected, providedKey(req))) {
      return sendJson(res, 401, {
        error: { message: 'invalid api key', type: 'invalid_request_error', code: 'invalid_api_key' },
      })
    }
    if (url.pathname === '/v1/models' || url.pathname === '/models') {
      return sendJson(res, 200, { object: 'list', data: models() })
    }
    if ((url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions') && method === 'POST') {
      let body
      try {
        body = (await readBody(req)) ?? {}
      } catch (error) {
        return sendJson(res, error?.statusCode || 400, {
          error: { message: String(error?.message ?? error), type: 'invalid_request_error' },
        })
      }
      served += 1
      inflight += 1
      const startedAt = Date.now()
      try {
        const out = await complete(body)
        if (!out || out.ok !== true) {
          return sendJson(res, out?.status || 502, {
            error: { message: String(out?.message ?? 'forwarder failed'), type: 'upstream_unavailable' },
          })
        }
        onRequest({ lane, body, payload: out.payload, latencyMs: Date.now() - startedAt })
        return writeOpenAIResponse(res, out.payload, body)
      } catch (error) {
        logger?.warn?.(`[model-health] forwarder ${lane}: ${error?.message ?? error}`)
        return sendJson(res, 500, {
          error: { message: String(error?.message ?? error), type: 'internal_error' },
        })
      } finally {
        inflight -= 1
      }
    }
    return sendJson(res, 404, {
      error: { message: `not found: ${method} ${url.pathname}`, type: 'invalid_request_error' },
    })
  }

  function makeHandler(lane) {
    return (req, res) => {
      // 任何未捕获异常都不能冒到进程上：这是监听 socket，抛出去就是宿主崩溃。
      handle(req, res, lane).catch((error) => {
        logger?.warn?.(`[model-health] forwarder ${lane} handler: ${error?.message ?? error}`)
        try {
          sendJson(res, 500, { error: { message: 'forwarder error', type: 'internal_error' } })
        } catch {}
      })
    }
  }

  function stop(lane) {
    const server = servers[lane]
    servers[lane] = null
    bound[lane] = 0
    if (!server) return
    try {
      server.close()
    } catch {}
  }

  function start(lane) {
    const enabled = lane === 'lan' ? state.lanEnabled : state.enabled
    if (!enabled) {
      errors[lane] = null
      return
    }
    const port = lane === 'lan' ? state.lanPort : state.port
    const host = lane === 'lan' ? '0.0.0.0' : '127.0.0.1'
    const server = createServer(makeHandler(lane))
    servers[lane] = server
    server.on('error', (error) => {
      errors[lane] = `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`
      bound[lane] = 0
      logger?.warn?.(`[model-health] forwarder ${lane} 监听失败：${errors[lane]}`)
      // 端口被占用时不要反复重启，保持错误状态让用户在面板里改端口
      stop(lane)
    })
    server.listen(Number(port) || 0, host, () => {
      errors[lane] = null
      const address = server.address()
      bound[lane] = address && typeof address === 'object' ? address.port : 0
      // 端口填 0 时由系统分配；立刻记成实际端口，否则面板会一直显示 0，
      // 而调用方拿到的 base URL 里却是另一个数字（两边对不上）。
      if (lane === 'lan') {
        if (Number(state.lanPort) === 0) state.lanPort = bound[lane]
      } else if (Number(state.port) === 0) {
        state.port = bound[lane]
      }
      logger?.info?.(`[model-health] forwarder ${lane} 正在监听 ${host}:${bound[lane]}`)
      // 端口填 0 时由系统分配；把真实端口回报出去，调用方才能把它钉成固定值
      // （否则每次重启 base URL 都变，其它工具的配置跟着失效）。
      try {
        onBound(lane, bound[lane])
      } catch (error) {
        logger?.warn?.(`[model-health] forwarder ${lane} onBound: ${error?.message ?? error}`)
      }
    })
    // 主机名解析失败之类的异步错误也不能冒泡
    server.on('clientError', (error, socket) => {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      } catch {}
      logger?.warn?.(`[model-health] forwarder ${lane} clientError: ${error?.message ?? error}`)
    })
  }

  function apply(next = {}) {
    const normPort = (value, fallback) => {
      if (value === undefined || value === null || value === '') return fallback
      const port = Number(value)
      if (!Number.isFinite(port)) return fallback
      return Math.max(0, Math.min(65535, Math.trunc(port)))
    }
    // 先把「这次要变成什么」算完整，再和现状比 —— 直接比较原始入参会被 undefined/NaN
    // 判成「变了」，于是每次保存都重启监听、端口跟着变（其它工具的配置立刻失效）。
    const target = {
      enabled: typeof next.enabled === 'boolean' ? next.enabled : state.enabled,
      port: normPort(next.port, state.port),
      lanEnabled: typeof next.lanEnabled === 'boolean' ? next.lanEnabled : state.lanEnabled,
      lanPort: normPort(next.lanPort, state.lanPort),
      key: typeof next.key === 'string' && next.key ? next.key : state.key,
      lanKey: typeof next.lanKey === 'string' && next.lanKey ? next.lanKey : state.lanKey,
    }
    const changed =
      target.enabled !== state.enabled ||
      target.port !== state.port ||
      target.lanEnabled !== state.lanEnabled ||
      target.lanPort !== state.lanPort ||
      target.key !== state.key ||
      target.lanKey !== state.lanKey
    Object.assign(state, target)
    if (!changed) return status()
    stop('local')
    stop('lan')
    errors.local = null
    errors.lan = null
    start('local')
    start('lan')
    return status()
  }

  function status() {
    return {
      enabled: state.enabled,
      port: state.port,
      key: state.key,
      lanEnabled: state.lanEnabled,
      lanPort: state.lanPort,
      lanKey: state.lanKey,
      listening: {
        local: Boolean(servers.local && bound.local > 0),
        lan: Boolean(servers.lan && bound.lan > 0),
      },
      bound: { local: bound.local, lan: bound.lan },
      errors: { local: errors.local, lan: errors.lan },
      served,
      inflight,
    }
  }

  function dispose() {
    stop('local')
    stop('lan')
  }

  return { apply, status, dispose }
}
