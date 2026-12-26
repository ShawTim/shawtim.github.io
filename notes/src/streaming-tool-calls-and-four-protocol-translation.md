---
title: "Streaming Tool Calls, Mid-Turn Snapshot Revisions, and Four Wire Protocols From One Core"
slug: "streaming-tool-calls-and-four-protocol-translation"
date: "2026-12-20"
updated: "2026-12-26"
description: "How gemini-app2api handles same-ID snapshot revisions, O(n) streaming preview cursors, SSE tool-batch atomicity, and 4 native wire protocols."
tags: ["streaming", "llm-gateway", "tool-calling", "sse", "protocols", "nodejs"]
project: "GEMINI APP2API · PROTOCOLS"
repo: "https://github.com/ShawTim/gemini-app2api"
order: 2
---

Streaming plain text from an LLM proxy is easy: read chunk, wrap in SSE, flush. Streaming **validated tool calls** across four incompatible wire protocols (while upstream models revise already-closed snapshots mid-turn, echo synthetic transcript markers, or emit malformed parallel batches) is where gateways silently corrupt coding-agent sessions.

This note documents the real streaming and protocol-translation bugs we hit in [`gemini-app2api`](https://github.com/ShawTim/gemini-app2api) across `v1.8` through `v1.21` (Issues `#10`, `#11`, `#67`, `#68`, `#72`, and `#81`), the naive fixes we rejected, and the invariants that held up in production.

## Mid-Turn Same-ID Snapshot Revisions (Issue #11)

Most SSE proxy code assumes upstream text snapshots are strictly append-only: frame `N+1` always starts with frame `N`. In live `gemini-neon` streams, that assumption breaks.

Upstream periodically revises an in-flight snapshot **under the exact same response ID**, rewriting both trailing text after a parsed tool call and JSON arguments inside an already-closed draft `tool_call` fence (for example, turning a draft no-op `edit` into a real `edit` milliseconds later). If a gateway emits each `tool_call` block the moment its closing fence arrives, two failure modes follow immediately:

1. **Non-monotonic crash:** The next upstream frame no longer starts with the already-flushed prefix, tripping `NON_MONOTONIC_NATIVE_RESPONSE` and killing a healthy turn.
2. **Draft-call execution:** The coding agent receives and executes a stale draft call that the model itself already corrected before finishing the turn.

The fix in `src/gateway/native-stream-buffer.mjs` (commits `e70e303`, `708d7a9`) combines two rules: **defer tool-call publication (`deferToolCalls: true`) until validated completion or bounded stall**, and allow same-ID live rebasing (`tryRebaseLive`) *strictly* when replaying the revised snapshot reproduces every byte of visible text and every tool call already delivered to the caller.

```js src/gateway/native-stream-buffer.mjs
// Same-id revision after output was committed: accept it only if replaying the new
// snapshot reproduces everything already delivered (visible text prefix + identical calls).
// A recoverable TOOL_ERRORS failure in an unpublished tail is deferred so a subsequent
// same-id revision can still repair the draft without leaking old held calls.
const tryRebaseLive = nextText => {
  let splitter = makeSplitter();
  let items;
  let rebaseToolError = null;
  try {
    items = splitter.push(nextText);
  } catch (splitError) {
    if (!TOOL_ERRORS.has(splitError?.code)) return false;
    // Replay line-by-line so a transient mid-revision syntax error in the
    // unpublished tail is deferred rather than failing a self-repairing draft.
    const replay = makeSplitter();
    items = [];
    for (let pos = 0; pos < nextText.length;) {
      const nl = nextText.indexOf('\n', pos);
      const end = nl < 0 ? nextText.length : nl + 1;
      try { items.push(...replay.push(nextText.slice(pos, end))); }
      catch (lineErr) {
        if (!TOOL_ERRORS.has(lineErr?.code)) return false;
        rebaseToolError = lineErr;
        break;
      }
      pos = end;
    }
    if (!rebaseToolError) return false;
    splitter = replay;
  }
  // ... reject if any published call changed or publishedContent is no longer a prefix
};
```

If upstream rewrites text the caller has *already* seen, or sends a wrong or mismatched response ID, `tryRebaseLive()` returns `false` and the stream fails closed with `NON_MONOTONIC_NATIVE_RESPONSE`. Held draft tool calls stay private inside the buffer until the turn validates cleanly, eliminating both false aborts and draft execution without weakening monotonicity guarantees.

## Inline Backticks, O(n) Cursors, and Rejecting Scope Creep (Issue #10)

When a model streams prompt-formatted `tool_call` code fences, the splitter cannot flush a trailing line that might be the opening of a fence. Our first implementation of `safePendingPreview()` in `src/tool-protocol.mjs` took the conservative shortcut: on any incomplete line without `\n`, slice off everything starting at the first backtick character.

That shortcut caused two production regressions:
- **45-second UI freezes:** Ordinary prose containing inline code like `12` wrapped in backticks on a trailing line froze completely until the next newline or `postOutputToolIdleMs` timeout.
- **Quadratic CPU spikes:** Re-scanning the entire pending line from index `0` on every arriving chunk turned long single-line outputs into `O(n²)` work.

Commits `d3027cc` and `267ba20` replaced the prefix cut with an incremental `O(n)` preview cursor (`pIdx`, `pTicks`, `pRunStart`, `pHoldOut`) in `safePendingPreview()`. Ordinary 1- or 2-backtick inline code spans stream immediately; only 3+-backtick runs that can legitimately open a `tool_call` fence hold back output. On a 64 KiB single-line streaming stress benchmark, wall time dropped from **`174–230 ms` to `3.5–5.6 ms`**.

> [!IMPORTANT]
> **Drawing the boundary against scope creep:** During review, the tempting suggestion was to replace the streaming splitter with a full cross-line CommonMark AST parser to handle obscure nested blockquote/heading edge cases. We explicitly rejected it. `src/tool-protocol.mjs` is a bounded, line-level wire-protocol splitter, not a Markdown renderer. Keeping state local to one line preserves deterministic memory bounds and `O(n)` latency across 163 test suites.

## Hallucinated Wire Blocks and SSE Tool-Batch Atomicity

Two subtler protocol failures only appear under real multi-turn agent workloads: **hallucinated caller results** and **partial tool-batch salvage**.

### Catching Zero-Call `[Caller tool result]` Echoes

Models occasionally mimic the prompt's own tool-result framing and emit `[Caller tool result] {"tool_call_id":...}` with zero preceding `tool_call` blocks, leaking synthetic transcript lines and wedging the agent loop. Commit `7790dfd` centralized detection in `classifyCallerResultWire()` (`src/tool-protocol.mjs`), returning a strict three-state classification:

- `'match'`: confirmed synthetic wire block; abort upstream immediately and trigger targeted `MALFORMED_TOOL_CALL` (`hallucinated_caller_result`) pre-output recovery.
- `'pending'`: valid prefix that could still become a match; hold output until more bytes disambiguate.
- `'none'`: ordinary text; stream immediately.

### Closing the OpenCode SSE Staged Tool-Call Leak (Issues #67, #68, #81)

Even with pre-output prefix holding (`2,048` bytes), streaming mixed text-plus-tool batches hides a nasty atomicity trap. Suppose a model emits 3 KB of valid text (committing the SSE stream), then opens a batch of two tool calls: Call A parses cleanly and stages in `pendingToolCalls`, while Call B fails validation with `UNDECLARED_TOOL` or `INVALID_TOOL_JSON`.

In our earlier OpenCode SSE path (`extensions/opencode/fetch-sse.js`), the catch block checked whether staged calls existed and salvaged them when the turn failed. That leaked unpublished calls from a failed mixed batch, and violated `parallel_tool_calls: false` when an interrupted turn had queued multiple calls.

Commits `f65bae2`, `4b88729`, and `be66290` closed this across three invariants shared with `src/gateway/output-recovery.mjs`:

1. **Unconditional `salvageToolErrors: false` in OpenCode SSE (#81):** Validation errors (`TOOL_ERRORS`) never flush unpublished staged tool calls. Pre-commit returns a clean HTTP `502` JSON error matching non-streaming mode, and post-commit emits an explicit SSE error frame.
2. **Parallel-call salvage guard (#68):** `rejectParallelCallSalvage: true` refuses to salvage partial multi-call batches when `parallel_tool_calls: false`.
3. **`unverifiedOutput` terminal precedence (`v1.9.0` F1):** In `canCompleteInterruptedOutput()`, `if (aborted || error?.unverifiedOutput === true) return false;` strictly overrides byte/call thresholds so a mid-stream refusal or silent model downgrade never masquerades as a completed turn.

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

## Serving Four Wire Protocols From One Canonical Core

By `v1.21.0` (commits `ab8a46e`, `58d32c6`, `99e8e70`, `e1b03dc`), users wanted to point Claude Code (`ANTHROPIC_BASE_URL`), `gemini` CLI / `@google/genai` (`GOOGLE_GEMINI_BASE_URL`), Codex (`/v1/responses`), OpenAI SDKs (`/v1/chat/completions`), and MCP clients (`POST /mcp`) at the exact same gateway without installing client-side plugins.

The naive approach writes four independent proxy pipelines. Instead, every ingress parses and validates into one canonical internal chat structure via `normalizeChatRequest()` and runs through one `createChatExecutor().execute()` loop, so failover, `2,048`-byte pre-output prefix holding, `1014` continuation caching, and upstream scheduling work identically everywhere:

| Wire Protocol | Ingress Contract | Auth & Secret Hygiene | Hard Protocol-Specific Edge Cases Solved |
| :--- | :--- | :--- | :--- |
| **OpenAI Chat & Responses** | `src/openai-contract.mjs` | `Authorization: Bearer` | Preserves `{ namespace, name }` tool identities (`responses-tool-namespaces.mjs`); `stream_options.include_usage` emits `usage: null` mid-stream, non-null only on final `choices: []` chunk |
| **Anthropic Messages** (`/v1/messages`, `count_tokens`) | `src/anthropic-contract.mjs` | `x-api-key` or `Bearer` (rejects mismatch via `timingSafeEqual`) | Route-scoped `claude-*haiku*` / `sonnet` / `opus` aliases; ordered multi-`tool_result` expansion; `thinking_delta` + `signature_delta`; hashed `metadata.user_id` sticky affinity; fail-closed `400` on unsupported server tools |
| **Google Gemini Native REST** (`/v1beta/models/*`) | `src/gemini-api-contract.mjs` | `x-goog-api-key`, `Bearer`, or `?key=` (redacted from logs & diagnostics) | Recursive uppercase `Schema` conversion (`OBJECT`, `STRING`), combinator-safe `nullable: true`, protobuf int64 string bounds, ID-less `functionCall` ↔ `functionResponse` pairing, dual `?alt=sse` and chunked JSON-array streaming |
| **MCP Streamable HTTP & Stdio** | `src/gateway/mcp-core.mjs` | `Bearer` + DNS-rebinding `Origin` check (HTTP) | Unkeyed ephemeral session (`source: "mcp"`) so stateless RPCs never pollute sticky chat sessions; `32 MiB` bounded stdio NDJSON lines |

One subtle bug caught in `e1b03dc` illustrates why route-scoped aliasing must be isolated end-to-end: `RequestResumption` caches in-flight detached turns by request hash. Because `/v1/messages` maps `claude-sonnet-*` → `gemini-neon` and `/v1beta/models/*` maps `gemini-*-pro*` → `gemini-neon`, resumption keys had to stay alias-scoped and target paths had to block dot-segments and redact `?key=` before hitting request logs or redacted diagnostics bundles.

## Hot-Path Framing, Gzip Bombs, and the 3× CJK Usage Skew

Three low-level byte-handling fixes round out the wire layer:

### O(n) gRPC Frame Assembly and Per-Push Gzip Budgets

Earlier versions of `GrpcMessageReader` (`native-wire/robin-current.mjs`) called `Buffer.concat` on every arriving HTTP/2 `DATA` chunk, causing quadratic copying on large frames. Moving to reader-owned chunk arrays (`payloadChunks.push(Buffer.from(slice))`) with a single final `Buffer.concat` dropped 1 MiB assembly across 64×16 KiB chunks to **`~2.2 ms`** with zero buffer aliasing against caller scratch memory (`v1.9.0` F7).

When compressed gRPC frames (`flag === 1`) were added (`2026-12-18`), review caught a classic amplification vector: a tiny compressed frame can inflate into a multi-hundred-megabyte gzip bomb. Passing `{ maxOutputLength: remainingBytes }` directly into `zlib.gunzipSync` and deducting every inflated frame from a per-`push()` `maxDecodedBytes` budget closes the vector in five lines:

```js native-wire/robin-current.mjs
/** gzip-compressed gRPC message payloads stay bounded per frame and per push() output budget. */
#decodeFrame(payload, remainingBytes) {
  if (!this.expectedCompressed) return payload;
  if (payload.length === 0) throw new Error('Compressed gRPC frame is empty');
  if (remainingBytes < 1) throw new RangeError('gRPC decoded frame budget exceeded');
  return zlib.gunzipSync(payload, { maxOutputLength: remainingBytes });
}
```

### The UTF-16 `.length` vs. UTF-8 Byte 3× CJK Usage Skew (Issue #72)

Because ordinary upstream turns do not return token counts, `src/openai-usage.mjs` emits explicitly labeled estimates (`estimated: true`, `X-Gemini-Usage: estimated`) using `CHARS_PER_TOKEN = 3.5` and `TOKENS_PER_IMAGE = 258`.

Until `be66290` (Issue `#72`), input prompts were measured with JavaScript `.length` (UTF-16 code units) while completion outputs and prefix-cache deltas were measured with `Buffer.byteLength(..., 'utf8')`. On Chinese, Japanese, or Korean text, each character is 1 UTF-16 code unit but 3 UTF-8 bytes, creating a **3× asymmetry** between identical prompts and replies, and allowing `cached_tokens` to exceed `prompt_tokens` (clamping uncached input to `0`).

Unifying every estimator across core, OpenCode, and Pi onto `Buffer.byteLength(..., 'utf8')` and clamping `cachedTokens = Math.min(prompt, rawCachedTokens)` restored parity across ASCII and CJK turns. This was verified immediately when `scripts/verify-prompt-byte-limit.mjs` caught the one remaining `.length` test assertion (`81b19ce`).

> [!NOTE]
> **The unifying pattern across all six fixes:** Never trust that an upstream LLM stream is append-only, well-formed, or UTF-16-aligned. Hold uncommitted transitions behind bounded byte/state gates (`PREFIX_BYTES`, `deferToolCalls`, `classifyCallerResultWire`, `maxDecodedBytes`), keep every wire protocol feeding one canonical core, and fail closed the instant invariants break.

*Part of the Gemini App2API engineering series. See also [Building a Zero-Dependency HTTP/2 LLM Gateway and Dual-Transport MCP Server in Native Node.js](/notes/zero-dependency-http2-llm-gateway/) and [Stateless Prefix Caching, Quota Control, and Surviving Silent Upstream Drift](/notes/prefix-caching-quota-control-and-upstream-drift/).*
