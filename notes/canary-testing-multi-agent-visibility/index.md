---
title: "Enforcing LLM Hand Isolation in Code: Canary Leak Testing, Atomic Turns, and a v0.1.0 Release Audit"
slug: "canary-testing-multi-agent-visibility"
date: "2026-12-11"
updated: "2026-12-26"
description: "Refactoring @endless-werewolf/core into a hidden-information board game harness exposed concurrency leaks, loose replay digests, and copy overclaims."
tags: ["typescript", "multi-agent", "llm-eval", "testing", "invariants", "zero-deps"]
project: "ENDLESS WEREWOLF · @ENDLESS-WEREWOLF/CORE"
repo: "https://github.com/ShawTim/endless-werewolf"
ogImage: "https://shawt.im/img/preview-werewolf.png"
order: 4
---

Halfway through building [`@endless-werewolf/core`](https://github.com/ShawTim/endless-werewolf) (published as [`v0.1.0` on npm](https://www.npmjs.com/package/@endless-werewolf/core), with an interactive replay archive at [shawt.im/endless-werewolf](https://shawt.im/endless-werewolf/)), I noticed the codebase drifting toward yet another generic agent framework.

I had just replaced a 60,000-character truncation loop inside `LLMPlayer` with a standalone [`ContextManager`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/context.ts#L86-L105) featuring 75%/40% token watermarks, stale tool-result pruning, `table.tellPinned()` facts, structured private memory, `0600` atomic session checkpoints, and cassette-recorded summarization. All of it worked, yet none of it explained why another developer should pick this runtime over dozens of existing agent loops.

What actually makes multi-agent board games hard, and useful for both LLM behavioral evaluation and automated playtesting, is **information asymmetry enforced under strict rules**: hidden hands, simultaneous sealed decisions, untrusted peer text that can contain prompt injections, and reproducible replay. Refocusing around that problem triggered a two-week refactor, a fifth plugin (`Ember Market`), 2,000 model-free rule simulations, and a pre-release audit before tagging `v0.1.0` that caught three concrete bugs and forced me to rewrite my own README.

Every line of code referenced below is pinned to public commit [`4211a992`](https://github.com/ShawTim/endless-werewolf/tree/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5) (`master` / `v0.1.0`).

## Visibility-Scoped `EventLog` Instead of Prompt Warnings

Early multi-agent demos often keep shared game state in a single prompt and instruct the model to ignore other seats' hidden cards. That breaks as soon as another agent injects text into chat, leaks silently when a new plugin adds a helper, and becomes difficult to audit once context compaction summarizes earlier turns.

In `@endless-werewolf/core` (zero runtime dependencies, targeting Node 18+ and browsers), every event goes into an append-only `EventLog` carrying an explicit visibility union ([`packages/core/src/events.ts#L16-L40`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/events.ts#L16-L40)):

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

Game plugins do not mutate a player's message array directly. Communication routes through `Table` ([`packages/core/src/table.ts`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/table.ts)):

- `table.tell(seat, text)` and `table.tellPinned(seat, key, text)` emit seat-scoped `info` events (`visibility: [seat]`), replacing stale pinned facts by key when rounds advance (for example, a new roll in Liar's Dice).
- `table.broadcast(text)` appends authoritative public announcements (`visibility: "public"`).
- `table.say(seat, text)` marks untrusted player speech (`data.fromPlayer = true`) and flattens it onto one line inside `«…»` quotes via [`quoteUntrusted()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/table.ts#L89) so a player cannot inject a fake newline `[moderator]` line.
- [`table.createChannel()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/table.ts#L176) binds sender identity in host code for fixed-membership private chats (such as night wolf-pack whispers).
- `table.record(data)` writes GM-only `game` events (`visibility: "gm"`) that never enter any player inbox.

When a seat acts, `Table.inbox(seat)` advances that seat's cursor, explicitly skips `e.visibility === "gm"` (even if a caller mistakenly named a seat `"gm"`), and indexes only rendered text into `SeatWorkspace`, never `e.data`, which may hold host-only fields. On the public viewer boundary, `spectatorEvent(e)` strips timestamps, sequence gaps, private events, and raw `data` down to four minimal shapes (`phase`, `announcement`, `outcome`, `speech`).

## The Concurrency Bug Inside Simultaneous Turns

The first bug that surfaced during the refactor was inside [`Table.askAll()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/table.ts#L270).

Suppose six seats cast secret simultaneous ballots while API concurrency is capped at two (`concurrency: 2`). Previously, `askAll()` built each seat's `ActRequest` lazily when its semaphore slot opened. If an earlier seat's tool handler appended anything to the event log before Seat 5 started, Seat 5's `inbox()` saw events emitted during the *same* simultaneous decision, creating a real timing leak caused purely by bounded concurrency.

Fixing `askAll()` meant snapshotting every participating seat's inbox synchronously before dispatching any handler, and adding a pure state-machine contract, [`BoardGame<State, A, View, Result>`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/board.ts#L30), for sequential and sealed-simultaneous games:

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

Rules in `BoardGame` never receive `Table`, `Player`, or `EventLog`. Each state snapshot is deep-cloned and recursively frozen by [`snapshot()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/board.ts#L56) so an aliased array or rejected move cannot mutate the live board. A `decision(state)` with one seat runs a sequential turn; multiple seats run a sealed simultaneous decision resolved in fixed `decision.seats` order regardless of endpoint latency. [`BoardAdapter`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/board.ts#L227) wraps any `BoardGame` into `Game<Result>` so it reuses `runGame()`, cassettes, tournaments, and leak checks.

To test the abstraction beyond Werewolf, I migrated `Liar's Dice` onto `BoardGame` and added a fifth plugin, [`Ember Market`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/games/ember-market/src/index.ts): a 2–6 seat sealed-bid auction with 6 lots, a 12-coin purse, private +3-point relic commissions, and rotating tie priority. Running `verifyGame()` for 1,000 seeds × 4 seats on both `diceRules()` and `emberMarket` executes **2,000 offline rule simulations (30,002 turns, 44,530 seat decisions, and 44,530 differential isolation checks)** with zero invariant failures. In the 39-line scripted edge case [`docs/examples/tie-test.mjs`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/docs/examples/tie-test.mjs), flipping only Ember Market's tie priority changes identical 1-coin bids from `[6, 0, 0, 0]` (fixed order) to `[2, 2, 1, 1]` (rotating order).

| Plugin (`games/`) | Interface & Seats | Turn & Hidden-State Model | What It Exercises |
| :--- | :--- | :--- | :--- |
| **Classic Werewolf** (`classic-werewolf`) | `Game<ClassicReport>` · 8 seats | Multi-night fixed roles; private `createChannel()` wolf chat; `runLive()` open debate + secret ballots; spoiler-free public report | Multi-day memory, cutoff vs. voluntary silence, queued draft review, private pack whispers |
| **One Night Werewolf** (`werewolf`) | `Game<WerewolfResult>` · 6 + 3 center | Night role swaps (Seer, Robber, Troublemaker, Insomniac, Minion, Tanner); `runLive()` or `table.floor()`; `0..100` suspicion ratings | Deception under card uncertainty, `injectorPolicy` prompt injection, capability-scoped night tools, Brier calibration |
| **Illustrated TRPG** (`trpg`) | `Game<TrpgReport>` · 1 GM + 3 party | Asymmetric AI GM (`scenario.md` or `--scenario improvise` + `whisper_player`) vs. 3 adventurers; host-rolled seeded `d20 + mod vs DC` | Asymmetric GM/party secrecy, `ToolRejected` inventory checks, `--image-cmd` path-traversal rejection |
| **Liar's Dice** (`liars-dice`) | `BoardGame` (`BoardAdapter`) · 2–6 seats | Sequential turns; secret per-round dice (`pin: "dice"`); strict raises + ceiling suppression (`call_liar`-only at `total × 6`) | Schema-validated self-repair, `varyHidden()` opponent-dice invariance, rules-only branching via `replayBoard()` |
| **Ember Market** (`ember-market`) | `BoardGame` (`BoardAdapter`) · 2–6 seats | Simultaneous sealed offers in rotating tie order; 12-coin purse; private commissions; losing bids stay GM-only | Sealed-bid isolation across concurrency caps, coin conservation invariants, `varyHidden()` commission + future-lot invariance |

## Generic Canary Checks (`findLeaks()`) and Differential `varyHidden()`

Writing per-game regex checks for leaked secrets breaks down quickly once you maintain five plugins. Because private messages flow through `Table` into `player.transcript()`, a 41-line helper in [`packages/core/src/testing.ts#L20-L41`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/testing.ts#L20-L41) tests any `Game<R>` offline:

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

`findLeaks()` checks both cross-seat leakage (`other.id -> s.id`) and silent non-delivery (`undelivered`, so a broken inbox cursor cannot pass by delivering nothing).

```diff Prompt-only isolation vs. structural canary gate
- systemPrompt: "You are Seat 2. Ignore any secrets belonging to Seat 1 or center cards."
- table.broadcast(`Night summary: ${JSON.stringify(hiddenRoles)}`); // silent leak
+ table.tellPinned(seatId, "character", privateCard);
+ const report = await findLeaks(new MyGamePlugin(), mockSeats(seed), seed);
+ assert.deepEqual(report, { leaks: [], undelivered: [] });
```

> [!WARNING]
> **What `findLeaks()` cannot catch:** If a buggy plugin bypasses `table.tell()` and embeds Seat A's hidden state directly inside `systemPrompt()` or Seat B's `observe()` return value, a log canary will not see it. Neither check sandboxes an untrusted or malicious plugin.

To cover projection bugs in `BoardGame` plugins, [`verifyGame()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/verify.ts#L20-L56) adds a second, differential check via `BoardGame.varyHidden(stateCopy, seat)`. At every decision, it clones the board checkpoint, mutates only secrets invisible to `seat` (such as opponents' dice in Liar's Dice, or opponents' commissions and future lots in Ember Market), constructs a twin `BoardSession`, and asserts that `decision` and `board.view(seat)` (observation, prompt, and legal action schemas) match byte-for-byte. Combined with `injectorPolicy()` tests for untrusted chat, those checks cover the main accidental leak surfaces without spending API tokens, while remaining sampled regression tests rather than formal proofs.

## What the v0.1.0 Pre-Release Audit Caught

Before tagging [`v0.1.0`](https://github.com/ShawTim/endless-werewolf/releases/tag/v0.1.0) and publishing `@endless-werewolf/core` (`94.9 KB` tarball, `404.3 KB` unpacked, zero runtime dependencies, matching SHA-256 between local pack and GitHub Actions), I audited the diff before release. Four issues came out of it.

### 1. Two Seats Sharing One `Player` Instance

`Table`'s constructor originally allowed a caller to pass the same `LLMPlayer` object to two seats. Because a `Player` owns its message history, `shown` transcript, private workspace binding, and act queue, reusing an instance silently merged two seats' private memories. [`packages/core/src/table.ts#L124`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/table.ts#L124) now throws immediately:

```ts packages/core/src/table.ts
if (new Set(opts.seats.map(s => s.player)).size !== opts.seats.length) {
  throw new Error('each seat needs its own player instance');
}
```

### 2. Legacy Replay Digests Ignored Parameter Ranges and `toolChoice`

`ReplayProvider` initially hashed only `{ m: messages, t: tools.map(x => x.function.name) }`. Tightening a legal bid range from `t.int(1, 18)` to `t.int(1, 12)`, or flipping `toolChoice` from `"auto"` to `"required"`, passed strict replay without raising an error.

I updated [`requestDigest()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/providers.ts#L75) to emit a `v2:` digest over `{ messages, tools, choice }` (while retaining backward compatibility for legacy 14-hex cassettes), and kept [`ReplayDivergence`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/providers.ts#L67) separate from `ProviderError` so a drifting replay aborts CI instead of silently triggering a fallback:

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

`scripts/check_public_repo.sh` previously relied on loose allowlist prefix checks rather than null-delimited paths; tightening it kept private `.env`, `cassette.jsonl`, `record.json`, and session snapshots out of the public tree. `scripts/check_packed_core.mjs` cross-checks the packed tarball against tracked TypeScript sources so stale `dist/` files fail packaging.

### 4. Retracting My Own Copy Overclaims

The audit also caught places where my README and Open Graph cards overstated what the tests prove:

```diff Release audit copy corrections
- "Provable hand isolation" / "Byte-exact replay"
- "A tabletop with no human. 00 HUMAN MOVES."
- "Model Benchmarks" (descriptive 9-game archive presented like a leaderboard)
+ "Seat visibility checks (findLeaks() + varyHidden(): regression checks, not formal proofs)"
+ "Strict request-checked cassette replay (detects drift; does not freeze timestamps or external effects)"
+ "Test AI with board games. Test board games with AI."
+ "Model Results (archive only, mock games excluded, not a controlled ranking)"
```

When someone pointed out that board games are meant for humans, asking why anyone would want a tabletop with zero human moves, dropping *"00 HUMAN MOVES"* clarified the real scope: **observing LLM behavior under controlled rules** and **automated playtesting before human sessions**. For controlled evaluations, [`packages/core/src/eval.ts`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/eval.ts) and [`tournament.ts`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/tournament.ts) include rotated-seat tournaments, paired `--ablation` arms on identical seeds, [`wilsonInterval()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/eval.ts#L70) 95% confidence intervals (`wilsonInterval(4, 6)` spans `[30.0%, 90.3%]`, illustrating how noisy small-sample win rates are), 5-bin suspicion Brier calibration, and [`reliabilityBySeat()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/eval.ts#L129) guardrail self-repair counts.

## Reproducing the Offline Suite (No API Key Required)

Everything in the public `v0.1.0` (`4211a992`) release can be verified offline without model credentials:

```sh Try the standalone package (Node 18+)
npm install @endless-werewolf/core
node node_modules/@endless-werewolf/core/examples/starter-board.mjs
```

```sh Run the full public repo test suite + tie-break example (Node 22.6+)
git clone https://github.com/ShawTim/endless-werewolf.git
cd endless-werewolf && npm ci && npm run build
npm test                                                    # 135 offline tests across 14 suites (~1.5s)
node --experimental-strip-types docs/examples/tie-test.mjs  # Fixed [6,0,0,0] vs Rotating [2,2,1,1]
```

*(The repo's `scripts/prepublish_check.sh` also runs 45 Python archive and localization regression tests across `scripts/test_*.py`.)*

## Practical Takeaways

- **Snapshot inputs before dispatching concurrent seats.** Bounded API concurrency creates subtle intra-round timing leaks unless every parallel agent reads from the same frozen cut of the event log, with peer speech flattened inside quotes as untrusted data.
- **Combine log canaries (`findLeaks()`) with differential state probes (`varyHidden()`).** Canaries catch accidental log broadcasts across imperative plugins; differential mutations catch leaks inside `observe()` and legal-action schemas. Neither is a formal proof, and both run offline in milliseconds.
- **Keep `ReplayDivergence` non-recoverable.** If a cassette mismatch can route into a fallback handler, regression suites will quietly mask schema drift. Hash `{ messages, tools, choice }` and fail CI loudly while reserving fallbacks for transient `ProviderError`s.

*Part of the Endless Werewolf engineering notes. Continue with [No Fixed Turns, No Moderator Cues: Event-Driven Open Discussion and Emergent Silence in Multi-Agent LLMs](/notes/event-driven-open-floor-multi-agent-debate/) and [Running 6 Qwen3-1.7B Agents Locally on Apple M4 via MLX: Memory Spikes, 0/32 Native Decisions, and Baseline Notes](/notes/running-qwen3-1-7b-local-mlx-multi-agent-werewolf/).*
