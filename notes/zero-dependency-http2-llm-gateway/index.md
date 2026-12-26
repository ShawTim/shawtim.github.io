---
title: "Building a Zero-Dependency HTTP/2 LLM Gateway and Dual-Transport MCP Server in Native Node.js"
slug: "zero-dependency-http2-llm-gateway"
date: "2026-12-08"
updated: "2026-12-26"
description: "Why gemini-app2api uses zero runtime deps (node:http2, node:crypto), pre-output failover, PID+inode OAuth locks, and 5 in-process npm packages."
tags: ["nodejs", "http2", "mcp", "llm-gateway", "zero-deps", "architecture"]
project: "GEMINI APP2API · ARCHITECTURE"
repo: "https://github.com/ShawTim/gemini-app2api"
order: 1
---

Most local LLM gateways begin as an Express app wrapped around Axios and a client SDK that drags in 300 transitive packages. That breaks down the moment you embed the same transport inside five coding-agent plugins, debug why a 90-second reasoning turn died with a silent socket hang-up, or explain why a local HTTP proxy needs a C++ addon rebuild after a Node upgrade.

[`gemini-app2api`](https://github.com/ShawTim/gemini-app2api) bridges coding agents (Codex, Claude Code, OpenCode, Pi, OpenClaw, Cursor) to OpenAI (`/v1/chat/completions`, `/v1/responses`), Anthropic (`/v1/messages`), Gemini (`/v1beta/models/*`), and dual-transport MCP (`POST /mcp` and local stdio) with **zero runtime dependencies** on Node.js `>=22.0.0`. Across the gateway and five standalone in-process npm packages (verified by `163` `node:test` and Playwright suites), every production package ships with `0` runtime deps. As of December 2026, the repo has `592` GitHub stars and `54,036` cumulative npm downloads, with **99% coming from the five in-process, zero-daemon packages**.

## Why Zero Runtime Dependencies on Node.js 22

What broke third-party HTTP stacks was not bundle size; it was **lost transport observability**. Reasoning turns sit silent on the wire for 30 to 120 seconds before emitting text. High-level HTTP clients collapse distinct failure modes (a stalled TLS/HTTP2 handshake, a peer `GOAWAY`, a stream `RST_STREAM`, and a NAT idle drop) into generic `fetch failed` errors. Inside coding-agent plugins, transitive dependencies also create supply-chain risk and version conflicts with the host runtime.

Node.js 22 already ships every primitive an HTTP/2 gateway needs:

| Concern | Typical Node Stack | `gemini-app2api` Native Primitive |
| :--- | :--- | :--- |
| Upstream transport | `axios`, `@grpc/grpc-js`, `undici` | `node:http2` + `node:net` + `node:tls` |
| Wire framing & gzip | `protobufjs`, `pako` | Hand-written protobuf codec (`native-wire/protobuf.mjs`) + `node:zlib` |
| HTTP server & routing | `express`, `fastify`, `cors` | `node:http` + `URL` + explicit route dispatch |
| Crypto & key vault | `bcrypt`, `jsonwebtoken`, `uuid` | `node:crypto` (`scrypt`, `sha256`, `timingSafeEqual`, `randomUUID`) |
| MCP stdio & HTTP | `@modelcontextprotocol/sdk` | Shared JSON-RPC 2.0 core (`src/gateway/mcp-core.mjs`) |
| Test runner | `jest`, `vitest` | `node:test` (`163` suites with Playwright for admin UI) |

Owning the `node:http2` session directly in `src/gateway/native-transport.mjs` gave us three behaviors wrapper libraries obscure:

1. **Separate handshake deadline vs. generation budget:** A dead proxy should fail in `10 s` (`DEFAULT_HTTP2_CONNECT_TIMEOUT_MS = 10_000`), not wait out the `180 s` generation timeout. `connectTimer` arms on session open and clears immediately on `remoteSettings`.
2. **Idle-gated, self-rescheduling HTTP/2 `PING` keepalive:** NAT routers drop silent TCP flows during long thinking phases. A naive `setInterval` either spams `PING`s during active streaming (risking upstream `too_many_pings`) or drifts up to `2×` after mid-interval `DATA` chunks. `armPingTimer` tracks `lastApplicationInboundAt` (excluding `PING` ACKs from application liveness) and pings only after `15 s` of real silence (`DEFAULT_HTTP2_PING_INTERVAL_MS`).
3. **Clean `GOAWAY` vs. `RST_STREAM` attribution:** When a peer closes an HTTP/2 session, Node's `socketOnClose()` locally closes unfinished streams with synthetic `NGHTTP2_CANCEL` (`8`). Listening on `client.on('goaway', ...)` and prepending `socket.prependOnceListener('end' | 'close', ...)` captures `request.rstCode` *before* Node fabricates local cancellation.

```js src/gateway/native-transport.mjs
// Node v22 defaults Happy Eyeballs per-family attempt timeout to 250ms, which aborts
// IPv4 connects over high-RTT VPN tunnels when IPv6 returns immediate EHOSTUNREACH.
export function ensureConnectAttemptTimeout(minMs = MIN_CONNECT_ATTEMPT_TIMEOUT_MS) {
  if (
    typeof net.getDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    net.getDefaultAutoSelectFamilyAttemptTimeout() < minMs
  ) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(minMs);
  }
}
```

> [!NOTE]
> **Honest tradeoffs:** We maintain a ~200-line protobuf codec (`native-wire/protobuf.mjs`), 5-byte gRPC frame assembly (`buildTurnWire` / `buildGzipTurnWire` with level-1 gzip `>= 1024` B), and an NDJSON stdio parser. For 50 OAuth providers, zero deps would be dogmatism; for one wire protocol embedded in six packages, owning every byte pays back weekly.

## Pre-Output Failover vs. Mid-Stream Fail-Closed

A naive retry loop wraps `provider.runTurn()` in a `try/catch` and fails over on any `503`, `429`, or `RST_STREAM`. In streaming mode, that causes silent corruption: Upstream A streams 140 tokens of a patch or half a tool call, resets mid-stream, and the router transparently retries on Upstream B, **splicing Upstream B's fresh preamble onto Upstream A's half-written output**.

`src/gateway/response-delivery.mjs` and `src/gateway/pool.mjs` enforce a strict invariant: **failover is legal only while zero user-visible output has been committed to the wire; once committed, the stream fails closed**.

`createResponseDelivery` tracks a monotonic wire lifecycle (`pending` -> `comments_only` -> `events_started` -> `settled`) paired with a **`2,048`-byte prefix hold (`PREFIX_BYTES = 2048`)**:

- Below `2,048` bytes (with no reasoning delta or tool call emitted), SSE headers and text stay buffered. If upstream fails here, `delivery.discard()` drops the uncommitted fragment and `planRetry()` retries cleanly on another account with zero splicing.
- If the model thinks silently for `45 s` (`keepaliveHeadersDelayMs = 45000`), waiting longer risks tripping client `headersTimeout` (`300 s` in OpenAI SDK / `undici`). `flushKeepaliveHeaders()` flushes HTTP `200` headers plus a comment-only `: keepalive\n\n` frame, advancing `wirePhase` to `comments_only` and stripping tentative failover headers. Because zero `data:` events have flushed, **comment-only keepalives leave retries unlocked**.
- Once text crosses `2,048` bytes (or any `reasoning_content` or `tool_call` arrives), `wirePhase` becomes `events_started`. `attemptDisposition()` sets `replayBlocked = true`, and `planRetry()` stops all further attempts.

```js src/gateway/response-delivery.mjs
function attemptDisposition(error) {
  const replayBlocked =
    (res.headersSent === true && wirePhase !== 'comments_only') ||
    wirePhase === 'events_started' ||
    wirePhase === 'settled' ||
    publishedBytes > 0 || publishedThoughtBytes > 0 || calls.length > 0 ||
    res.destroyed === true;
  const shortOutput =
    !replayBlocked && !error?.unverifiedOutput && !error?.postOutputIdleStall &&
    bytes > 0 && bytes < PREFIX_BYTES;
  return { replayBlocked, shortOutput };
}
```

```js src/gateway/pool.mjs
export function planRetry(failure, ledger, policy, availability) {
  const { error } = failure;
  if (
    error?.responseStarted === true ||
    error?.generationCommitted === true ||
    isUnsupportedNativeToolError(error)
  ) {
    return { action: 'stop' };
  }
  // ... bounded cross-account failover, downgrade backoff, or single same-account recovery
}
```

Once a turn fails, downstream behavior follows `docs/COMPLETION_CONTRACT.md`:

| Wire State at Failure | Retries Allowed? | Downstream Signal |
| :--- | :--- | :--- |
| `pending` (`0` B or `< 2,048` B held fragment) | Yes (bounded) | Clean HTTP `4xx`/`5xx` JSON if all attempts exhaust |
| `comments_only` (`: keepalive` only, `0` data events) | Yes (`wirePhase` never rewinds) | SSE `error` (Chat) or `response.failed` with `client_action: "stop_turn"` (Responses) |
| `events_started` (text or tool call flushed) | **No** (`replayBlocked = true`) | Terminal `incomplete: true` + `incomplete_details.code` (never spliced) |

> [!IMPORTANT]
> **Why `response.completed` carries `incomplete: true` after usable text flushes:** Agents like Codex re-issue the full prompt on `response.incomplete` even after 5 KB of valid text rendered, while strict proxies treat non-null `response.error` on `response.completed` as a transport failure and loop. Ending on `response.completed` with `incomplete: true`, `incomplete_details`, and `response.error: null` preserves interruption visibility without triggering duplicate turns.

## Multi-Account OAuth Pooling and PID + Inode Locking

When a user runs `mcp-gemini-app`, `gemini-app-cli`, and two IDE agents concurrently against one OAuth credential file, access tokens expire on the same minute boundary. Two processes detect expiry, refresh concurrently, and race to write `auth.json`.

Naive `fs.writeFileSync` truncates JSON. Even atomic write-and-rename (`write(tmp)` -> `rename(tmp, authPath)`) fails a harder race:

1. Process A reads `auth.json` and starts a network refresh (800 ms).
2. Mid-refresh, the user runs `logout` (`unlink(auth.json)`) or signs into another profile (`rename(newTmp, auth.json)`, producing a **new inode**).
3. Process A's refresh finishes and renames over `auth.json`, **resurrecting a logged-out session or clobbering the new account**.

`extensions/mcp/auth-store.js` closes both races with two primitives:

1. **Exclusive lockfile + serialized dead-lock reclamation (`withAuthFileLock`):** Lock creation uses `fs.openSync(lockPath, 'wx', 0o600)` containing `${process.pid}:${randomHex}` and records `lockStat = fs.fstatSync(lockFd)`. Unlock calls `unlinkIfSameInode(lockPath, lockStat)` comparing `(dev, ino)` so a slow holder never deletes another process's lock. Past `LOCK_STALE_MS`, `tryReclaimDeadLock` acquires an exclusive `.lock.reclaim` mutex (`'wx'`), checks `isPidAlive(holderPid)`, and unlinks the dead lock only if its `(dev, ino)` still matches.
2. **Inode-pinned CAS write-back (`updatePinnedCredentialInPlace`):** Before the network refresh, the caller opens `pinnedFd` and snapshots `pinnedStat`. After refresh, under the lock, it verifies `lstatSync(authPath)` still resolves to `(pinnedStat.dev, pinnedStat.ino)` *and* the stored refresh token still matches `expectedRefresh`, then writes and `ftruncateSync`s strictly through `pinnedFd`:

```js extensions/mcp/auth-store.js
export function updatePinnedCredentialInPlace(
  authPath, pinnedFd, pinnedStat, expectedRefresh, buildNext,
  { expectedOwner = MCP_AUTH_OWNER } = {},
) {
  let currentPathStat;
  try {
    currentPathStat = fs.lstatSync(authPath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw Object.assign(new Error('Signed out during refresh'), { code: 'OAUTH_LOGGED_OUT' });
    throw err;
  }
  if (!currentPathStat.isFile() || currentPathStat.dev !== pinnedStat.dev || currentPathStat.ino !== pinnedStat.ino) {
    throw Object.assign(new Error('Credential replaced during refresh'), { code: 'OAUTH_ACCOUNT_CHANGED' });
  }
  // Re-read pinnedFd, verify owner & expectedRefresh, then writeSync + ftruncateSync + fsyncSync
}
```

The multi-account daemon enforces a distinct boundary (`docs/LOCKS_AND_LIMITS.md`): OS kernel directory locks (Linux `flock`, macOS `perl` flock, Windows NTFS `UV_FS_O_EXLOCK`) that **fail closed with `STATE_LOCK_UNAVAILABLE`** rather than degrading to PID-only locks across two daemons.

Above storage, `src/gateway/pool.mjs` schedules accounts with four invariants:
- **Per-account cap:** `available()` limits each account to `inFlight < 2`.
- **Sticky affinity:** `#selectAccount()` honors `preferredAccountId` (lease / prefix-cache cursor) and `fallbackPreferredAccountId` before round-robin unless avoided after a failure.
- **Tier conservation & quota top-band:** Lower-tier models (`gemini-helium`, `gemini-auto`) default to `preferTierOrder = "lowest_first"` so Free/Plus absorbs routine traffic while Pro/Ultra stays reserved. Within a tier, `#selectAccount()` keeps accounts within `QUOTA_TOP_BAND_PERCENT = 5` points of the freshest official remaining-quota snapshot (`<= 30 min` old).
- **Fail-closed plan gating:** If all ready accounts are confirmed Free and a paid model is requested, `planRequiredFault()` returns HTTP `400` (`MODEL_REQUIRES_PAID_PLAN`) immediately instead of burning retries.

## Canonical Protocol Translation and Dual-Transport MCP

Serving OpenAI Chat, OpenAI Responses, Anthropic Messages (`/v1/messages` + `count_tokens`), Google Gemini (`/v1beta/models/*`), and MCP risks N×M protocol drift. Every HTTP ingress in `gemini-app2api` normalizes into one canonical shape via `normalizeChatRequest()` and runs through `createChatExecutor().execute()`; only the parser and delivery adapter vary per wire format.

Three shared components carry the protocol weight:

- **Bounded prompt-tool compiler (`src/prompt-tool-schema.mjs`):** Validates up to `256` tools per turn by default (`512` max), capped at `512 KiB` total declarations, `16,384` schema nodes, recursion depth `16`, and `32` emitted tool calls per turn.
- **Parallel multimodal upload pool (`src/gateway/image-upload.mjs`):** Uploads up to `256` images (`20 MiB` each) over one HTTP/2 session with `DEFAULT_UPLOAD_CONCURRENCY = 8` and `4 MiB` in-flight byte pacing (`DEFAULT_MAX_IN_FLIGHT_BYTES`). An ephemeral RAM-only per-account LRU (`createImageBlobCache`, `2,048` entries, 15-minute TTL) hashes raw image bytes with SHA-256 to reuse `blobId`s across agent turns without writing user images to disk.
- **Dual-transport MCP from one dispatcher (`src/gateway/mcp-core.mjs`):** Streamable HTTP (`POST /mcp` in `src/gateway/mcp-http.mjs`) and local stdio (`extensions/mcp/server.js`) share `createMcpDispatcher()` and identical argument normalizers. Streamable HTTP enforces DNS-rebinding `Origin` checks (`403 ORIGIN_REJECTED` on untrusted browser origins; absent `Origin` allowed for CLIs) and isolates `ask_gemini` on an unkeyed ephemeral identity (`{ sessionId: undefined, source: "mcp" }`) so stateless RPCs never overwrite sticky chat sessions. Local stdio frames newline-delimited JSON-RPC with a strict `32 MiB` line cap (`MAX_RPC_LINE_BYTES`) and `maxConcurrent = 8`.

## Splitting One Core Into 5 In-Process npm Packages

Early adopters liked the gateway's capabilities but disliked the daemon tax: launching a background server, managing API keys, resolving port conflicts, and configuring `baseURL` per editor.

Because the core had zero runtime dependencies, we embedded the native HTTP/2 transport and OAuth store directly inside each coding agent's Node.js process. To keep every published package auditable, `scripts/lib/package-builder.mjs` runs `traceZeroDepRuntimeClosure()` during every build and release check, statically scanning every `import` in the package closure and failing on bare npm specifiers, non-literal dynamic `import()`, unapproved files, or banned Node built-ins:

```js scripts/lib/package-builder.mjs
export const DEFAULT_FORBIDDEN_MODULES = new Set([
  'node:child_process', 'child_process',
  'node:worker_threads', 'worker_threads',
  'node:vm', 'vm', 'node:module', 'module',
  'node:inspector', 'inspector',
]);
```

The adoption split is stark (npm cumulative downloads, Jan 2025–Dec 2026):

| Package | Version | Host Runtime | Execution Model | Deps | Downloads |
| :--- | :--- | :--- | :--- | ---: | ---: |
| `pi-gemini-app` | `0.1.39` | Pi Coding Agent | In-process provider plugin | `0` | `13,914` |
| `mcp-gemini-app` | `0.2.6` | Claude Code / Cursor / Codex / Antigravity | Local stdio MCP (`npx`) | `0` | `11,841` |
| `openclaw-gemini-app` | `0.1.34` | OpenClaw | In-process provider + media tools | `0` | `11,133` |
| `opencode-gemini-app` | `0.1.32` | OpenCode | In-process fetch/SSE provider | `0` | `10,606` |
| `gemini-app-cli` | `0.1.23` | Terminal / CI / Scripts | Standalone CLI (`npx`) | `0` | `6,018` |
| `gemini-app2api` | `1.21.0` | Multi-client / Docker / LAN | HTTP/2 Gateway + Admin UI + `POST /mcp` | `0` | `524` |

The five zero-daemon packages drive **`53,512` of `54,036` downloads (99.0%)**. The daemon remains essential for multi-account pooling and team deployments, but removing the background server was the single biggest adoption lever.

## Hardening and Production Lessons

### Console Auth and Container Defaults

In `src/gateway/security.mjs`, two details close real self-hosting hazards:
- **Pre-`scrypt` attempt reservation:** `login()` increments the per-IP counter (`LOGIN_MAX_ATTEMPTS = 8` per 60 s) *before* awaiting `verifyRuntimePassword(password)`, preventing parallel guesses from racing past the limit while `scrypt` runs on libuv's thread pool.
- **Fail-open IP tracker eviction:** `attempts` caps at `1,024` tracked addresses and LRU-evicts stale entries via `touchAttempt()`, so a spoofed flood never locks out the operator. Admin cookies enforce `HttpOnly; SameSite=Strict; Path=/admin`, mutations require `Origin`, `Sec-Fetch-Site`, and a `timingSafeEqual`-checked `X-CSRF-Token`, and API keys are hashed with SHA-256. The multi-arch `Dockerfile` runs non-root (`USER node`) on `node:22-bookworm-slim` with `npm ci --omit=dev --ignore-scripts`, `chmod 700 /data`, and loopback-only defaults (`127.0.0.1`).

### Three Real Production Bugs Fixed

1. **Staged tool-call salvage leak (Issue `#81`):** In `extensions/opencode/fetch-sse.js`, an interrupted stream could salvage `pendingToolCalls` alongside partial text. When a mixed text-plus-tool turn failed on a `TOOL_PROTOCOL_*` error, those staged calls leaked broken tool invocations into OpenCode:

```diff extensions/opencode/fetch-sse.js
 const canSalvage = canCompleteInterruptedOutput({
   error: err,
   publishedBytes: publishedBytes + pendingTextBytes,
   callCount: toolCallCount + salvagedCalls.length,
   hasVisibleText: publishedBytes > 0 || pendingTextChunks.some((c) => c.trim().length > 0),
   prefixBytes: prefixBufferBytes,
   aborted: isClientAborted,
   allowPrefixPartialOnTransport: false,
+  salvageToolErrors: false,
 });
```

2. **UTF-16 `.length` vs. UTF-8 byte skew on CJK prompts (Issue `#72`):** Upstream turns omit token counts, so `src/openai-usage.mjs` emits labeled estimates (`estimated: true`). Earlier code measured prompt text with JS `.length` (UTF-16 code units) while measuring output in UTF-8 bytes, creating a `3×` asymmetry on CJK text where `cached_tokens` could exceed `prompt_tokens`. Switching prompt and image-URL measurement to `Buffer.byteLength(..., 'utf8')` and clamping `cachedTokens = Math.min(prompt, rawCachedTokens)` fixed the skew globally.

3. **Retry storms on exhausted quotas and bounded recoveries (Issues `#73` & `#74`):** Returning a bare `429` or `502` after a single-account plugin hit hard daily quota or exhausted bounded recovery caused agent SDKs to blindly retry 3–5 more times. Emitting `X-Should-Retry: false` (without fabricating `Retry-After` unless upstream supplied a verified reset time) plus `X-Gemini-Provider-Attempts` lets clients stop immediately.

> [!WARNING]
> **One maintenance rule that held up:** Never patch a protocol or transport bug inside a single extension. Every fix above lives in shared core modules (`src/gateway/`, `src/openai-usage.mjs`) verified across `163` test files before any of the six npm packages can publish.

Zero runtime dependencies is not a purity badge. It is a forcing function that keeps the boundary between your process, the filesystem, and the HTTP/2 wire small enough to reason about completely and embed directly inside every coding agent.

*Part of the Gemini App2API engineering series. Continue with [Streaming Tool Calls, Mid-Turn Snapshot Revisions, and Four Wire Protocols From One Core](/notes/streaming-tool-calls-and-four-protocol-translation/) and [Stateless Prefix Caching, Quota Control, and Surviving Silent Upstream Drift](/notes/prefix-caching-quota-control-and-upstream-drift/).*
