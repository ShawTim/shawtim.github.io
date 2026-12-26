---
title: "Stateless Prefix Caching, Quota Control, and Surviving Silent Upstream Drift"
slug: "prefix-caching-quota-control-and-upstream-drift"
date: "2026-12-26"
updated: "2026-12-26"
description: "How gemini-app2api isolated a silent protobuf boolean change, built RAM-only 1014 prefix caching, stopped quota retry storms, and rejected auto-updates."
tags: ["distributed-systems", "caching", "rate-limiting", "llm-gateway", "operations", "nodejs"]
project: "GEMINI APP2API · OPERATIONS"
repo: "https://github.com/ShawTim/gemini-app2api"
order: 3
---

When you build a local LLM gateway against a live upstream service, the hardest failures are rarely syntax bugs. They are silent server-side behavioral shifts that break every explicit model overnight, client SDK retry storms that hammer an exhausted account ten times in five seconds, and architectural pressure to add "convenience" features that quietly wreck your security boundary.

This note walks through four real operational incidents and design decisions from [`gemini-app2api`](https://github.com/ShawTim/gemini-app2api)'s development log (`v1.13` through `v1.21`): the `isTemporaryChat` protobuf incident, RAM-only `1014` prefix-cache continuation, single-flight quota control, and why we refused to build auto-update.

## When One Protobuf Boolean Silently Forced Auto Mode

On December 18, 2026, every explicit model request (`gemini-neon`, `gemini-carbon`, `gemini-helium`) suddenly failed closed with `502 MODEL_DOWNGRADE_REJECTED` (Issues `#54`, `#55`).

Every diagnostic looked clean: `GetUserStatus` confirmed active Google AI Pro entitlements, `CheckModeFeatureQuota` returned zero blocks, and the official mobile client on the exact same account received real Neon responses. Yet `nativeEvidence.observedMode` came back as `6` (`Used auto model selection`) with `downgradeReason: null`.

Rather than relaxing the downgrade check (which would have silently served Auto models to users paying for Neon), we ran a single-variable wire probe stripping fields from `ClientGenerateRequest`. Removing **field `31` (`isTemporaryChat = 1`)** immediately flipped the response back to `mode = 3`, `thinking = 2`, attribution `"Used 4 Neon High model"`, and HTTP `200`. Upstream had silently begun forcing Auto mode whenever `isTemporaryChat` was set *or* the account's Gemini Apps Activity (History) setting was turned off.

The fix lived in one four-line single source of truth in `src/openai-contract.mjs`:

```js src/openai-contract.mjs
// Robin `ClientGenerateRequest` field 31 (`isTemporaryChat = 1`) makes upstream resolve every turn
// as Auto (mode category 6) and ignore the requested mode, so temporary chat is only valid for
// Auto-equivalent requests (omitted/smart-selected mode or mode 6). Explicit modes must persist.
const TEMPORARY_CHAT_MODES = Object.freeze([6]);
export function temporaryChatForMode(modeCategory) {
  return modeCategory === null || modeCategory === undefined || TEMPORARY_CHAT_MODES.includes(modeCategory);
}
```

Accepting that reality required three follow-through invariants instead of hand-waving the privacy tradeoff:

1. **Explicit History visibility & human-only mutation (`db304c7`, `v1.18.0`):** Admin, CLI, Pi, and MCP expose read-only `History OFF` diagnostics plus explicit confirmed toggles (`set_history`). Mutations fail closed with `[HISTORY_CHECK_REQUIRED]` unless the caller provides `confirmed`, `expected_account_epoch`, `expected_server_instance_id`, `expected_history_enabled`, *and* a matching same-epoch read snapshot. These controls are strictly app-only and never model-callable.
2. **Request-triggered auto-delete with zero background daemon (`v1.19.0`):** Retired non-temporary conversations are cleaned up asynchronously on normal request traffic (`autoDeleteConversations: true`), guarded against deleting any conversation ID currently in flight or pinned in the prefix cache, paired with a two-step human-only **Clear ALL Conversations** flow.
3. **The exact inverse lesson on Veo async video (`v1.19.1`):** When we tried moving Veo video generation to `temporaryChat: true` so it would work with History off, Google's async Veo worker stopped writing completed clips into `GetConversationTurn`, stranding every job in infinite `video_pending` polling. Veo had to revert to `temporaryChat: false` with best-effort `DeleteConversation` in `finally`, plus structured `ToolReport` daily-limit decoding (`429 NATIVE_QUOTA_EXHAUSTED`) and monotonic Phase-1 → Poll-1 failover guards so an exhausted AI Plus account fails over cleanly to a healthy AI Pro account without ever double-spawning a clip once generation commits (`generationCommitted: true`).

## RAM-Only `1014` Prefix Caching and the `store: false` Trap

Coding agents resend the entire conversation history (system prompt, tool declarations, prior diffs) on every turn. In `v1.13.0` (`b229d3e`), we implemented a RAM-only continuation cache (`src/gateway/continuation-cache.mjs`) that hashes canonical message prefixes and reuses upstream Robin `1014` conversation handles so follow-up turns transmit only the new delta. In live A/B verification across 12-turn coding loops, delta continuation cut weekly quota consumption by **`~85.7%`**.

One wire-level property makes delta caching safe without introducing amnesia: upstream emits the `1014` handle validation in **Frame 3**, strictly *before* the first text frame (Frames 4–6). If a handle was evicted upstream or became stale, the error arrives before any user-visible byte commits, so `createContinuationTurn()` discards the cursor and falls back seamlessly to a full-prompt replay on the same request.

Field testing across `v1.13` to `v1.20.1` exposed three non-obvious failure modes:

| Failure Mode Found in Production | Symptom | Shipped Invariant |
| :--- | :--- | :--- |
| **`store: false` client default (`#46`–`#48`, `v1.17.1`)** | Codex, Pi, and DSH send `store: false`, causing `0 hits / 0 seeds` even with prefix caching enabled | Decoupled ephemeral RAM cursors from `store: false` (`store: true` still returns `400 UNSUPPORTED_STORE`); added fixed low-cardinality `X-Gemini-Prefix-Cache-Reason` bypass headers (`invalid_request`, `media`, `response_format`, etc.) |
| **Tight grace window & media delta turns (`#61`, `5b1a268`)** | Rapid follow-up turns or delta turns carrying new inline screenshots missed cache and re-uploaded prior turns | Widened post-complete grace to `15 s` and enabled `1014` hits on delta turns carrying new inline images while reusing historical media references |
| **Unbounded TTL expectations (`#66`, `b4d4b53`)** | Operators wanted to tune cursor lifetime without conflating it with conversation deletion | Unified `resolvePrefixCacheTtlEnv()` (`GEMINI_PREFIX_CACHE_IDLE_TTL_MINUTES` default `60`, `MAX_AGE` default `180`, `1–1440 m`, enforcing `idle <= maxAge`) + `retirements: { idle, maxAge, maxTurns }` counters |

Every cursor stays strictly in RAM, isolated by `owner` (API key ID in Gateway, active OAuth account epoch in standalone plugins), and immediately evicted on logout, account switch, or key revocation.

## Stopping Quota Retry Storms and Coalescing Probes

An LLM proxy sitting in front of automated coding agents faces a predictable amplification loop: one profile hits its quota limit, the proxy returns a bare HTTP `429`, and the agent SDK's exponential backoff fires 3 to 5 immediate retries, turning one exhausted turn into a burst of redundant upstream calls and spurious quota probes.

Across Issues `#63`, `#65`, `#70`, `#73`, and `#74`, we eliminated retry storms at four layers:

### 1. Per-(Account, Mode) Cooldowns Without Starving Other Models (#65)

On Antigravity's in-process Direct Bridge (`extensions/mcp/direct-bridge-quota.js`), exhausting `gemini-neon` should not block `gemini-helium` or `gemini-auto`, nor should an unverified fallback overwrite a known reset timestamp:

```js extensions/mcp/direct-bridge-quota.js
function writeCooldown(cooldownKey, { cooldownUntilMs, resetAtIso, verifiedReset }) {
  const existing = cooldowns.get(cooldownKey);
  // Never let an unverified fallback overwrite a still-active verified reset cooldown.
  if (existing && existing.verifiedReset && !verifiedReset && existing.cooldownUntilMs > now()) {
    return existing;
  }
  const next = { cooldownUntilMs, resetAtIso: resetAtIso ?? null, verifiedReset: Boolean(verifiedReset), seq: ++seqCounter };
  cooldowns.set(cooldownKey, next);
  // ... bounded at MAX_COOLDOWN_ENTRIES = 16
}
```

When `NATIVE_QUOTA_EXHAUSTED` hits, `createDirectBridgeQuotaController()` arms a provisional cooldown immediately, fires a single-flight `GetUsageInfo` probe (only if same-frame passive quota metadata wasn't already present), and upgrades the cooldown to the verified reset window, leaving transient `NATIVE_QUOTA_INSUFFICIENT` (downgrade reason `8`) unblocked with `Retry-After: 5`.

### 2. Single-Flight Quota Coalescing and Stale-Rotation Guards (#70)

In Magpie / OpenCode (`ef45d85`, `14ab7cc`), parallel UI status checks and turn dispatches previously triggered duplicate `GetUsageInfo` RPCs. Adding refcounted per-account single-flight coalescing with a 30-second RAM snapshot cache, alongside independent per-waiter `AbortSignal` handling, collapsed concurrent probes into one RPC. Crucially, a monotonic generation counter ensures that if a user rotates from Profile A to Profile B while Profile A's probe is in flight, Profile A's late response can never overwrite Profile B's subscription tier.

### 3. Honest HTTP Retry Signaling & Workspace 403 Guards (#63, #73, #74)

In `be66290` (Issues `#73` & `#74`), we established a strict rule for stateless HTTP error signaling:
- On hard quota exhaustion (`NATIVE_QUOTA_EXHAUSTED`) or exhausted bounded non-transport recovery (`tool_protocol`, `structured_output`, `empty_response`, `provider_soft_error`, `incomplete_response`), emit `X-Should-Retry: false` and `X-Gemini-Provider-Attempts`.
- **Never fabricate a synthetic `Retry-After` header.** Emit `Retry-After` strictly when backed by a mode-matched passive `quotaObservation` or verified `>= 100%` exhausted window; otherwise omit it and let `X-Should-Retry: false` stop the client cleanly.
- On Google Workspace / managed accounts returning HTTP `403` / gRPC `7` (`QUOTA_AUTH_REJECTED`, `#63`), stop triggering futile OAuth token refreshes and surface targeted Workspace guidance instead.

### 4. Lowest-Sufficient-Tier Conservation + 5% Top-Band Quota Routing (`6e6576a`, `5ee6e3b`)

In multi-account pools (`src/gateway/pool.mjs`), naive round-robin wastes scarce Pro/Ultra quota on fast models and drains a nearly-empty account alongside a fresh one. Pool selection runs two ordered passes after sticky session affinity:

1. **Tier conservation:** Models available on lower tiers (`gemini-helium`, `gemini-auto`, Lyria 3.5, standard images) route `free → plus → unknown → pro → ultra` (`lowest_first`); Veo excludes Free and routes `plus → unknown → pro → ultra`.
2. **Quota top-band tie-breaking:** Within the winning tier, `#selectAccount()` computes each account's minimum remaining quota from fresh (`<= 30 min`, pre-`window_refresh`) verified `used`/`remaining` rows (`5ee6e3b` fixed a subtle bug where unverified `percentMeaning` rows were misread as exhausted), keeps every account within `QUOTA_TOP_BAND_PERCENT = 5` percentage points of `maxKnown`, treats unprobed accounts at parity with `maxKnown` so they are never starved, and round-robins across the top band.

## Why We Rejected Auto-Updates (and Kept a 592 KiB Package Cap)

One of the cleanest architectural boundaries in `docs/internal/DEVLOG.md` (December 19, 2026) came from saying **no** to a feature request: *"Can the gateway and MCP panel auto-update or one-click self-update?"*

Self-updating from inside a running gateway or agent plugin requires either spawning shell installers (`child_process`, explicitly banned in `DEFAULT_FORBIDDEN_MODULES`), mounting the host Docker socket, or executing unpinned code pulled from the network. That destroys the exact zero-dependency, auditable trust boundary the project exists to provide.

Instead, `src/gateway/update-check.mjs` draws a strict **notify-only** line shared by the gateway, Admin UI, MCP panel, CLI, and all four plugin hosts:

```js src/gateway/update-check.mjs
// Public metadata only. Never use an account client, follow redirects or execute a release.
async function latest(product, request) {
  const gateway = product === 'gateway';
  const url = gateway
    ? 'https://api.github.com/repos/ShawTim/gemini-app2api/releases/latest'
    : `https://registry.npmjs.org/${packages[product]}/latest`;
  const res = await request(url, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000),
    headers: { accept: 'application/json', 'user-agent': 'gemini-app2api-update-check' },
  });
  // Bounded at 256 KiB, rejects drafts/prereleases, accepts strictly MAJOR.MINOR.PATCH
}
```

- **Zero write/exec path:** Admin Panel only offers copyable `git fetch origin --tags` / `docker pull` commands; the MCP panel's `check_updates` action runs *before* the account action handler so it never touches OAuth state or adds a model-callable tool; plugin hosts check at most once per process per day only when `GEMINI_APP_CHECK_UPDATES=1` is opted in.
- **Guardrails don't bend for new features:** Adding `update-check.mjs` to `pi-gemini-app` pushed the unpacked package close to the `592 KiB` hard ceiling enforced by `scripts/check-pi-package.mjs`. Rather than quietly bumping the limit, we condensed `extensions/pi/README.md` so the package stayed inside the unchanged `592 KiB` cap.

> [!WARNING]
> **Operational lesson:** Every upstream behavioral change, quota limit, or convenience request tempts you to punch a hole in an existing invariant: relaxing downgrade checks, fabricating `Retry-After` numbers, or adding shell execution to a zero-dependency plugin. Every time we kept the invariant intact and solved the root constraint instead, the fix generalized cleanly across all six packages.

*Part of the Gemini App2API engineering series. See also [Building a Zero-Dependency HTTP/2 LLM Gateway and Dual-Transport MCP Server in Native Node.js](/notes/zero-dependency-http2-llm-gateway/) and [Streaming Tool Calls, Mid-Turn Snapshot Revisions, and Four Wire Protocols From One Core](/notes/streaming-tool-calls-and-four-protocol-translation/).*
