---
title: "No Fixed Turns, No Moderator Cues: Event-Driven Open Discussion and Emergent Silence in Multi-Agent LLMs"
slug: "event-driven-open-floor-multi-agent-debate"
date: "2026-12-22"
updated: "2026-12-26"
description: "How virtual-clock open discussion in @endless-werewolf/core created emergent silence, and why adding a human forced a wall-clock scheduler."
tags: ["multi-agent", "llm", "discrete-event", "typescript", "architecture", "websockets"]
project: "ENDLESS WEREWOLF · @ENDLESS-WEREWOLF/CORE"
repo: "https://github.com/ShawTim/endless-werewolf"
order: 5
---

Most multi-agent frameworks treat conversation like a relay race:

```text
Agent A -> Agent B -> Agent C -> Agent D -> Agent A
```

Either a loop polls seats in fixed order, or a supervisor agent points at whoever must talk next. Both designs hide one of the hardest questions in multi-agent engineering: **when should an agent decide to speak—and when should it stay silent?**

In `classic_000016`, an archived eight-seat Classic Werewolf run on [`@endless-werewolf/core`](https://github.com/ShawTim/endless-werewolf), something happened that a round-robin loop could never produce naturally. On Day 1, five agents spoke while the 110-second virtual discussion clock ran down. The Musician drafted a point, queued for the floor, and got cut off when time expired. Nobody heard him try. On Day 2, with five survivors left, the Teacher turned straight to him:

> **The Teacher:** *"yesterday The Musician and The Engineer each voted to expel The Innkeeper, and neither of them said one word all day. A silent ballot is not proof of guilt, but a quiet seat is exactly where a wolf likes to sit."*
> **The Musician:** *"Fair question, Teacher—I actually tried to speak yesterday, just got cut off before I could even tune my strings."*

Nowhere in `games/classic-werewolf/src/index.ts` is there a rule resembling `if (player.failedToSpeak) increaseSuspicion()`. That social beat emerged strictly from four mechanics interacting: private memory, asymmetric visibility (only the Musician received the private cutoff notice), a finite discussion clock, and autonomous wake loops.

This note explains how `runLive()` models open-floor debate deterministically on a virtual clock, why letting a real human join the table broke that virtual clock and forced a second wall-clock scheduler (`apps/play/floor.ts`), and where we drew the hard architectural line between core harness and 3D presentation.

## Why Round-Robin Hides Real Multi-Agent Dynamics

When a harness forces every agent to speak once per round, silence stops carrying information, overlapping assumptions disappear, and slower models get artificially shielded from conversation pacing. Conversely, if you replace round-robin with real `setTimeout()` calls across live LLM APIs, every network jitter changes who spoke first—making replay and paired ablations impossible.

`runLive()` (`packages/core/src/live.ts`) resolves both constraints by turning open discussion into a **discrete-event simulation on a virtual clock** driven by measured model latency (`res.latencyMs`, or an explicit `--fixed-think-ms` override when isolating reasoning from endpoint speed).

Every seat runs its own wake cycle over three ordered queue event types (`air`, `land`, `wake`):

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

At every wake-up, an agent is never forced to talk. Its offered terminal tools always include `listen({ until: "any_speech" | "addressed" | "seconds", seconds?, thought? })` alongside the game's speaking tool. Concurrency remains deterministic because the main loop refuses to advance the virtual clock past any in-flight call that could still land earlier:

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

Speaking takes virtual airtime proportional to word count (`wordsPerMinute`, default 220 WPM). If Agent B finishes thinking while Agent A is still talking, Agent B queues FIFO for the floor (`waitingForFloor`). By the time the floor clears, the conversation may have moved on.

When `reviewDrafts` is enabled (on by default, toggleable via `--no-draft-review` for paired ablations), `runLive()` checks whether any speech aired since Agent B started thinking either addressed Agent B or came from the target Agent B was replying to. If so, Agent B wakes **at most once** with `reason: "draft_review"`, releases its floor hold so other queued speakers are not blocked, and chooses among three actions:

- `keep_draft` — air the queued text unchanged.
- `speak` — replace the draft with a new line reflecting what just happened.
- `listen` — withdraw the stale draft silently so nobody ever knows it existed.

Every aired utterance also records `stale` (how many other seats' speeches aired while it was being composed). And because `cassette.jsonl` stores each call's exact `latencyMs`, replaying a live discussion reproduces the exact same virtual timestamps, speech ordering, draft reviews, and cutoffs offline.

### What a Real Open-Floor Trace Looks Like

Reconstructing the actual virtual-clock event log of `onenight_000009` (six AI players across three models, 38 total model calls) shows how far this diverges from turn-taking:

| Virtual Clock | Observed Table State (`onenight_000009`) |
| :--- | :--- |
| `00:12` | All six agents independently call `listen`; complete table silence |
| `00:28` | Before a single word has aired, three agents wake concurrently to think |
| `00:29` | The Inquisitor breaks the silence first |
| `00:57` | One speaking on air, two queued FIFO for the floor, three still listening |
| `01:58` | One speaking on air while three queued seats enter `draft_review` simultaneously |
| End of day | Eight aired speeches, four draft revisions, zero moderator turn assignments |

In `classic_000016` (eight seats, three days), Day 1 hit an even sharper interaction: six of seven living seats wanted to speak, one chose to listen, five entered concurrent draft review, and the Musician's queued speech was cut off at the 110-second bell—feeding directly into Day 2's suspicion. Importantly, a single-game observation cannot distinguish whether the Musician stayed quiet by strategy, endpoint latency, or floor contention—which is why `runLive()` exposes `--fixed-think-ms`, `--event-only` (`idleWakeMs: null`), and `--no-draft-review` to isolate each variable across matched seeds.

## The Two-Clocks Problem: What Broke When a Human Joined the Table

When I built the local playable prototype (`npm run play`, `apps/play/`, `127.0.0.1:8220`) where one human takes a seat against five independent AI players in One Night Werewolf, I initially wondered whether `runLive()` could drive it directly.

It could not. A discrete-event virtual clock breaks the moment a real human enters the loop:

1. **You cannot fast-forward virtual time past an open browser session.** If all five AI seats sleep for 15 seconds until `timer`, `runLive()` jumps `now += 15_000` instantly. A human reading the last speech gets steamrolled before they can touch the keyboard.
2. **You cannot freeze the room waiting for a human turn.** If the human chooses to lurk and listen—just as an AI seat can—the five AI seats still need to wake, argue, revise drafts, and react in real wall time.
3. **Human typing needs explicit floor courtesy without abusable stalls.** If an AI airs two speeches while a human is halfway through typing a rebuttal, the human feels ignored; if typing indefinitely resets the clock, a user can stall the room forever.

So `apps/play/floor.ts` implements a dedicated **wall-clock `Floor` scheduler** on top of the exact same `Table`, `EventLog`, and `SeatWorkspace` primitives:

```ts packages/core/src/live.ts vs. apps/play/floor.ts
// Virtual clock (packages/core/src/live.ts): deterministic AI experiments & replay
const blocked = !next || [...inflight.values()].some((f) => f.startedAt + minThink <= next.t);

// Wall clock (apps/play/floor.ts): human + 5 AI live table over WebSocket
export const speeds: Record<string, Pace> = {
  normal: { duration: 180000, grace: 8500, think: 4200, gap: 4600, idle: 19000 },
  quick:  { duration:  75000, grace: 3200, think: 2000, gap: 2200, idle: 10500 },
};
```

Look closely at the pacing numbers in `Floor` (`apps/play/floor.ts`):

- **Opening grace (`8.5s` normal / `3.2s` quick):** holds the floor briefly at dawn so the human can read their private night memory before the first AI blurts out an accusation.
- **Reading gap (`gap: 4.6s` scaled by message length up to 100 chars):** enforces breathing room between aired speeches so chat doesn't scroll faster than human reading speed.
- **Rate-limited typing grace (`typing()`):** when the browser signals typing, `Floor` pauses AI airing for `5,000 ms`, guarded by a `16,000 ms` cooldown (`typingAllowed`) so holding down a key cannot permanently silence the table.
- **Human-priority draft review:** if the human speaks—or mentions an AI's name—while an AI has a queued draft waiting for `nextSpeech`, that AI triggers one `review` act (`maxSteps: 2`) to rewrite, keep, or withdraw its draft before going on air.

| Dimension | `runLive()` (`packages/core/src/live.ts`) | `Floor` (`apps/play/floor.ts`) |
| :--- | :--- | :--- |
| Clock source | Virtual clock (`table.log.setClock()`) | Real wall clock (`Date.now()` + 250ms tick) |
| Primary goal | Deterministic AI experiments & cassette replay | Playable human + 5 AI pacing over WebSocket |
| Speech schema | Full plugin schema (stance, claims, `0..100` suspicions) | Simplified `{ text }` (max 120 chars) or `listen()` |
| Human typing protection | None (AI-only simulation) | 5s typing buffer with 16s cooldown + 8.5s opening grace |
| Silence behavior | Autonomous `listen(any_speech | addressed | seconds)` | Autonomous `listen()` + `idle` wake; table continues if human stays silent |

Both schedulers share the same core visibility boundary: the local WebSocket host (`apps/play/server.ts`) binds strictly to `127.0.0.1`, validates WebSocket origin, binds a random ticket to the human seat, keeps API keys strictly server-side, caps each LLM seat at 14 completions, and never writes private human runs into the public Observatory archive.

## Drawing the Boundary: Core vs. Presentation vs. External Consumers

During the same build cycle, I upgraded the Three.js stage (`docs/atelier.js`, `docs/valley.js`, `docs/portrait-lens.js`, `docs/performance-cues.js`, `docs/soundstage.js`) with procedural tabletop miniatures, depth-of-field speaker portraits, accusation shot/reverse-shot cuts driven strictly by recorded public `target`/`stance` metadata, and two static looping soundtracks generated offline during development (*Beneath the Star Chart* and *Dialogue at the Steeple*, opt-in muted by default).

Right after that, a tempting scope-creep question surfaced: *should we wire live TTS voice acting and lip sync into the harness?*

We drew a hard line and said **no**.

> [!IMPORTANT]
> **The boundary test:** *"If you removed Werewolf and the 3D viewer, would this feature still help another board-game developer?"* Event-driven scheduling, visibility isolation, and spectator projections belong in `@endless-werewolf/core`. Static 3D viewers and BGM stay in `docs/` with zero runtime generation calls. Live TTS, streaming overlays, and video pipelines belong outside as external consumers subscribing to `EventLog`.

To validate that presentation really was decoupled from core rules, I wired **8-seat Classic Werewolf** onto the *same* Three.js stage (`docs/classic-stage.js`, `docs/classic-figures.js`, `docs/classic-replay.js`) without changing a line of `@endless-werewolf/core` or game logic—while keeping two deliberately opposite visibility contracts:

| Contract | One Night 3D (`3d.html`) | Classic 3D (`3d.html?mode=classic`) |
| :--- | :--- | :--- |
| Seats & structure | 6 seats, single night + vote | 8 seats, multi-day eliminations + unlit lanterns on empty seats |
| Viewer visibility | Explicitly full-reveal (final role flip + private trace) | Strictly spoiler-free public council |
| Files fetched by browser | Full-reveal archive record | Only `data/index.json`, `classic_cast.json`, `public_report.json` |
| Verified corpus | 9 games | 16 games, 291 public steps, 38 ballots, 4 ties |

In Classic 3D, even opening a character's portrait mid-replay only shows speeches and ballots up to the current cursor—and automated browser tests assert that no night logs or hidden roles are ever fetched over the network.

## Takeaways for Multi-Agent Orchestration

1. **Treat `listen` (choosing not to act) as a first-class terminal tool.** Without an explicit abstention action and a shared clock, agents cannot exhibit realistic coordination, voluntary restraint, or emergent social cues from silence.
2. **Separate your deterministic research clock from your interactive human clock.** Virtual-clock discrete-event scheduling makes multi-agent timing reproducible via cassettes; human-in-the-loop sessions need wall-clock pacing, reading gaps, and rate-limited typing buffers over the exact same `Table` visibility layer.
3. **Keep core event logs consumer-agnostic.** Once `EventLog` and `spectatorEvent()` define a clean public projection, a CLI, a 2D reader, a spoiler-free 8-seat 3D stage, and an omniscient 6-seat stage can all share one timeline without dragging media dependencies into the runtime.

*Part of the Endless Werewolf engineering series — see also [Enforcing LLM Hand Isolation in Code: Canary Leak Testing, Atomic Turns, and a v0.1.0 Release Audit](/notes/canary-testing-multi-agent-visibility/) and [0% to 59.4% on Apple M4: What Running 6 Concurrent Qwen3-1.7B Agents Locally via MLX Actually Exposed](/notes/running-qwen3-1-7b-local-mlx-multi-agent-werewolf/).*
