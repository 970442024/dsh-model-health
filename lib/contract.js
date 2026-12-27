/**
 * The integration contract exposed to other plugins and to autonomous agents.
 *
 * Two transports, one semantics:
 *   - in-process: `ctx.provide('modelHealth', api)` (see index.js)
 *   - HTTP:       `/api/model-health/v1/*` (same values, JSON over loopback)
 *
 * Everything a consumer needs is described by `manifest()`, which is also served
 * at `GET /api/model-health/v1/manifest`. The point is that another agent can
 * discover the protocol at runtime instead of reading our source.
 *
 * Rules that keep this contract honest:
 *   - every method returns plain JSON-serialisable data,
 *   - failures are reported as `{ ok: false, error }`, never thrown at the caller,
 *   - no method writes host settings (detection must never trigger hot reloads),
 *   - `route` is always `{ provider, model }` with non-empty strings.
 */

export const PROTOCOL = 'dsh.model-health/1'
export const CONTRACT_VERSION = 1

export const EVENT_NAMES = Object.freeze([
  'switch', // a request was routed to another model
  'health', // a model's health state changed
  'pool', // a pool was edited
  'cooldown', // a route entered / left cooldown
  'prefs', // a feature switch was flipped
])

export function normalizeRoute(input) {
  if (!input || typeof input !== 'object') return undefined
  const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (!provider || !model) return undefined
  return { provider, model }
}

export function routeFromKey(key) {
  const text = String(key ?? '')
  const cut = text.indexOf('/')
  if (cut <= 0 || cut === text.length - 1) return undefined
  return { provider: text.slice(0, cut), model: text.slice(cut + 1) }
}

function fail(error) {
  return { ok: false, error: String(error?.message ?? error ?? 'unknown error') }
}

function guard(fn, fallback) {
  return (...args) => {
    try {
      const out = fn(...args)
      if (out && typeof out.then === 'function') {
        return out.catch((error) => (fallback !== undefined ? fallback : fail(error)))
      }
      return out
    } catch (error) {
      return fallback !== undefined ? fallback : fail(error)
    }
  }
}

/** Human and machine readable description of the protocol. */
export function buildManifest(options = {}) {
  const base = '/api/model-health/v1'
  return {
    protocol: PROTOCOL,
    contractVersion: CONTRACT_VERSION,
    plugin: {
      name: 'dsh-model-health',
      version: options.version ?? '0.0.0',
    },
    summary:
      'Health-checked model routing for DSH: probe every configured provider/model, rank by strength, ' +
      'fail over inside a user-defined pool, auto-continue interrupted turns, and expose the same ' +
      'capabilities to other plugins through one protocol.',
    transports: {
      inProcess: { service: 'modelHealth', how: "ctx.get('modelHealth') or inject: ['modelHealth']" },
      http: { base, auth: 'loopback only unless bridge.token is configured' },
      openai: {
        base: '/api/model-health/bridge/v1',
        chatCompletions: '/api/model-health/bridge/v1/chat/completions',
        models: '/api/model-health/bridge/v1/models',
        note: 'OpenAI-compatible. Point any SDK baseURL here to inherit automatic failover.',
      },
    },
    endpoints: [
      { method: 'GET', path: `${base}/manifest`, purpose: 'this document' },
      { method: 'GET', path: `${base}/status`, purpose: 'probe progress, counts, failover stats, cooldowns' },
      { method: 'GET', path: `${base}/models?pool=&healthy=1`, purpose: 'models with health + rank + tier' },
      { method: 'GET', path: `${base}/ranking?pool=`, purpose: 'models ordered strongest -> weakest' },
      { method: 'POST', path: `${base}/pick`, purpose: 'choose a healthy target model', body: '{ provider?, model?, needWindow?, pool?, tierLock?, exclude? }' },
      { method: 'POST', path: `${base}/report`, purpose: 'report a real call outcome', body: '{ provider, model, ok, code?, message?, latencyMs? }' },
      { method: 'GET', path: `${base}/pools`, purpose: 'all pools with per-model state' },
      { method: 'POST', path: `${base}/pools`, purpose: 'create/update/delete a pool', body: '{ name, models?, autoMode?, tierLock?, restrictWhenEmpty?, order?, delete? }' },
      { method: 'POST', path: `${base}/bind`, purpose: 'bind a session to a pool', body: '{ sessionId, pool }' },
      { method: 'GET', path: `${base}/health?provider=&model=`, purpose: 'one model reachable/usable state' },
      { method: 'GET', path: `${base}/consumers`, purpose: 'which plugins/apps/bridges are attached, and when they were last seen' },
      { method: 'POST', path: `${base}/consumers`, purpose: 'register a consumer identity', body: '{ id, kind?, label?, pool? }' },
      {
        method: 'GET|POST',
        path: `${base}/prefs`,
        purpose: 'plugin feature switches (persisted, no host settings writes)',
        body: '{ failover?, autoContinue?, healthScan? }',
      },
    ],
    events: EVENT_NAMES,
    tiers: ['unknown', 'weak', 'light', 'standard', 'good', 'strong'],
    guarantees: {
      noSettingsWritesDuringProbe: true,
      loopbackOnlyByDefault: true,
      stableRouteShape: '{ provider: string, model: string }',
    },
  }
}

/**
 * @param {object} deps host callbacks; each is optional so partial hosts degrade
 *   to `{ ok:false }` instead of throwing.
 */
export function createContract(deps = {}) {
  const call = (name, args, fallback) => {
    const fn = deps[name]
    if (typeof fn !== 'function') return fallback !== undefined ? fallback : { ok: false, error: `host does not implement ${name}` }
    return fn(...args)
  }
  const guarded = (name, impl) => guard((...args) => impl(...args))

  const api = {
    protocol: PROTOCOL,
    contractVersion: CONTRACT_VERSION,

    manifest: () => buildManifest({ version: deps.version }),

    status: guarded('status', () => call('status', [])),

    models: guarded('models', (options = {}) => call('models', [options], { ok: true, models: [] })),

    ranking: guarded('ranking', (options = {}) => call('ranking', [options], { ok: true, models: [] })),

    pick: guarded('pick', async (input = {}) => {
      if (input && typeof input !== 'object') return { ok: false, error: 'pick expects an object' }
      const route = input.provider || input.model ? normalizeRoute(input) : undefined
      if (input.provider || input.model) {
        if (!route) return { ok: false, error: 'route needs both provider and model' }
      }
      const out = await call('pick', [{ ...input, current: route }], undefined)
      // `call` returns `{ ok:false }` when the host has no implementation; do not
      // mistake that for a chosen route (a route-shaped error object is a trap).
      if (!out || out.ok === false) return out?.ok === false ? out : { ok: false, error: 'no model matched the request' }
      if (typeof out.provider === 'string' && typeof out.model === 'string') {
        return { ok: true, route: { provider: out.provider, model: out.model } }
      }
      return { ok: true, route: out }
    }),

    report: guarded('report', async (input = {}) => {
      const route = normalizeRoute(input) ?? routeFromKey(input.key)
      if (!route) return { ok: false, error: 'report needs { provider, model } or { key }' }
      const ok = input.ok !== false
      return ok
        ? await call('reportSuccess', [{ ...route, latencyMs: Number(input.latencyMs) || undefined }], { ok: true })
        : await call('reportFailure', [{ ...route, code: input.code, message: input.message }], { ok: true })
    }),

    health: guarded('health', (input = {}) => {
      const route = normalizeRoute(input) ?? routeFromKey(input.key)
      if (!route) return { ok: false, error: 'health needs { provider, model }' }
      // `pool` is optional: it asks for the decision inside that named pool.
      const request = typeof input.pool === 'string' && input.pool ? { ...route, pool: input.pool } : route
      return call('health', [request], { ok: true, state: 'unknown' })
    }),

    pools: guarded('pools', () => call('pools', [], { ok: true, pools: [] })),

    setPool: guarded('setPool', (input = {}) => {
      if (!input || typeof input !== 'object' || typeof input.name !== 'string') {
        return { ok: false, error: 'setPool needs { name }' }
      }
      return call('setPool', [input], { ok: false, error: 'host does not implement setPool' })
    }),

    bindSession: guarded('bindSession', (input = {}) => {
      if (!input || typeof input.sessionId !== 'string') return { ok: false, error: 'bindSession needs { sessionId }' }
      return call('bindSession', [input], { ok: false, error: 'host does not implement bindSession' })
    }),

    cooldowns: guarded('cooldowns', () => call('cooldowns', [], { ok: true, cooldowns: [] })),

    bridge: guarded('bridge', () => call('bridge', [], { ok: true, enabled: false })),

    consumers: guarded('consumers', () =>
      call('consumers', [], { ok: true, consumers: [], summary: { total: 0, active: 0, lastAt: 0 } }),
    ),

    prefs: guarded('prefs', () => call('prefs', [], { ok: true, prefs: {} })),

    /**
     * Runtime feature switches: `{ failover?, autoContinue?, healthScan? }`.
     * Persisted by the plugin itself; never writes host settings (no hot reload).
     */
    setPrefs: guarded('setPrefs', (input = {}) => {
      if (!input || typeof input !== 'object') return { ok: false, error: 'setPrefs expects an object' }
      return call('setPrefs', [input], { ok: false, error: 'host does not implement setPrefs' })
    }),

    /**
     * Declare "I am attached". Call it once in your plugin's `apply()`; without it the panel
     * cannot tell which plugin is using the service, only that *something* is.
     */
    attach: guarded('attach', (input = {}) => {
      if (!input || typeof input.id !== 'string' || !input.id.trim()) return { ok: false, error: 'attach needs { id }' }
      return call('attach', [input], { ok: false, error: 'host does not implement attach' })
    }),

    on: (event, listener) => {
      if (!EVENT_NAMES.includes(event)) return () => {}
      if (typeof deps.subscribe !== 'function') return () => {}
      try {
        return deps.subscribe(event, listener) ?? (() => {})
      } catch {
        return () => {}
      }
    },
  }

  return api
}
