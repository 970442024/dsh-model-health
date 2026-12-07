# Changelog

All notable changes to this project are documented here.
The format loosely follows [Keep a Changelog](https://keepachangelog.com/), and the
project adheres to [Semantic Versioning](https://semver.org/).

## [0.2.1] — 2026-12-08

Fixes found by running 0.2.0 on a live host rather than by reading the code.

### Fixed

- **The UI self-check no longer lies about the composer button.** The beacon only
  reported at mount / +3 s / +12 s, so if the plugin activated *before* a session
  was open, it kept saying `dom: false` long after the toggle rendered. A 5-second
  poll now rewrites the beacon whenever the visible state actually changed
  (`seat|mounted|pressed|locked|size`), and each report carries that signature in
  the new `state` field. Costs nothing when nothing changes.
- **Inherited Auto records are bounded.** Child sessions inherit Auto from their
  parent, and every inherited record was persisted forever (101 entries on the
  dev machine after six weeks). Records older than 30 days are dropped on load and
  the table is capped at 300, newest first. Re-enabling Auto in an old session is
  one click.

### Changed

- `plugin.version` in `/v1/status` and `/state` is now read from `PLUGIN_VERSION`
  instead of a second hardcoded string.

## [0.2.0] — 2026-12-08

The release that turns a private deployment helper into a general-purpose plugin.

### Added

- **Named model pools** (`lib/pools.js`). A pool is a name plus `provider/model`
  keys. `session` and `pet` are reserved names; any number of pools can be added.
  Pool fields: `autoMode`, `enforce`, `tierLock`, `restrictWhenEmpty`. Resolution
  order: explicit session binding → longest matching rule → workspace binding →
  default pool. A dedicated pool with nothing selected resolves to an **empty
  set**, never to the whole catalog.
- **Strength ranking** (`lib/rank.js`). Purely local, deterministic scoring from
  catalog metadata (context window, max output, modality, price) plus name/id
  cues and user overrides. Latency only orders models *inside* a tier; it never
  moves a model across one. Free models are capped at `light` unless configured
  otherwise.
- **Integration contract** (`lib/contract.js`, `docs/API.md`). One protocol,
  three transports: in-process `ctx.modelHealth`, HTTP `/api/model-health/v1/*`,
  and an OpenAI-compatible bridge at `/api/model-health/bridge/v1`. The protocol
  is self-describing via `GET /v1/manifest`; `GET /v1/status` reports whether the
  in-process service was actually registered and reads back as the same instance.
- **Network recovery** (`lib/net-probe.js`). When a turn fails because the link
  is down, the plugin waits and probes with a plain TCP connect (zero tokens)
  instead of re-sending into a dead network, then resumes once the link is back.
- **In-conversation switch notice**: a dismissible "switched automatically"
  line above the composer, fed by `/switch-status`.
- **Per-provider probe overrides** (`providers.<id>`): `include`/`exclude`
  regexes, `concurrency`, `gapMs`, `timeoutMs`, `throttleRetries`,
  `throttleBackoffMs`. Slow or serial-only gateways are now configured, not
  special-cased in code.
- Sensitive-information scan (`tools/sensitive-scan.mjs`) and an offline test
  suite (`node --test "test/*.test.mjs"`, 60 checks) that also pins the
  architecture decisions.

### Changed

- The "auto" toggle now lives in `conversation.input.left`, renders with host
  theme variables, collapses to a status dot under 360 px, and locks the native
  model picker only while enabled.
- The model-pool panel was rewritten: search, provider filter, health filter,
  sorting and bulk add/remove apply to the **current filtered result set**.
- Failover no longer reads any other plugin's state file, nor knows any product
  name. Pools are passed in by the host (`deps.poolOf`, `deps.rankOf`) and switch
  notifications go through a single `onSwitch` callback.
- `pick` accepts both `needWindow` and `minWindow`.
- `report` on success only updates measured latency; it never fakes a health
  probe.

### Removed

- Hard-coded vendor model filters and timeouts from the probe path.
- The bundled third-party patch helper. An open-source plugin must not rewrite
  other packages behind the user's back.
- The single-purpose pet pool implementation (the name remains, as a reserved
  pool).

### Fixed

- `parseTarget` keeps a host whose port is present but unusable (`host:0`) and
  falls back to the default port instead of treating the whole string as a
  hostname.
- `probeTcp` honours an already-aborted signal without waiting for a timeout.
- Zero prices are recognised as "free" rather than treated as missing.
- `contract.pick` no longer mistakes a `{ ok: false }` result for a route.
- Latency can no longer demote a model into a lower tier.

## [0.1.x] — earlier

Internal releases: health probing, session-level failover, auto-continue on
`max-tokens` and on error turns, OpenAI-compatible side bridge. Not published.
