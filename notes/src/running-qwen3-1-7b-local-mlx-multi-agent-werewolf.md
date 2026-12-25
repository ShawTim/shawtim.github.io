---
title: "0% to 59.4% on Apple M4: What Running 6 Concurrent Qwen3-1.7B Agents Locally via MLX Actually Exposed"
slug: "running-qwen3-1-7b-local-mlx-multi-agent-werewolf"
date: "2026-12-23"
updated: "2026-12-26"
description: "Running 6 Qwen3-1.7B-4bit agents on Apple M4 via MLX: 15 GB RAM spikes, 0/32 native tool failures, envelope recovery, and schema overload."
tags: ["mlx", "local-llm", "apple-silicon", "multi-agent", "tool-calling", "benchmarking"]
project: "ENDLESS WEREWOLF · LOCAL MLX PILOT"
repo: "https://github.com/ShawTim/endless-werewolf"
order: 6
---

Before spending a single Google Colab Compute Unit fine-tuning a dedicated local Werewolf model, I ran an unglamorous baseline: deploy an unmodified **Qwen3-1.7B-4bit** (`984 MB` on disk) on an Apple M4 Mac with 24 GiB unified memory via `mlx-lm 0.32.2`, connect six independent agents to [`@endless-werewolf/core`](https://github.com/ShawTim/endless-werewolf), and measure what actually breaks.

The raw hardware numbers looked encouraging—`0.39s` cached model load and `135.2` aggregate tokens/s across six concurrent streaming clients. Then I ran the real game suite.

On **Ember Market**, Qwen3-1.7B completed **10/10** decisions with zero fallbacks. On **One Night Ultimate Werewolf**, native tool calling scored **0/32**—thirty-two fallbacks out of thirty-two acts across 140 model requests, with **zero** public speeches aired. Yet the game exited cleanly with status `0` because the harness's fallback mechanism quietly filled in every failed turn. And when I tested the *exact same 1.7B model* inside the simplified local human UI (`apps/play/`), it held a 25-second Cantonese/Traditional Chinese discussion and voted without melting down.

What broke was not just "1.7B is too dumb for Werewolf." Measuring memory, prefill latency, tool-call recovery, and schema density exposed three concrete engineering lessons that apply to anyone running small local models inside multi-agent loops.

## Why Archived Token Telemetry Mattered Before Choosing Context Sizes

Before touching MLX, I measured actual usage across the 28 real frontier-model games already archived in `data/games/`:

| Archived Game | Sample | Avg Input Tokens | Avg Output Tokens | Avg Model Calls |
| :--- | ---: | ---: | ---: | ---: |
| One Night Werewolf | 9 games | 177,954 | 21,982 | 41 |
| Classic Werewolf | 16 games | 235,639 | 15,213 | 57 |
| Illustrated TRPG | 3 games | 209,246 | 14,210 | 34 |

Looking at individual request lengths across 1,290 historical Werewolf calls immediately killed my initial assumption that a 4K context window would suffice:

- **Classic Werewolf:** **47.8%** of historical requests exceeded 4K tokens; only **4.8%** exceeded 8K.
- **One Night Werewolf:** **64.7%** of historical requests exceeded 4K tokens; only **1.3%** exceeded 8K.

An 8K window fit almost every turn, so the next question was cost and memory math. At DeepSeek Flash API rates ($0.15–$0.30/M uncached input, $0.60–$1.20/M output), those archived games cost roughly $0.04–$0.09 each—cheap enough that a $5/month Vercel Token Pass ($50 equivalent Flash cap with a `Restrict to Token Pass only` hard-limit key) behind Cloudflare Workers and Durable Objects could host hundreds of public games without surprise billing. Still, hosting a public game service creates ongoing operations and abuse-mitigation overhead, so we logged that path in `TODO.md` and prioritized zero-cost local inference on Apple Silicon first.

On local hardware, six to eight seats share one copy of the 4-bit weights (`~1.1 GB`), **not** six copies—but each seat maintains an independent KV cache. Checking Qwen3's actual model configs revealed a useful surprise: both Qwen3-0.6B and Qwen3-1.7B consume the exact same theoretical FP16 KV cache (`448 MiB` per seat at 4K context, `896 MiB` per seat at 8K context) because KV size is governed by layer count, KV attention heads, and head dimension rather than total parameter count.

## The 15 GB RAM Shock (and Hardening `mlx-lm 0.32.2`)

Even with that KV math in mind, the first macOS memory measurement was a surprise. Running the generic MLX server defaults (6 decode slots, 2 concurrent prompt prefill slots) on a **984 MB** 4-bit model pushed macOS process footprint to **~15 GB** under multi-agent load.

To make six concurrent agents safe on a 24 GiB M4 laptop—and keep the loopback server from becoming a local arbitrary-model-loading hole—I wrote a pinned launcher in `scripts/serve_mlx.py` with five deliberate constraints:

1. **Bounded concurrency and cache ceilings:** reduced `decode_concurrency=3`, `prompt_concurrency=1`, `prefill_step_size=512`, `prompt_cache_size=6`, `prompt_cache_bytes=768 MiB`, and `mx.set_cache_limit(256 MiB)`. Peak process footprint dropped from **~15 GB** down to **~7.4 GB** through the human UI session (`6.72 GiB` MLX peak) and **~10 GB** on the heavier full CLI One Night JSON run.
2. **Pinned weights with SHA-256 verification:** pinned Hugging Face revision `3b1b1768f8f8cf8351c712464f906e86c2b8269e` and verified `model.safetensors` against its expected SHA-256 before serving, supporting clean offline restarts via `UV_OFFLINE=1 HF_HUB_OFFLINE=1 npm run model:serve`.
3. **Loopback-only request hardening:** bound strictly to `127.0.0.1:8081`, rejected any `Origin` header or non-loopback `Host` header, capped `Content-Length` at `512 KB`, disabled template overrides, rejected non-text messages, and locked requests to the single pinned model ID.
4. **Zero cloud fallback:** `scripts/local-mlx.ts` and `npm run play:local` never consult `.env` and disable remote profiles completely, so a local failure can never silently route to a paid cloud API.
5. **Working around an `mlx-lm 0.32.2` server bug:** `server.run()` accepted a `handler_class` parameter but did not forward it internally—so `scripts/serve_mlx.py` instantiates `ResponseGenerator` and calls `server._run_http_server(..., handler_class=LocalHandler)` directly.

```python scripts/serve_mlx.py
options = argparse.Namespace(
    model=model_path, adapter_path=None, draft_model=None, num_draft_tokens=0,
    trust_remote_code=False, pipeline=False, allowed_origins=[],
    chat_template='', use_default_chat_template=False, chat_template_args={'enable_thinking': False},
    temp=0.35, top_p=1.0, top_k=0, min_p=0.0, max_tokens=384,
    decode_concurrency=3, prompt_concurrency=1, prefill_step_size=512,
    prompt_cache_size=6, prompt_cache_bytes=768 * 2**20,
    kv_bits=None, kv_group_size=64, quantized_kv_start=0,
)
# mlx-lm 0.32.2 run() accepts handler_class but does not forward it.
generator = server.ResponseGenerator(LocalModel(options), server.LRUPromptCache(options.prompt_cache_size))
server._run_http_server(HOST, PORT, generator, handler_class=LocalHandler)
```

### Measured Throughput vs. Prefill Latency

Warm short streaming probes (short prompt, up to 64 output tokens, thinking disabled) confirmed that M4 Metal handles six logical agents comfortably:

| Simultaneous Clients | Median TTFT (First Content) | Aggregate Throughput |
| ---: | ---: | ---: |
| 1 | 125 ms | 61.0 tok/s |
| 2 | 183 ms | 104.8 tok/s |
| 4 | 316 ms | 106.3 tok/s |
| 6 | 941 ms | 135.2 tok/s |

Longer prompts tell the real latency story. In a synthetic recall check placing a private note at the start of a long transcript, Qwen3-1.7B retrieved the exact token at both **3,526 input tokens (`4.25s`)** and **7,126 input tokens (`9.99s`)**. On a laptop GPU, **prompt prefill dominates turn latency** far more than decode tokens/s—making compact observations a latency win even before considering reasoning quality.

## Why Native Tool Calling Scored 0/32 on Werewolf (and 10/10 on Ember Market)

With the server tuned, I ran single-seed smoke tests (`seed 42`, thinking off, `temperature: 0.35`, `maxTokens: 384`, One Night capped at 3 live acts/seat with `fixedThinkMs: 3000`) across three games of escalating schema complexity (`logs/bench/BASELINE.md`):

| Game | Transport | Completed Acts | Fallbacks | Model Requests | Public Lines |
| :--- | :--- | ---: | ---: | ---: | ---: |
| Ember Market | `native` | **10/10 (100%)** | 0 | 10 | 0 |
| Liar's Dice | `native` | 12/22 (54.5%) | 10 | 48 | 12 |
| One Night Werewolf | `native` | **0/32 (0.0%)** | **32** | 140 | 0 |
| Ember Market | `auto` | **10/10 (100%)** | 0 | 10 | 0 |
| Liar's Dice | `auto` | **18/21 (85.7%)** | 3 | 36 | 18 |
| One Night Werewolf | `auto` | **19/32 (59.4%)** | 13 | 100 | 0 |
| One Night Werewolf | `json` | 9/32 (28.1%) | 23 | 124 | 1 |

> [!NOTE]
> **Methodological caveat:** These are single-seed (`seed 42`) smoke runs across slightly different concurrency/cache settings as the launcher was tuned—not controlled win-rate estimates or proof of model intelligence. Always compare `completed` against `acts` and `fallbacks`: a harness with safe fallbacks will exit `0` even when the model fails every single decision.

Inspecting the raw failures immediately exposed two distinct root causes.

### Root Cause 1: Plain-Text Tool Envelopes

Even with native function calling enabled, Qwen3-1.7B frequently emitted a completely valid tool call as raw assistant text instead of populating `message.tool_calls`:

```json Raw assistant content emitted by Qwen3-1.7B
{"name": "bid", "arguments": {"quantity": 3, "face": 5}}
```

Instead of writing a fragile regex scraper that guesses missing fields or executes hallucinated tools, I added a strict `localEnvelope()` recovery check in `scripts/local-mlx.ts` (`mode: "auto"`). It accepts a plain-text reply **only** when the entire response parses as a single 2-key `{ name, arguments }` object matching an offered tool and passing full JSON schema validation (`validate()`):

```ts scripts/local-mlx.ts
// Qwen sometimes writes a complete native function envelope as plain content.
// Never extract embedded snippets, execute unknown tools or guess missing values.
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

That 11-line strict parser recovered 12 calls in Liar's Dice (`12/22` → `18/21`, 85.7%) and 13 calls in One Night (`0/32` → `19/32`, 59.4%) without weakening any game rule validation—illegal moves still bounced back via `ToolRejected`.

### Root Cause 2: Schema Overload, Not Just Game Complexity

Look closely at the bottom rows of that benchmark table. Even in `auto` mode, CLI One Night still failed 13/32 acts and aired **0** public speeches (nearly every succeeded act was `listen` or a simple ballot/night action), and pure JSON mode dropped to 9/32 with 1 public line across 124 requests.

Yet when browser automation took the human seat in `apps/play/` (`npm run play:local`) using the **exact same Qwen3-1.7B-4bit model**, sent a Cantonese question, and played a full round to ballot and reveal, three local AI seats replied in Traditional Chinese and finished the table in **25 seconds** (with repetitive phrasing and at least one fallback, validating the integration rather than strategic depth).

Why did the same 1.7B weights fail to speak once in CLI One Night yet hold a multi-turn discussion in the human UI? Compare the two `speak` tool contracts:

```diff CLI One Night speak schema vs. Local UI speak schema
- // games/werewolf/src/game.ts (designed for frontier models + Brier evaluation)
- speak({
-   speech, target, reply_to, stance,
-   claimed_role, suspicions: Record<PeerName, 0..100>, thought
- })
+ // apps/play/floor.ts (single-concern interactive schema)
+ speak({ text }) // max 120 chars
+ listen()
```

Asking a 1.7B quantized model to simultaneously compose a persuasive tabletop utterance, pick a `target` and `reply_to`, classify a `stance` enum, track `claimed_role`, output a calibrated `0..100` suspicion dictionary across five peers, write a private `thought`, and close every JSON brace inside 384 output tokens is **schema overload**. On Ember Market (`offer({ coins })`), the same model hit **10/10 (100%)**.

## Measure the Harness Before Burning Fine-Tuning Compute

It is tempting to see `0/32` on a small model and immediately launch a LoRA run on Google Colab. Running a disciplined offline baseline first saved weeks of misdirected training:

1. **Never judge a multi-agent run by exit code alone.** Track `completed / acts` and `fallbacks` separately from game completion; safe fallback handlers mask 100% model failure if you only check whether the game finished.
2. **Budget multi-agent RAM for KV caches and prefill buffers, not weight size.** A `984 MB` 4-bit checkpoint spiked to `~15 GB` under default MLX concurrency before bounding `decode_concurrency`, `prompt_concurrency`, and prompt-cache bytes cut peak footprint in half.
3. **Strip harness-induced schema bloat before fine-tuning.** Before spending GPU hours teaching a 1.7B model to juggle seven coupled JSON fields in one tool call, test compact prompts and single-concern schemas—then benchmark a 4B baseline (`Qwen3-4B-4bit`, `2.28 GB`) on the same seed matrix so fine-tuning targets genuine social reasoning instead of avoidable JSON formatting friction.

*Part of the Endless Werewolf engineering series — see also [Enforcing LLM Hand Isolation in Code: Canary Leak Testing, Atomic Turns, and a v0.1.0 Release Audit](/notes/canary-testing-multi-agent-visibility/) and [No Fixed Turns, No Moderator Cues: Event-Driven Open Discussion and Emergent Silence in Multi-Agent LLMs](/notes/event-driven-open-floor-multi-agent-debate/).*
