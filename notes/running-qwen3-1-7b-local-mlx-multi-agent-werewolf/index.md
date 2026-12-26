---
title: "Running 6 Qwen3-1.7B Agents Locally on Apple M4 via MLX: Memory Spikes, 0/32 Native Decisions, and Baseline Notes"
slug: "running-qwen3-1-7b-local-mlx-multi-agent-werewolf"
date: "2026-12-23"
updated: "2026-12-26"
description: "Baseline Apple M4 MLX measurements for 6 Qwen3-1.7B-4bit agents on @endless-werewolf/core: 15 GB RAM spikes, 0/32 native decisions, and open hypotheses."
tags: ["mlx", "local-llm", "apple-silicon", "multi-agent", "tool-calling", "benchmarking"]
project: "ENDLESS WEREWOLF · LOCAL MLX PILOT"
repo: "https://github.com/ShawTim/endless-werewolf"
ogImage: "https://shawt.im/img/preview-werewolf.png"
order: 6
---

Before spending compute fine-tuning a small local Werewolf model, I ran a zero-training baseline on an Apple M4 Mac (24 GiB unified memory) using `mlx-lm 0.32.2` and an unmodified [`mlx-community/Qwen3-1.7B-4bit`](https://huggingface.co/mlx-community/Qwen3-1.7B-4bit/tree/3b1b1768f8f8cf8351c712464f906e86c2b8269e) checkpoint (`~984 MB` on disk, pinned snapshot `3b1b1768f8f8cf8351c712464f906e86c2b8269e`), wired into [`@endless-werewolf/core`](https://github.com/ShawTim/endless-werewolf) (public Observatory at [shawt.im/endless-werewolf](https://shawt.im/endless-werewolf/)).

The warm streaming probe looked promising: `0.39 s` cached model load and `135.2` aggregate output tokens/s across six simultaneous short-prompt clients. Running the actual game suite told a much messier story.

On **Ember Market**, Qwen3-1.7B completed **10/10** decisions with zero fallbacks. On **One Night Ultimate Werewolf**, the initial `native` tool-calling run completed **0/32** acts: zero decisions ended in an accepted terminal tool call across 140 model requests, with **32 fallbacks** and **0** public speeches aired. The process still exited with status `0` because the harness's deterministic fallback handler filled in every missed act.

This note records the exact measurements, mistakes, and caveats from that local pilot. The MLX launcher and benchmark harness used here are local post-`v0.1.0` experiment scripts not yet merged into the public [`4211a992`](https://github.com/ShawTim/endless-werewolf/tree/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5) branch, so I have included self-contained reproduction steps using public `mlx_lm.server` flags and public `@endless-werewolf/core` APIs.

## Sizing Context Windows From Archived Frontier-Model Runs

Before picking a local context budget, I checked token usage across the 28 completed matches in the [Observatory archive](https://shawt.im/endless-werewolf/) (9 One Night Werewolf, 16 Classic Werewolf, 3 Illustrated TRPG; full per-call usage comes from the local private run records, while the 9 One Night `manifest.json` summaries are published under `docs/data/games/`):

| Archived Game | Sample | Avg Input Tokens | Avg Output Tokens | Avg Model Calls |
| :--- | ---: | ---: | ---: | ---: |
| One Night Werewolf | 9 games | 177,954 | 21,982 | 41.2 |
| Classic Werewolf | 16 games | 235,639 | 15,213 | 57.4 |
| Illustrated TRPG | 3 games | 209,246 | 14,210 | 33.7 |

Inspecting all **1,290** individual Werewolf `llm_call` records (`371` One Night + `919` Classic) killed my assumption that a 4K window would be enough:

- **Total per-call tokens (`promptTokens + completionTokens`):**
  - **Classic Werewolf (`n = 919`):** **47.8%** exceeded `4,096` tokens; **4.8%** exceeded `8,192`.
  - **One Night Werewolf (`n = 371`):** **64.7%** exceeded `4,096` tokens; **1.3%** exceeded `8,192`.
- **Prompt tokens alone (`promptTokens`):**
  - **Classic Werewolf:** **44.6%** exceeded `4,096`; **3.5%** exceeded `8,192`.
  - **One Night Werewolf:** **53.6%** exceeded `4,096`; **0.0%** exceeded `8,192` (only 1 call exceeded `8,000`).

An 8K window covers nearly every Werewolf turn. Locally, six to eight seats share one copy of the 4-bit weights (`~984 MB` on disk), **not** six copies, while each seat maintains its own KV cache. Checking Qwen3's model configs turned up a useful detail: Qwen3-0.6B and Qwen3-1.7B have the same theoretical FP16 KV footprint (`448 MiB` per seat at 4K, `896 MiB` per seat at 8K) because KV size is determined by layer count, KV heads, and head dimension rather than total parameter count.

## MLX Defaults vs. Experimental Settings, and the 15 GB Footprint Spike

A crucial distinction I learned while measuring RAM: **`mlx-lm 0.32.2`'s out-of-the-box server defaults are much looser than what I even started with**, and even my tightened initial experiment settings still spiked macOS process memory to `~15 GB`.

Inspecting `mlx_lm.server.main()` in `mlx-lm 0.32.2` directly shows three distinct configurations:

| Setting | `mlx-lm 0.32.2` CLI Default | Initial Experiment Server | Tuned Local Launcher |
| :--- | :--- | :--- | :--- |
| `decode_concurrency` | `32` | `6` | `3` |
| `prompt_concurrency` | `8` | `2` | `1` |
| `prefill_step_size` | `2048` | `2048` | `512` |
| `prompt_cache_size` | `10` | `10` | `6` |
| `prompt_cache_bytes` | unbounded (`None`) | unbounded (`None`) | `768 MiB` |
| `mx.set_cache_limit` | default | default | `256 MiB` |
| `allowed_origins` | `"*"` | loopback only | rejected `Origin` + non-loopback `Host` |

Even after cutting concurrency from `mlx-lm`'s `32 / 8` defaults down to `6` decode slots and `2` concurrent prompt prefills in the initial server, macOS reported a **~15 GB** peak process footprint on a **984 MB** 4-bit checkpoint under multi-agent load.

Moving to the tuned launcher (`decode_concurrency=3`, `prompt_concurrency=1`, `prefill_step_size=512`, `prompt_cache_size=6`, `prompt_cache_bytes=768 MiB`, `mx.set_cache_limit(256 MiB)`) brought server-lifetime process peak down to:

- **~7.4 GB** macOS footprint (`6.72 GiB` / `6,879.5 MiB` MLX allocation high-water) through the lighter interactive UI smoke test.
- **~10 GB** macOS footprint (`9,511.1 MiB` MLX allocation high-water) during the heavier full CLI One Night JSON benchmark.

> [!NOTE]
> These numbers are **server-lifetime high-water marks** from separate runs, not minimum RAM requirements, and browser memory is separate. In `mlx-lm 0.32.2`, `server.run()` also accepted a `handler_class` argument without forwarding it internally, so a custom loopback handler has to construct `server.ResponseGenerator(...)` and invoke `server._run_http_server(..., handler_class=...)` directly if you want strict `Host`/`Origin` rejection and a locked model ID.

### Streaming Probe Throughput vs. Long-Prompt Prefill

Warm short-prompt streaming probes (up to 64 output tokens, `enable_thinking: false`, where six simultaneous clients share the bounded 3-slot decode queue) gave:

| Simultaneous Clients | Median TTFT (First Non-Empty Content) | Aggregate Output Throughput |
| ---: | ---: | ---: |
| 1 | 125 ms | 61.0 tok/s |
| 2 | 183 ms | 104.8 tok/s |
| 4 | 316 ms | 106.3 tok/s |
| 6 | 941 ms | 135.2 tok/s |

Short streaming probes do **not** reflect full-game turn latency. In a separate synthetic recall check placing a private note at the start of a long prompt, Qwen3-1.7B retrieved the exact token at **3,526 input tokens in `4.25 s`** and **7,126 input tokens in `9.99 s`** (testing needle retrieval, not strategic reasoning). On a laptop GPU, prefill time on multi-thousand-token histories dominates wall-clock latency far more than decode tokens/s.

## Single-Seed Smoke Runs: What `0/32` Actually Means

With thinking disabled (`enable_thinking: false`), `temperature: 0.35`, `max_tokens: 384`, and One Night capped at 3 live acts per seat with `fixedThinkMs: 3000`, I ran single-seed (`seed 42`) smoke tests across three games from the public repo (`Ember Market`, `Liar's Dice`, and `One Night Werewolf`):

| Game | Transport | Completed Acts | Fallbacks | Model Requests | Recovered Envelopes | Public Lines |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| Ember Market | `native` | 10/10 (100%) | 0 | 10 | 0 | 0 |
| Liar's Dice | `native` | 12/22 (54.5%) | 10 | 48 | 0 | 12 |
| One Night Werewolf | `native` | **0/32 (0.0%)** | **32** | 140 | 0 | 0 |
| Ember Market | `auto` | 10/10 (100%) | 0 | 10 | 0 | 0 |
| Liar's Dice | `auto` | 18/21 (85.7%) | 3 | 36 | 12 | 18 |
| One Night Werewolf | `auto` | 19/32 (59.4%) | 13 | 100 | 13 | 0 |
| One Night Werewolf | `json` | 9/32 (28.1%) | 23 | 124 | 0 | 1 |

> [!WARNING]
> **Read this table as smoke-test telemetry, not a controlled benchmark:**
> 1. **What `0/32` means:** A *completed act* is a scheduled decision that ended via an accepted terminal tool call (`0/32` means zero successful terminal decisions out of 32 acts, forcing 32 harness fallbacks across 140 requests; it does not mean zero tokens were generated, and the game still exited `0`).
> 2. **Not a controlled adapter ablation:** The `native` rows ran on the initial `6 / 2` server config, whereas `auto` and `json` ran on the tuned `3 / 1` launcher with `768 MiB` prompt-cache cap, and sampling remained stochastic (`temperature: 0.35`).
> 3. **Recovered envelopes ≠ completed acts:** In One Night `auto`, `19/32` acts completed (`65` no-tool responses, `35` tool attempts, `12` rule/schema rejections), while only **13** plain-text envelopes were recovered, and not every recovered call is legal under game rules. The jump from `0/32` to `19/32` reflects a mix of envelope recovery, changed server settings, and run-to-run sampling variance; it is **not** a controlled causal estimate of the adapter alone.

### Observation 1: Plain-Text Tool Envelopes

In native tool-calling mode, Qwen3-1.7B often wrote a structurally valid tool call as plain assistant content instead of populating `message.tool_calls`:

```json Raw assistant content emitted instead of message.tool_calls
{"name": "bid", "arguments": {"quantity": 3, "face": 5}}
```

Rather than scraping arbitrary JSON substrings with regexes, my `auto` wrapper accepts plain text **only** when the entire response parses as a single two-key `{ name, arguments }` object matching an offered tool and passing `@endless-werewolf/core`'s [`validate()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/schema.ts) check:

```ts Strict plain-text envelope adapter (extends OpenAICompatProvider)
export function localEnvelope(text: string, tools: ToolSchema[]) {
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v.name !== 'string' || Object.keys(v).length !== 2 || !v.arguments) return null;
  const spec = tools.find((t) => t.function.name === v.name);
  if (!spec || validate(v.arguments, spec.function.parameters).length) return null;
  return { name: v.name as string, arguments: v.arguments as Record<string, unknown> };
}
```

Game rules still apply after conversion: illegal bids or invalid targets still reject with `ToolRejected`. In the single-seed runs above, `localEnvelope()` converted 12 plain-text calls in Liar's Dice and 13 in One Night (`12` total rejections in One Night, `16` in Liar's Dice).

### Observation 2 & Working Hypothesis: Schema Density vs. Prompt Complexity (Uncontrolled)

Even in `auto` mode, CLI One Night completed 19/32 acts yet aired **0** public speeches (nearly every completed act was a simple ballot, night action, or `listen`). Switching CLI One Night to `json` mode dropped completion to `9/32` (`95` no-tool responses, `29` tool attempts, `20` rejections, `11.8 s` median call latency, `5,673` peak request tokens) and produced only `1` public line across 124 requests.

In a separate smoke check of the local human-UI prototype (`json` mode, Cantonese input, wall clock, shorter seat reminder, and a minimal `{ text }` / `listen()` schema), the same Qwen3-1.7B-4bit weights replied in Traditional Chinese across three seats, cast six ballots, and finished in `25 s` (with repetitive phrasing and at least one fallback, validating end-to-end plumbing rather than playing strength).

Comparing the public CLI One Night `speak` contract ([`games/werewolf/src/game.ts#L418-L435`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/games/werewolf/src/game.ts#L418-L435)) against the minimal UI schema suggests an obvious **working hypothesis**:

```diff Public CLI One Night speak tool vs. minimal interactive schema
- // games/werewolf/src/game.ts (built for frontier models + Brier evaluation)
- speak({
-   speech, target, reply_to, stance,
-   claimed_role, suspicions: Record<PeerName, 0..100>, thought
- })
+ // minimal single-concern schema tested in local UI prototype
+ speak({ text }) // max 120 chars
+ listen()
```

**Why this remains a hypothesis, not a proven root cause:** The CLI benchmark and the local UI smoke test differed across **five confounded variables at once**: tool schema size, system prompt length, language (English-only vs. Cantonese/Traditional Chinese), transport (`auto` vs. `json`), and clock/phase structure (night + day + ballots + interviews vs. short interactive round). Showing that schema density itself caused the 0-speech failure requires a controlled paired ablation: holding the model, server settings, language, transport, and seeds constant while stripping only the extra `speak` fields (`target`, `reply_to`, `stance`, `claimed_role`, `suspicions`, `thought`).

## Reproducing the Local MLX Baseline With Public Tools

Even without the unpushed local helper scripts, any Apple Silicon developer (macOS arm64, `uv`, Node 22.6+) can reproduce the bounded MLX server and connect it to public `@endless-werewolf/core` (`OpenAICompatProvider` in [`packages/core/src/providers.ts`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/providers.ts)):

```sh 1. Launch mlx-lm 0.32.2 with the tuned bounded concurrency & cache flags (loopback only)
uv run --python 3.12 --with mlx-lm==0.32.2 mlx_lm.server \
  --model mlx-community/Qwen3-1.7B-4bit \
  --host 127.0.0.1 --port 8081 \
  --allowed-origins "" \
  --chat-template-args '{"enable_thinking":false}' \
  --temp 0.35 --max-tokens 384 \
  --decode-concurrency 3 --prompt-concurrency 1 \
  --prefill-step-size 512 --prompt-cache-size 6 --prompt-cache-bytes 768M
```

```ts 2. Point public @endless-werewolf/core OpenAICompatProvider at http://127.0.0.1:8081/v1
import { OpenAICompatProvider, LLMPlayer, runGame, BoardAdapter } from '@endless-werewolf/core';
// Wrap EmberMarket / LiarsDice / Werewolf seats with:
const provider = new OpenAICompatProvider({
  label: 'local-qwen3-1.7b',
  baseUrl: 'http://127.0.0.1:8081/v1',
  model: 'mlx-community/Qwen3-1.7B-4bit',
  apiKey: 'local',
  toolMode: 'native', // compare 'native' vs 'json' vs subclassing with localEnvelope()
  temperature: 0.35,
  maxTokens: 384,
  timeoutMs: 90_000,
  maxRetries: 1,
});
```

To turn this baseline into a controlled experiment, run multiple seeds (`--seed 42..51`) under identical server flags, log `completed / acts`, `fallbacks`, `noTool`, `rejections`, and `publicLines`, and vary one axis at a time (envelope adapter, schema complexity, or a 4B checkpoint such as `Qwen3-4B-4bit`).

## What This Baseline Actually Changed in My Plan

1. **Never rely on exit code `0` in a multi-agent harness with safe fallbacks.** Always log `completed / acts`, `fallbacks`, and `publicLines` separately; otherwise a 0/32 failure mode looks like a passing run.
2. **Budget local multi-agent RAM for concurrent prefills and KV caches, not weight size.** A `984 MB` 4-bit checkpoint reached `~15 GB` process footprint even below `mlx-lm`'s `32 / 8` defaults until `decode_concurrency`, `prompt_concurrency`, `prefill_step_size`, and `prompt_cache_bytes` were explicitly capped.
3. **Run controlled harness ablations before fine-tuning.** Before spending GPU hours on LoRA, the next step is a matched-seed ablation holding server config and transport fixed to test whether simplifying the `speak` schema (or stepping up to a 4B base model) recovers multi-turn speech without training.

*Part of the Endless Werewolf engineering notes. See also [Enforcing LLM Hand Isolation in Code: Canary Leak Testing, Atomic Turns, and a v0.1.0 Release Audit](/notes/canary-testing-multi-agent-visibility/) and [No Fixed Turns, No Moderator Cues: Event-Driven Open Discussion and Emergent Silence in Multi-Agent LLMs](/notes/event-driven-open-floor-multi-agent-debate/).*
