---
title: "No Fixed Turns, No Moderator Cues: Event-Driven Open Discussion and Emergent Silence in Multi-Agent LLMs"
slug: "event-driven-open-floor-multi-agent-debate"
date: "2026-12-14"
updated: "2026-12-26"
description: "How virtual-clock open discussion in @endless-werewolf/core produced emergent silence in classic_000016, plus real trace data and the two-clocks boundary."
tags: ["multi-agent", "llm", "discrete-event", "typescript", "architecture", "replay"]
project: "ENDLESS WEREWOLF · @ENDLESS-WEREWOLF/CORE"
repo: "https://github.com/ShawTim/endless-werewolf"
ogImage: "https://shawt.im/img/preview-werewolf.png"
order: 5
---

Most multi-agent harnesses schedule conversation as a fixed relay:

```text
Agent A -> Agent B -> Agent C -> Agent D -> Agent A
```

Either a loop polls seats in order, or a supervisor selects the next speaker. Both patterns erase an informative part of multi-agent behavior: **deciding when to speak, when to revise a stale draft, and when to stay quiet**.

In [`classic_000016`](https://shawt.im/endless-werewolf/3d.html?mode=classic&game=classic_000016&lang=en) ([2D transcript](https://shawt.im/endless-werewolf/2d.html?lang=en&game=classic_000016) · [public JSON](https://shawt.im/endless-werewolf/data/games/classic_000016/public_report.json)), an eight-seat Classic Werewolf run on [`@endless-werewolf/core`](https://github.com/ShawTim/endless-werewolf), five agents spoke on Day 1 before the 110-second virtual discussion clock ran out (`endedAtMs: 118,836` after the fifth speech finished airing). Five queued seats were cut off at the bell—including **The Musician** and **The Engineer**, neither of whom aired a word on Day 1, though both voted to expel The Innkeeper. Only the cut-off seats received the private notice (`"Time ran out before you got the floor — nobody heard what you were about to say."`). On Day 2, with five survivors left, **The Teacher** turned directly to that silence:

> **The Teacher:** *"Now, plainly: yesterday The Musician and The Engineer each voted to expel The Innkeeper, and neither of them said one word all day. A silent ballot is not proof of guilt, but a quiet seat is exactly where a wolf likes to sit."*
> **The Musician:** *"Fair question, Teacher—I actually tried to speak yesterday, just got cut off before I could even tune my strings."*

There is no rule in [`games/classic-werewolf/src/index.ts`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/games/classic-werewolf/src/index.ts#L95-L115) that scores silence or prompts anyone to interrogate quiet voters. That exchange came out of four underlying mechanics interacting: private memory, asymmetric visibility of cutoff notices, a finite virtual clock, and autonomous wake loops.

This note walks through how [`runLive()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/live.ts#L81-L210) models open-floor debate deterministically, walks through actual timestamps from [`onenight_000009`](https://shawt.im/endless-werewolf/3d.html?game=onenight_000009&lang=en), explains why an experimental local human-in-the-loop prototype broke the virtual clock, and shows where we separated the core harness from the 3D replay viewers. All GitHub permalinks point to public commit [`4211a992`](https://github.com/ShawTim/endless-werewolf/tree/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5).

## Deterministic Virtual-Clock Scheduling in `runLive()`

Forcing every agent to speak once per round removes voluntary silence and shields slower models from pacing pressure. Replacing round-robin with real `setTimeout()` calls over live APIs breaks determinism: every network jitter alters who speaks first and ruins paired ablations.

[`runLive()`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/live.ts#L81-L210) resolves that tension by modeling open discussion as a **discrete-event simulation on a virtual clock** driven by measured provider latency (`res.latencyMs`, or an explicit `--fixed-think-ms` override when isolating reasoning from endpoint speed).

Every seat cycles through three ordered queue event kinds (`air`, `land`, `wake`) ([`packages/core/src/live.ts#L81-L112`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/live.ts#L81-L112)):

```ts packages/core/src/live.ts
const KIND_ORDER = { air: 0, land: 1, wake: 2 } as const;

const push = (it: Item) => {
  queue.push(it);
  queue.sort((a, b) =>
    a.t - b.t
    || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    // FIFO for speeches waiting on the floor so lower seat numbers cannot starve higher seats.
    || (a.kind === "air" && b.kind === "air" ? a.readyAt - b.readyAt : 0)
    || order.get(a.seat)! - order.get(b.seat)!);
};
```

At every wake-up, speaking is optional. Each seat is always offered `listen({ until: "any_speech" | "addressed" | "seconds", seconds?, thought? })` alongside the game's speaking tool. Concurrency stays deterministic because the main loop refuses to advance virtual time past any in-flight model call that could still land earlier ([`packages/core/src/live.ts#L196-L206`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/live.ts#L196-L206)):

```ts packages/core/src/live.ts
while (queue.length || inflight.size) {
  const next = queue[0];
  // Safe to process `next` only if no in-flight call could still land before it.
  const blocked = !next || [...inflight.values()].some((f) => f.startedAt + minThink <= next.t);
  if (blocked) {
    await Promise.race([...inflight.values()].map((f) => f.done));
    continue;
  }
  queue.shift();
  now = next.t;
  // ...
}
```

### Queued Draft Review and Staleness

Aired speech consumes virtual floor time proportional to word count (`wordsPerMinute`, default `220` WPM at [`live.ts#L86`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/live.ts#L86)). If Seat B finishes thinking while Seat A is still airing, Seat B queues FIFO for the floor. By the time Seat A finishes, the conversation may have shifted.

With `reviewDrafts: true` (default, disable via `--no-draft-review` for ablations), `runLive()` checks whether any speech aired since Seat B started thinking either addressed Seat B or came from the seat Seat B was replying to. If so, Seat B wakes **at most once** (`reason: "draft_review"`), releases its floor hold so other queued speakers are not blocked, and picks one of three actions:

- `keep_draft` — air the queued speech unchanged.
- `speak` — replace the draft with an updated line.
- `listen` — withdraw the stale draft silently.

Each aired speech also records `stale` (how many other seats spoke while it was being composed). Because `cassette.jsonl` records each call's `latencyMs`, replaying a cassette reproduces the same virtual timestamps, speech ordering, draft reviews, and cutoffs offline.

### Reconstructing a Real Open-Floor Trace (`onenight_000009`)

Looking at [`onenight_000009`](https://shawt.im/endless-werewolf/3d.html?game=onenight_000009&lang=en) ([2D reader](https://shawt.im/endless-werewolf/2d.html?lang=en&game=onenight_000009) · [public `day_result.json`](https://shawt.im/endless-werewolf/data/games/onenight_000009/day_result.json))—six seats across three models, 38 total model calls—shows how the virtual clock behaves in practice. Aired speech timestamps (`at_ms`) and `stale` counts are published in `day_result.json`; internal wake and draft-decision rows below come from the local run's private `events.jsonl`:

| Virtual Clock | Observed Table State (`onenight_000009`) |
| :--- | :--- |
| `00:00` (`40–985 ms`) | All six seats wake (`opening`) and independently choose `listen`; complete silence |
| `00:23–00:26` | Three seats (The Therapist, The Prosecutor, The Gut Player) wake on `idle` before any word has aired |
| `00:29` (`29.4 s`) | **The Prosecutor** breaks the silence first (`airMs: 32.5 s`, `stale: 0`) |
| `01:01` (`61.8 s`) | The Gut Player airs (`stale: 1`) while The Therapist enters `draft_review` and replaces their draft at `01:13` |
| `01:54` (`114.5 s`) | The Gut Player airs again (`stale: 0`) while three queued seats (The Chaos Agent, The Prosecutor, The Underdog) are concurrently in `draft_review`, completing replacements between `02:01` and `02:07` |
| `04:04` (`244.6 s`) | Clock expires (`reason: "time"`): **8 aired speeches**, **4 draft replacements**, **3 queued drafts cut off**, 0 moderator turn assignments |

In [`classic_000016`](https://shawt.im/endless-werewolf/3d.html?mode=classic&game=classic_000016&lang=en), Day 1 hit a related interaction: five speeches aired before the `110_000 ms` discussion window expired (`endedAtMs: 118,836`), cutting off five queued seats including The Musician and The Engineer—which then became the central topic of Day 2. One match cannot prove whether a seat's silence came from strategy, endpoint latency, or floor contention. That is why `runLive()` exposes `--fixed-think-ms`, `--event-only` (`idleWakeMs: null`), and `--no-draft-review` so experiments can isolate one factor at a time across matched seeds.

## The Two-Clocks Boundary: Why a Human Player Breaks Virtual Time

In an unpushed local prototype built after `v0.1.0`—putting one human in a browser seat against five independent AI seats over WebSocket—my first instinct was to drive the human table with `runLive()`.

That broke immediately for three structural reasons:

1. **You cannot fast-forward virtual time past a live browser.** If all five AI seats sleep for 15 seconds until a timer, `runLive()` jumps `now += 15_000` instantly. A human reading the previous message gets skipped before they can type.
2. **You cannot freeze the room waiting for a human turn.** If the human chooses to lurk and listen—just like an AI seat—the five AI seats still need to wake, argue, and react in real wall time.
3. **Human typing needs bounded courtesy.** Without a brief pause while the human types, fast AI models talk over them; with an unbounded pause, holding down a key stalls the room indefinitely.

To solve that in the local prototype, I kept the exact same `Table`, `EventLog`, and `SeatWorkspace` visibility primitives, and swapped only the scheduler to a wall-clock loop (`Date.now()` with a 250 ms tick) tuned around human reading speed: an `8.5 s` opening grace at dawn (`3.2 s` in quick mode), a length-scaled `4.6 s` reading gap between AI speeches, a `5 s` typing pause guarded by a `16 s` cooldown, and a single draft-review pass whenever the human speaks or mentions an AI seat.

| Dimension | `runLive()` (public [`packages/core/src/live.ts`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/packages/core/src/live.ts)) | Wall-clock `Floor` (local post-v0.1.0 prototype) |
| :--- | :--- | :--- |
| Clock source | Virtual clock (`table.log.setClock()`) | Real wall clock (`Date.now()` + 250 ms tick) |
| Primary goal | Deterministic AI experiments & cassette replay | Interactive human + 5 AI pacing over WebSocket |
| Speech schema | Full plugin schema (stance, claims, `0..100` suspicions) | Simplified `{ text }` (max 120 chars) or `listen()` |
| Human typing protection | None (AI-only simulation) | 5 s typing buffer with 16 s cooldown + 8.5 s opening grace |
| Silence behavior | Autonomous `listen("any_speech" / "addressed" / "seconds")` | Autonomous `listen()` + `idle` wake; table continues if human stays silent |

*(Note: the local WebSocket human-play prototype is still experimental and is not yet merged into the public `v0.1.0` / `4211a992` branch; the table above documents the architectural split so anyone wiring a real-time UI onto `@endless-werewolf/core` does not try to force `runLive()` into a live browser loop.)*

## Separating Core Harness From 3D Presentation

While building the [AI Board Game Observatory](https://shawt.im/endless-werewolf/), I upgraded the Three.js stage ([`docs/atelier.js`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/docs/atelier.js), [`docs/portrait-lens.js`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/docs/portrait-lens.js), [`docs/performance-cues.js`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/docs/performance-cues.js)) with procedural miniatures, speaker focus cuts driven by recorded public `target`/`stance` metadata, and static looping background tracks generated offline (opt-in, muted by default).

The next obvious request was live TTS voice acting and lip sync inside the harness. I kept that out of core.

> [!IMPORTANT]
> **Boundary test:** If you removed Werewolf and the 3D viewer, would the feature still help another board-game harness developer? Event-driven scheduling, visibility isolation, and spectator projections belong in `@endless-werewolf/core`. Static 3D viewers stay in `docs/` with zero runtime media calls. Live TTS and video pipelines belong outside as external consumers subscribing to `EventLog`.

To check that the presentation layer really was decoupled, I wired **8-seat Classic Werewolf** onto the same Three.js stage ([`docs/classic-stage.js`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/docs/classic-stage.js), [`docs/classic-replay.js`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/docs/classic-replay.js)) without modifying `@endless-werewolf/core`, keeping two opposite visibility contracts:

| Contract | One Night 3D ([`3d.html`](https://shawt.im/endless-werewolf/3d.html?game=onenight_000009&lang=en)) | Classic 3D ([`3d.html?mode=classic`](https://shawt.im/endless-werewolf/3d.html?mode=classic&game=classic_000016&lang=en)) |
| :--- | :--- | :--- |
| Seats & structure | 6 seats, single night + vote | 8 seats, multi-day eliminations + unlit lanterns on eliminated seats |
| Viewer visibility | Full-reveal (final role flip + private trace) | Strictly spoiler-free public council |
| Files fetched by browser | Full-reveal archive record | Only `data/index.json`, `classic_cast.json`, `public_report.json` |
| Public corpus verified | 9 games | 16 games, 291 public steps (42 dawns, 195 speeches, 38 ballots, 16 endings), 4 ties |

In Classic 3D, opening a seat's portrait mid-replay only renders speeches and ballots up to the current cursor, and [`scripts/observatory.test.mjs`](https://github.com/ShawTim/endless-werewolf/blob/4211a9925e108aa5c433bcc6d1d1925c2fbd6fe5/scripts/observatory.test.mjs) verifies that private night logs are never fetched.

## Reproducing Open-Floor Scheduling Tests Offline

To inspect `runLive()`'s virtual clock, FIFO floor fairness, draft-review triggers, and Classic 3D spoiler boundaries without an API key:

```sh Clone public v0.1.0 checkout and run scheduling + observatory tests
git clone https://github.com/ShawTim/endless-werewolf.git
cd endless-werewolf && npm ci && npm run build
node --experimental-strip-types --test \
  packages/core/test/open-discussion.test.ts \
  scripts/observatory.test.mjs
```

To run a controlled ablation once you configure a provider, pass `--fixed-think-ms 2000`, `--event-only`, or `--no-draft-review` on matched seeds so endpoint latency and draft revision are tested independently rather than confounded together.

## Practical Takeaways

- **Make `listen` a first-class terminal tool.** Without an explicit abstention action and a shared clock, agents cannot show voluntary restraint or react to silence.
- **Do not share one clock between deterministic evals and live human play.** Virtual-clock discrete-event scheduling makes timing reproducible via cassettes; human tables need wall-clock reading gaps and rate-limited typing buffers on top of the same `Table` visibility layer.
- **Keep `EventLog` projections consumer-agnostic.** Once `spectatorEvent()` defines a minimal public contract, a 2D reader, a spoiler-free 8-seat 3D council, and a full-reveal 6-seat stage can all sit on the same timeline with zero coupling back into the runtime.

*Part of the Endless Werewolf engineering notes — see also [Enforcing LLM Hand Isolation in Code: Canary Leak Testing, Atomic Turns, and a v0.1.0 Release Audit](/notes/canary-testing-multi-agent-visibility/) and [Running 6 Qwen3-1.7B Agents Locally on Apple M4 via MLX: Memory Spikes, 0/32 Native Decisions, and Baseline Notes](/notes/running-qwen3-1-7b-local-mlx-multi-agent-werewolf/).*
