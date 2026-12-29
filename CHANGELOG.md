# Changelog

All notable changes to this project are documented here.
The format loosely follows [Keep a Changelog](https://keepachangelog.com/), and the
project adheres to [Semantic Versioning](https://semver.org/).

## [0.3.5] — 2026-12-29

P0 reliability patch for real-world parameter incompatibilities, content rejections,
compaction failures, and switch landing confirmation.

### Added

- **Parameter compatibility** (`lib/param-compat.js`): learns per-route `maxTokensCap`
  and `dropTemperature` from real upstream errors (`max_tokens 不能超过 N`,
  `MaxTokens invalid, should be in [1, N]`, `Temperature invalid, only 1 is allowed`)
  and retries the same model with the corrected request shape without consuming the
  switch budget. `maxTokens` is written explicitly when the cap is learned so adapter
  defaults (e.g. 128000) cannot reintroduce the failure.
- **Distinct failure classes**: `PARAM_INVALID`, `CONTENT_REJECTED`, and
  `COMPACTION_FAILED`; content rejection no longer cools or switches models, and
  auto-continue blocks it explicitly instead of burning the continuation budget.
- **Compaction-failure fallback**: `MODEL_SWITCH_COMPACTION_FAILED` is no longer
  aliased to `CONTEXT_WINDOW_EXCEEDED`; the failed target is cooled, marked unlanded,
  and replaced with a candidate that fits the current context window.
- **Switch landing confirmation**: `switched` and `landed` are separate counters;
  `landed` increments only when `session/event` reports an `assistant/message` from
  the pending target. Unlanded switches are counted in `switchFailed` and fed back
  into candidate cooldown/health state.
- **Regression coverage**: `test/param-compat.test.mjs` (13 tests) for parameter
  parsing/application, content blocking, compaction fallback, landed confirmation,
  target failure feedback, and auto-continue budget behavior.

### Changed

- Auto-continue blocks content-rejected, parameter-invalid, and generic
  `INVALID_REQUEST` error turns without consuming recoverable budget; per-turn hard
  limits and user-supersede protection remain unchanged.
- Stream/prepare retry requests now apply learned parameter overrides as well.

## [0.3.4-local.1] — 2026-12-28

Local patch for the model pool editor and one availability source of truth.

### Added

- **Unified health engine** (`lib/engine.js`, `lib/health-policy.js`): one conservative
  decision for dispatch, HTTP `/v1`, the in-process contract, the bridge, failover and the
  panel. A model is usable only with a fresh, strictly successful probe and every
  prerequisite met; provider facts fail closed (`provider-unknown`).
- **Named-pool member actions**: `POST /pools` (also `/v1/pools` and contract `setPool`)
  now applies `{ name, action, keys }` for `add` / `remove` / `pause` / `resume` / `retry`.
  Automatic pauses keep the member in place; manual pauses survive automatic recovery.
- **Pool UI helpers** (`lib/pool-ui.js`): snapshot counters, strict row classification,
  batch plans and honest outcome notices shared by `client.js`.
- **Pool editor upgrades**: multi-select add and remove for named pools, per-provider
  batch on/off and optimistic switches in the health panel, authoritative snapshots
  (`rows` / `candidates` / `counts`) returned by every pool mutation.

### Changed

- Pool snapshots carry retained `rows` (pauses included), addable `candidates` and
  `counts`; unavailable results (`error` / `invalid` / `throttled` / `timeout`) auto-close
  the model while `unknown` leaves the gate untouched.
- `/toggle` batch returns the updated default-pool snapshot and broadcasts visibility
  changes immediately for explicit user actions.

## [0.3.4] — 2026-12-09

A real incident: a network outage, a generic “continue” nudge, two failed switches, and a
final landing on a 256K-window *free* model while the session already held 240K tokens.
The context-compaction plugin then injected its “compressible ranges” hint, and the weak
model treated that system hint as the task. Four independent fixes, each switchable.

### Added

- **Task anchor in the resumed turn** (`autoContinue.anchor`, default on). The injected
  message now names *the user's last instruction* and *the last action before the break*
  (tool call + result), so the model does not have to infer the goal from raw context.
  Seeded from `session.snapshotEvents()` on cold start, so a plugin restart does not lose it.
- **Compaction isolation** (`autoContinue.isolation`, default on). The message states that
  compression / summarisation / “compressible ranges” hints are context management, not a
  user task.
- **Window floor for switching** (`failover.windowHeadroomTokens`, default 32768). A
  candidate must fit *current context + headroom*; known-too-small candidates are dropped, and
  candidates without a known window are verified once via `resolveModelInfo` before landing
  (`failover.maxWindowChecks`, default 3).
- **Paid-first switching** (`failover.preferPaidModels`, default on). When the current model
  is not free, free candidates are only used if nothing else is left — and that is recorded
  as `stats.degradedPicks`.

### Changed

- **A downgrade no longer refills the continuation budget** (`autoContinue.resetOnDowngrade`,
  default `false` = new behaviour). Previously every `model/selection` change reset the chain
  counter, so “flagship rate-limited → free small model” could continue forever, switching
  down and extending each time. Downgrade is judged from local facts only: window too tight
  (`window-tight`), window shrunk by >15% (`window-shrink`), lower strength tier (`rank-drop`),
  free replacing paid (`free-model`). Unknown information keeps the old behaviour.

### Observability

- New stats: `windowFiltered`, `windowChecked`, `windowGap`, `paidPreferred`,
  `degradedPicks` (failover) and `downgrades`, `upgraded`, `anchorSeeded`, `anchored`
  (auto-continue). `recent` now records `downgrade-keep-budget`.
- New read-only view: `failover.infoOf(provider, model)`, `failover.pickRoute(current, opts)`,
  `autoContinue.anchorOf(sessionId)`.
- Regression suite: `test/continuity.test.mjs` (22 offline cases).

### Fixed

- **The Auto menu is rendered into a portal.** It used to be a child of the composer card,
  and that card carries `backdrop-filter` (which makes it the containing block of
  `position: fixed`) plus `overflow: hidden` (which clips descendants). The menu was therefore
  offset away from the button and cut off at the window edge. It now mounts under
  `document.body` with the theme variables copied over, is measured and clamped inside the
  viewport, flips below the button when there is no room above, and the outside-click check
  keeps treating menu clicks as inside.
- **The read-only pick probe**: `GET /api/model-health/probe/pick` replays the window floor
  against the real catalog without touching counters or config.

## [0.3.3] — 2026-12-08

The Auto switch could not be operated. Two independent causes, both fixed.

### Fixed

- **The switch is now a switch.** The “auto switching in this session” row in the Auto
  menu used to be a line of text (`已关闭`) with no control affordance — it *was*
  clickable, nothing said so. It now renders a real on/off switch, carries a hint, and
  reports `role="switch"`.
- **A forced session no longer claims to be off.** When a managed pool forces Auto, the
  row said `已关闭` while being disabled, which reads as a bug. It now says `强制自动` and
  explains which two pool switches cause it.
- **`pet` was being treated as “forced”.** `0.3.2` made `/pet-scope` report `pet: true`
  for the default pool (a compatibility field for older external clients), and the client
  OR-ed it into `forced`. Result: *every* session looked managed, so the Auto switch was
  permanently disabled and the host model picker stayed locked. The client now decides on
  `forced` only.
- **The default pool no longer forces Auto or locks the picker.** The shipped default had
  carried `autoMode` / `enforce` = `true` since before pools were user-configurable. Both
  are reset to `false` **once** (`state.poolFlagsVersion`); after that the switches are the
  user's to set and are never overridden again.



One pool instead of two: the default pool *is* “all available models”, and the legacy
`pet` pool is gone.

### Changed

- **The default pool is now the only built-in pool.** It is listed first in the editor,
  opens by default, and has no membership list: every available model is switched on and
  each row has an on/off switch. Turning a model off uses the existing model switch
  (`POST /toggle`), which keeps it out of the picker *and* out of automatic switching.
  The switch accepts `{ keys: [...] }` so a filtered batch is one request, not hundreds.
- **`pet` is removed.** `state.pools.pet` is dropped on load (it was a subset of “all
  available models”, so nothing becomes unreachable), and it is no longer recreated.
  `GET /pet` keeps its response shape and now reports the default pool.
- **Every pool starts as a preference pool.** `autoMode` / `enforce` / `restrictWhenEmpty`
  default to `false` for all pools, including the default one. Turning a pool into a
  dedicated one is an explicit choice, never inferred from its name.
- Health failures no longer delete models from a pool. Availability already follows the
  health record; failures are recorded in `state.watch` for the panel's explanation and
  cleared automatically when the model recovers.

## [0.3.1] — 2026-12-08

Two things the panel was missing: pools you can throw away, and capabilities you can turn off.

### Added

- **Delete a pool.** `POST /pools { name, delete: true }` (also `/v1/pools` and
  in-process `setPool({ delete: true })`). Reserved pools (`pet`, the internal `session`
  default) are refused, the pool's selection is dropped and any session bound to it is
  unbound. The editor got a **Delete** button with a confirmation prompt.
- **Create persists immediately.** A new, still-empty pool used to exist only as a local
  tab; it is now written to `state.json` on creation, so it survives a restart.
- **Feature switches.** `GET/POST /api/model-health/prefs` (and `/v1/prefs`,
  in-process `prefs()` / `setPrefs()`) with three independent toggles, persisted in
  `state.prefs`:
  - `failover` — automatic model switching,
  - `autoContinue` — continue after a truncated or interrupted turn,
  - `healthScan` — the 6-hourly full probe.
  The panel renders them in a new “Feature switches” card. Flipping one **never** calls
  `settings.update` (that hot-reloads the plugin graph and kills in-flight sessions);
  the old `/failover` and `/auto-continue` endpoints now write the same prefs so the two
  cannot disagree after a restart.

### Changed

- **The default pool means every available model.** The internal `session` pool is no
  longer surfaced as a pool: `switch-status` and `pet-scope` report `null`, the Auto menu
  says “All available models”, and the editor no longer offers it as something to restrict.
  Restriction is opt-in by creating a pool.

## [0.3.0] — 2026-12-08

Turned the plugin into something other tools can actually consume, and gave each session
its own model pool without touching config.

### Added

- **Pick a pool from the composer.** Clicking the “Auto” button now opens a menu with the
  auto switch plus **every model pool**; choosing one binds *that session* to the pool and
  turns Auto on. “Follow default” clears the binding. `GET /switch-status` gained a `bound`
  field so the menu shows the explicit binding, not the resolved one.
- **Attached clients are visible.** `attach()` / `x-mh-client` / `?client=` / bridge traffic
  are recorded in `state.consumers` (30-day TTL, 200 rows, 30-second merged writes) and shown
  in the new “Attached clients” card and `GET/POST /v1/consumers`. Requests that do not
  identify themselves are grouped as `anonymous-http` instead of pretending the list is empty.
- **Local forwarder on its own port** (`lib/forwarder.js`): `/v1/models`,
  `/v1/chat/completions`, `/health`, Bearer **or** `x-api-key`, SSE when `stream: true`,
  optional LAN relay with a separate key, `port: 0` pinned to the real port on first bind.
  Config lives at `GET/POST /api/model-health/bridge/config`; the panel shows the listen
  address, port, base URL, masked key (show/copy/regenerate), a copy-ready `curl` sample and
  the LAN warning.
- **`docs/INTEGRATION.md`** — how to attach (code or prompt), what each channel does and does
  not do, and whether attaching implies automatic switching (it does not; see its §6).

### Changed

- Pool names accept any language (`可用中文`), 1–32 code points, still rejecting leading
  symbols, spaces and emoji so names stay unambiguous in URLs and files.
- `/v1/models` and `/v1/ranking` annotate rows with `?pool=` without dropping any, so a client
  can tell “in my pool” from “available”; filtering happens in `pick` and `healthy=1`.
- The mounted `/api/model-health/bridge/v1` and the standalone forwarder share one
  `bridgeAnswer` + `writeOpenAIResponse`, so they cannot drift apart.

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
