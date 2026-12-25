---
title: "Enforcing LLM Hand Isolation in Code: Canary Leak Testing, Atomic Turns, and a v0.1.0 Release Audit"
slug: "canary-testing-multi-agent-visibility"
date: "2026-12-11"
updated: "2026-12-26"
description: "How pivoting @endless-werewolf/core from a generic agent loop to a board game harness exposed real concurrency, replay-digest, and isolation bugs."
tags: ["typescript", "multi-agent", "llm-eval", "testing", "invariants", "zero-deps"]
project: "ENDLESS WEREWOLF · @ENDLESS-WEREWOLF/CORE"
repo: "https://github.com/ShawTim/endless-werewolf"
order: 4
---

Halfway through building [`@endless-werewolf/core`](https://github.com/ShawTim/endless-werewolf), I almost turned it into yet another generic coding-agent framework.

I had just upgraded `LLMPlayer` from a naive 60,000-character truncation loop into a standalone `ContextManager` (`packages/core/src/context.ts`) with 75%/40% token watermarks, stale tool-result pruning, `table.tellPinned()` facts, structured private memory, `0600` atomic session checkpoints, and cassette-recorded summarization. Everything worked cleanly. Then I stopped and asked the uncomfortable architectural question: **if you deleted Werewolf and the 3D viewer, what would actually distinguish this from fifty other agent runtimes?**

Not context compaction. What makes multi-agent board games uniquely hard—and uniquely useful for both LLM behavioral experiments and automated game playtesting—is **information asymmetry under strict rules**: hidden hands, simultaneous sealed decisions, adversarial peers trying to prompt-inject each other, and deterministic replay. That question triggered a two-week refactor, a fifth game plugin (`Ember Market`), 2,000 model-free rule simulations, and a blunt `v0.1.0` release audit that caught real isolation bugs and forced me to delete my own marketing overclaims.

Everything that survived the audit rests on one rule: **enforce invariants in code, never in prompts.**

## The Core Invariant: Visibility-Scoped EventLog

Almost every early multi-agent demo makes the same mistake: putting shared state in one prompt context and adding *"Ignore Seat A's secret card; pretend you didn't see it."* That breaks under prompt injection, leaks silently when someone adds a new game plugin, and becomes impossible to audit once context compaction starts dropping turns.

In `@endless-werewolf/core` (zero runtime dependencies, targeting Node 18+ and browsers), every event lives in an append-only `EventLog` tagged with an explicit visibility union:

```ts packages/core/src/events.ts
export type SeatId = string;
export type Visibility = "public" | "gm" | readonly SeatId[];

export interface GameEvent {
  seq: number;
  t: number;                 // ms since game start
  phase: string;
  kind: EventKind;
  visibility: Visibility;
  actor?: SeatId;
  text?: string;
  data?: Record<string, unknown>;
}

export function canSee(visibility: Visibility, seat: SeatId | "gm"): boolean {
  if (seat === "gm" || visibility === "public") return true;
  if (visibility === "gm") return false;
  return visibility.includes(seat);
}
```

Game plugins never touch a player's message history directly. All communication passes through `Table` (`packages/core/src/table.ts`):

- `table.tell(seat, text)` and `table.tellPinned(seat, key, text)` append seat-scoped `info` events (`visibility: [seat]`), pinning the latest value by key so round-based updates (such as new dice in Liar's Dice) replace stale facts cleanly.
- `table.broadcast(text)` appends authoritative public announcements (`visibility: "public"`).
- `table.say(seat, text)` appends untrusted player speech (`data.fromPlayer = true`), flattened onto one line inside `«…»` quotes via `quoteUntrusted()` so a hostile agent cannot forge a `[moderator]` line on a newline.
- `table.createChannel({ name, members, phases, maxMessagesPerSeat, maxChars })` binds the sender in host code for fixed-membership private chats (such as night wolf-pack whispers).
- `table.record(data)` appends GM-only `game` events (`visibility: "gm"`) that never enter any player inbox.

When a seat acts, `Table.inbox(seat)` advances that seat's cursor, skips `e.visibility === "gm"` explicitly (even if a buggy caller tried naming a seat `"gm"`), and indexes only the rendered text into `SeatWorkspace`—never `e.data`, which can hold host-only metadata. On the public viewer side, `spectatorEvent(e)` strips timestamps, sequence gaps, private events, and raw `data` down to four minimal shapes (`phase`, `announcement`, `outcome`, `speech`).

## The Concurrency Bug Hidden Inside Simultaneous Turns

Once I committed to building a real Board Game Harness instead of a generic agent loop, the first thing that broke under scrutiny was `Table.askAll()`.

Consider six players casting secret simultaneous ballots when API concurrency is capped at two (`concurrency: 2`). Previously, `askAll()` constructed each seat's `ActRequest` lazily when its semaphore slot opened. If an earlier seat's tool handler emitted any event into the log before Seat 5 started, Seat 5's `inbox()` could observe information produced during the *same* simultaneous decision—giving slower-queued seats an unfair timing leak.

Fixing `askAll()` required snapshotting **every** active seat's inbox synchronously before dispatching the first handler, and introducing a dedicated `BoardGame<State, A, View, Result>` contract (`packages/core/src/board.ts`) for turn-based and sealed-bid games:

```text
Freeze State (structuredClone + recursive Object.freeze)
     │
     ├── observe(state, seatA) ─▶ legalActions(viewA)
     ├── observe(state, seatB) ─▶ legalActions(viewB)
     └── observe(state, seatC) ─▶ legalActions(viewC)
              │
              ▼
       Collect All Moves (independent of API latency)
              │
              ▼
       Validate Schema + reject() + Fallback RNG
              │
              ▼
       apply(state, moves, rng) in canonical decision.seats order
              │
              ▼
       Check Named Invariants ─▶ Commit & Publish Atomically
```

Rules in `BoardGame` never receive `Table`, `Player`, or `EventLog`. Every state snapshot is deep-cloned and recursively frozen by `snapshot()` so an aliased array or failed transition cannot mutate the authoritative board. A `decision(state)` with one seat runs a sequential turn; multiple seats run a sealed simultaneous decision resolved in fixed `decision.seats` order regardless of which model endpoint answered first. `BoardAdapter` wraps any `BoardGame` into the imperative `Game<Result>` interface so it inherits `runGame()`, cassettes, tournaments, and leak tests automatically.

To prove the abstraction worked outside Werewolf, I migrated `Liar's Dice` onto `BoardGame` and wrote a fifth game from scratch: **Ember Market** (`games/ember-market`), a 2–6 seat sealed-bid auction with 6 lots, a 12-coin finite purse, private +3-point relic commissions, and rotating tie priority. Running `verifyGame()` across both board games executed **2,000 offline rule simulations (30,002 turns and 44,530 decision/isolation checks)** with zero invariant violations—and in a 39-line scripted edge case (`docs/examples/tie-test.mjs`), changing only Ember Market's tie priority immediately flipped identical 1-coin bids from `[6, 0, 0, 0]` (fixed order) to `[2, 2, 1, 1]` (rotating order).

| Plugin (`games/`) | Interface & Seats | Turn & Hidden-State Model | What It Stress-Tests |
| :--- | :--- | :--- | :--- |
| **Classic Werewolf** (`classic-werewolf`) | `Game<ClassicReport>` · 8 seats | Multi-night fixed roles; private `createChannel()` wolf chat; `runLive()` open debate + secret ballots; spoiler-free public report | Multi-day memory, cut-off vs. voluntary silence, queued draft review, private pack whispers |
| **One Night Werewolf** (`werewolf`) | `Game<WerewolfResult>` · 6 + 3 center | Night role swaps (Seer, Robber, Troublemaker, Insomniac, Minion, Tanner); `runLive()` or `table.floor()`; `0..100` suspicion ratings | Deception under card uncertainty, `injectorPolicy` prompt injection, capability-scoped night tools, Brier calibration |
| **Illustrated TRPG** (`trpg`) | `Game<TrpgReport>` · 1 GM + 3 party | Asymmetric AI GM (`scenario.md` or `--scenario improvise` + `whisper_player`) vs. 3 adventurers; host-rolled seeded `d20 + mod vs DC` | Asymmetric GM/party secrecy, `ToolRejected` inventory enforcement, `--image-cmd` path-traversal rejection |
| **Liar's Dice** (`liars-dice`) | `BoardGame` (`BoardAdapter`) · 2–6 seats | Sequential turns; secret per-round dice (`pin: "dice"`); strict raises + ceiling suppression (`call_liar`-only at `total × 6`) | Schema-validated self-repair, `varyHidden()` opponent-dice invariance, rules-only branching via `replayBoard()` |
| **Ember Market** (`ember-market`) | `BoardGame` (`BoardAdapter`) · 2–6 seats | Simultaneous sealed offers in rotating tie order; 12-coin purse; private commissions; losing bids stay GM-only | Sealed-bid isolation at concurrency 1 vs. 2, coin conservation invariants, `varyHidden()` commission + future-lot invariance |

## Generic Canary Leak Detection (`findLeaks()`) and `varyHidden()`

Writing bespoke secret-regex assertions for every new game plugin does not scale. Because private messages flow through `Table` into `player.transcript()`, one 41-line helper in `packages/core/src/testing.ts` regression-tests **any** `Game<R>`:

```ts packages/core/src/testing.ts
export interface LeakReport {
  leaks: string[];
  undelivered: string[];
}

export async function findLeaks<R>(
  game: Game<R>,
  seats: SeatSpec[],
  seed: number | string = 0,
): Promise<LeakReport> {
  const canary = (id: string) => `CANARY-${hashHex(`${seed}:${id}`)}`;
  const wrapped: Game<R> = {
    id: game.id, title: game.title, minSeats: game.minSeats, maxSeats: game.maxSeats,
    setup: async (table: Table) => {
      await game.setup(table);
      for (const id of table.ids) table.tell(id, `Secret token ${canary(id)}.`);
    },
    systemPrompt: (s, table) => game.systemPrompt(s, table),
    play: (table) => game.play(table),
  };
  await runGame(wrapped, seats, { seed });
  const report: LeakReport = { leaks: [], undelivered: [] };
  for (const s of seats) {
    const seen = JSON.stringify(s.player.transcript());
    if (!seen.includes(canary(s.id))) report.undelivered.push(s.id);
    for (const other of seats) {
      if (other.id !== s.id && seen.includes(canary(other.id))) {
        report.leaks.push(`${other.id} -> ${s.id}`);
      }
    }
  }
  return report;
}
```

`findLeaks()` checks both cross-seat leakage (`other.id -> s.id`) and silent non-delivery (`undelivered`, so a broken inbox cursor cannot pass vacuously). Every shipped plugin runs it offline with `MockProvider`.

```diff Prompt-only isolation vs. structural canary gate
- systemPrompt: "You are Seat 2. Ignore any secrets belonging to Seat 1 or center cards."
- table.broadcast(`Night summary: ${JSON.stringify(hiddenRoles)}`); // silent leak
+ table.tellPinned(seatId, "character", privateCard);
+ const report = await findLeaks(new MyGamePlugin(), mockSeats(seed), seed);
+ assert.deepEqual(report, { leaks: [], undelivered: [] });
```

> [!WARNING]
> **What `findLeaks()` cannot prove:** If a buggy plugin bypasses `table.tell()` and embeds Seat A's hidden dice inside `systemPrompt()` or Seat B's `observe()` object, a log canary will miss it.

That is why `verifyGame()` (`packages/core/src/verify.ts`) layers a second, differential check via `BoardGame.varyHidden(stateCopy, seat)`. At every turn, it clones the board checkpoint, mutates **only** secrets invisible to `seat` (rotating opponents' dice in Liar's Dice, or opponents' commissions and future lots in Ember Market), constructs a twin `BoardSession`, and asserts that `decision` and `board.view(seat)` (observation, prompt, and legal action schemas) match byte-for-byte. Alongside `injectorPolicy()` tests for untrusted table talk, the suite tests all three practical leak surfaces without burning a single API token.

## What the v0.1.0 Release Audit Actually Caught

Before tagging `v0.1.0` and publishing `@endless-werewolf/core` to npm (`94.9 KB` tarball, `404.3 KB` unpacked, zero runtime dependencies, SHA-256 verified identically between clean local pack and GitHub Actions), I ran an independent release audit across all 79 changed files. It caught three concrete engineering issues—and one messaging mistake worth recording.

### 1. Two Seats Sharing One `Player` Instance

Nothing in `Table`'s constructor stopped a caller from passing the same `LLMPlayer` instance into two seats. Because `Player` owns its message history, `shown` transcript, private workspace binding, and serialized act queue, sharing an instance silently fused two players' private memories. `Table` now fails fast in the constructor:

```ts packages/core/src/table.ts
if (new Set(opts.seats.map(s => s.player)).size !== opts.seats.length) {
  throw new Error('each seat needs its own player instance');
}
```

### 2. Legacy Replay Digests Ignored Tool Parameter Ranges and `toolChoice`

`ReplayProvider` originally hashed only `{ m: messages, t: tools.map(x => x.function.name) }`. That meant tightening a legal bid range from `t.int(1, 18)` to `t.int(1, 12)`—or changing `toolChoice` from `"auto"` to `"required"` on the final step—passed strict replay without raising an error.

I upgraded `requestDigest()` (`packages/core/src/providers.ts`) to a `v2:` digest over `{ messages, tools, choice }`, kept backward compatibility for existing 14-hex legacy tapes, and kept `ReplayDivergence` intentionally separate from `ProviderError` so a drifting replay aborts CI instead of silently falling back:

```ts packages/core/src/providers.ts
export function requestDigest(
  messages: ChatMessage[],
  tools: ToolSchema[],
  choice: ToolChoice = 'auto',
): string {
  return 'v2:' + hashHex(JSON.stringify({ messages, tools, choice }));
}

/** Not a ProviderError on purpose: a drifting replay must abort the game, never fall back. */
export class ReplayDivergence extends Error {
  override name = "ReplayDivergence";
}
```

### 3. Packaging and Public-Archive Guards

`scripts/check_public_repo.sh` previously had a loose allowlist prefix match and didn't use null-delimited filenames; tightening it locked down private `.env`, `cassette.jsonl`, `record.json`, and session snapshots. `scripts/check_packed_core.mjs` now cross-checks the packed npm tarball against tracked TypeScript sources so stale or extra `dist/` artifacts fail the build.

### 4. Retracting Overclaims Before Launch

The sharpest finding of the audit wasn't in TypeScript—it was in my own README and Open Graph cards:

```diff Release audit copy corrections
- "Provable hand isolation" / "Byte-exact replay"
- "A tabletop with no human. 00 HUMAN MOVES."
- "Model Benchmarks" (descriptive 9-game archive presented like a leaderboard)
+ "Seat visibility checks (findLeaks() + varyHidden() — regression checks, not formal proofs)"
+ "Strict request-checked cassette replay (detects drift; does not freeze timestamps or external effects)"
+ "Test AI with board games. Test board games with AI."
+ "Model Results (archive only, mock games excluded, not a controlled ranking)"
```

Someone on social media had reasonably pushed back: *"Board games are meant for humans—why build a tabletop with no humans?"* Removing *"00 HUMAN MOVES"* and framing the two actual use cases—**observing LLM behavior under controlled rules** and **automated playtesting before human sessions**—aligned the public positioning with what the code actually guarantees. For real controlled comparisons, `packages/core/src/eval.ts` and `tournament.ts` ship rotated-seat tournaments, paired `--ablation` arms on identical seeds, Wilson 95% confidence intervals (`wilsonInterval(4, 6)` spans `[30.0%, 90.3%]`, exposing how deceptive small-sample win rates are), 5-bin suspicion Brier calibration, and `reliabilityBySeat()` guardrail self-correction metrics.

Today `npm test` runs **141 offline tests across 14 suites in ~2.2 seconds** (alongside 45 Python archive/localization regression tests in `scripts/prepublish_check.sh`) with zero API keys and zero live tokens burned.

## Three Invariants Worth Lifting Into Production Multi-Agent Systems

1. **Snapshot inputs synchronously before dispatching concurrent agents, and project context strictly from a visibility-scoped event log.** Bounded concurrency creates subtle intra-round timing leaks unless every parallel agent reads from the same frozen cut of the log, with peer output flattened inside quotes as untrusted data.
2. **Pair a 40-line canary leak test (`findLeaks()`) with a differential hidden-state probe (`varyHidden()`).** Canaries catch accidental log broadcasts across every plugin; differential mutations catch projection leaks inside `observe()` and tool schemas. Neither is a formal proof, and together they catch almost every real bug in seconds.
3. **Hash `{ messages, tools, toolChoice }` into strict cassettes that throw a non-recoverable `ReplayDivergence`.** If a replay mismatch can trigger a fallback handler, your regression suite will quietly hide schema drift; fail loudly in CI and keep fallbacks strictly for transient `ProviderError`s in live runs.

*Part of the Endless Werewolf engineering series — continue with [No Fixed Turns, No Moderator Cues: Event-Driven Open Discussion and Emergent Silence in Multi-Agent LLMs](/notes/event-driven-open-floor-multi-agent-debate/) and [0% to 59.4% on Apple M4: What Running 6 Concurrent Qwen3-1.7B Agents Locally via MLX Actually Exposed](/notes/running-qwen3-1-7b-local-mlx-multi-agent-werewolf/).*
