---
title: "Same DOM, Three Physical Media: Rebuilding the CSS Zen Garden in 2026"
slug: "same-dom-three-skins-zero-framework"
date: "2026-12-17"
updated: "2026-12-26"
description: "How shawt.im morphs between an obsidian UI, monochrome TTY console, and Midori MD ruled notebook via one HTML class, View Transitions, and zero JS frameworks."
tags: ["css", "view-transitions", "web-platform", "architecture", "zero-deps"]
project: "SHAWT.IM · COLOPHON"
repo: "https://github.com/ShawTim/shawtim.github.io"
---

Most developer portfolios ship 400 KB of React hydration just to render a dark card grid with a light-mode toggle that flips two CSS variables. When I rebuilt `shawt.im`, I wanted the page itself to act as a verifiable engineering artifact: **one static HTML document, zero runtime JS frameworks, zero DOM mutations on theme switch, and three genuinely distinct physical media**.

Click **Dark · Console · Paper** in the header right now (or press `⌘P` for the hidden print stylesheet) and watch the same DOM nodes transform in place.

## The Constraint: Zero DOM Diff Across Three Media

Each skin targets a different medium without adding or removing a single element from the tree:

| Skin | Class on `<html>` | Physical Reference | Typography & Restraint |
| :--- | :--- | :--- | :--- |
| **Dark** | *(none)* | Obsidian hardware UI (Linear / Vercel) | Variable `Inter` + `JetBrains Mono`, 1px top-specular lighting, 16 intentional cyan signal points |
| **Console** | `html.showroom` | Monochrome phosphor TTY instrument | Forced monospace, 0px radii, `#33ff88` phosphor ink, grayscale thumbnails, live FPS & scroll HUD |
| **Paper** | `html.paper` | Midori MD ruled field notebook | 90% `Newsreader` print monograph + 10% `Caveat` vermilion stamps on warm `#f7f4ec` ruled cotton paper |
| **Print CV** | `@media print` | Typeset executive resume | Pure CSS (`0` bytes JS) overriding all three screen skins into black-on-white print typography |

> [!IMPORTANT]
> **The subtraction lesson on Paper mode:** The first draft of the ruled notebook skin used cursive handwriting fonts across every paragraph, bright royal-blue buttons, tilted sticky notes, and fake masking tape. It read like a school worksheet instead of an engineering artifact. Cutting handwriting back to 10% (section stamps, eyebrow, code-review signature) and pairing warm cotton paper with `Newsreader` serif immediately restored authority.

## Why Fonts Cost Zero Bytes Until Activated

Because `Newsreader` and `Caveat` are only referenced inside `html.paper` rules, modern browsers never download those `.woff2` files while a visitor stays in **Dark** or **Console** mode. `@font-face` rules are lazy-fetched strictly when a matching glyph needs rendering, giving the Paper notebook skin real editorial typography with zero LCP penalty on default load.

## Replacing a 1.87s Boot Curtain With View Transitions

An earlier version of the Console toggle hid the page behind a full-screen `#modeSwap` boot overlay for nearly two seconds. It looked theatrical, but it undermined the core engineering claim: hiding the DOM behind a black curtain forces visitors to take *"same DOM, different CSS"* on faith.

Wrapping the single class toggle inside `document.startViewTransition()` and animating `clip-path` on `::view-transition-new(root)` from the exact pointer coordinates lets visitors watch the same cards, borders, and typefaces morph live along an expanding 480ms radial wavefront:

```js index.html
function switchSkin(skin, originEvent) {
    const mode = normalizeSkin(skin);
    if (mode === currentSkin()) return;
    if (!document.startViewTransition || prefersReducedMotion) {
        setMode(mode);
        return;
    }
    const x = originEvent?.clientX || window.innerWidth - 96;
    const y = originEvent?.clientY || 40;
    const endRadius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y)
    );
    const transition = document.startViewTransition(() => setMode(mode));
    transition.ready.then(() => {
        document.documentElement.animate(
            { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${endRadius}px at ${x}px ${y}px)`] },
            { duration: 480, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', pseudoElement: '::view-transition-new(root)' }
        );
    }).catch(() => {});
}
```

Two mandatory details make this production-safe:

1. **Before-first-paint persistence:** A tiny synchronous `<script>` in `<head>` reads `localStorage` and sets `html.showroom` or `html.paper` before CSS finishes parsing, preventing any flash of the wrong skin on reload.
2. **Reduced-motion respect:** Under `prefers-reduced-motion: reduce`, `startViewTransition` is bypassed and `::view-transition-*` animations are disabled so the switch stays instantaneous without hiding content.

## Native Platform Primitives Over JS Listeners

Rather than pulling in scroll libraries or animation packages, the site delegates layout-sensitive interactions to modern CSS primitives with feature-detected fallbacks:

- **Compositor-only scroll progress:** `#scrollProgress` animates `transform: scaleX()` on `animation-timeline: scroll(root block)` instead of mutating `style.width` on every scroll frame.
- **Scroll-driven horizontal fade hints:** Registered `@property --fade-start` and `--fade-end` lengths drive edge masks via `animation-timeline: scroll(self inline)` so narrow mobile viewports show horizontal scrollability without JavaScript.
- **Container-queried capability matrix:** `.matrix-wrap` declares `container-type: inline-size` and switches table geometry at `@container (max-width: 640px)`, with 32×32px WCAG 2.5.8 hitboxes wrapping 10px visual dots.
- **Offscreen deferral:** Below-the-fold sections use `content-visibility: auto` paired with `contain-intrinsic-size: auto 600px`, while the Hero never starts at `opacity: 0` so LCP lands immediately.

## One Production Bug Worth Recording: Cloudflare 4h CSS Cache

When I externalized 39 KB of inline `<style>` out of `index.html` into the prebuilt `styles.css` (cutting `<head>` from 49.5 KB to 13.8 KB for cleaner LLM and crawler extraction), the first production deploy broke immediately for returning browsers.

```diff Production HTTP headers on shawt.im
- index.html  -> cf-cache-status: DYNAMIC   (updates immediately)
- styles.css  -> cache-control: max-age=14400 (cached 4 hours at edge & browser)
+ index.html  -> <link rel="stylesheet" href="/styles.css?v=20261226">
```

HTML updated immediately while returning browsers paired new markup against a four-hour-old stylesheet. Versioned query strings on both `styles.css` and `og-image.png` eliminated the mismatch across browsers, Cloudflare edge POPs, and social card scrapers.

## Agent-Native Publishing Pipeline

This `/notes/` section follows the same zero-dependency rule. A single Node.js script (`scripts/build-notes.mjs`, built purely on `node:fs` and `node:path`) compiles Markdown files in `notes/src/` into:

1. Three-skin static HTML articles with `TechArticle` and `BreadcrumbList` JSON-LD.
2. Raw `.md` twin files (`/notes/<slug>/index.md`) advertised via `<link rel="alternate" type="text/markdown">` for AI search engines and coding agents.
3. Valid `/feed.xml` (RSS 2.0), `/feed.json` (JSON Feed 1.1), `/sitemap.xml`, and auto-synced `/llms.txt` entries.

The rest of this ledger dives straight into the production repositories behind the headline claims, including three notes on **Gemini App2API** ([zero-dep HTTP/2 gateway](/notes/zero-dependency-http2-llm-gateway/), [streaming tool calls & 4 protocols](/notes/streaming-tool-calls-and-four-protocol-translation/), [prefix caching & upstream drift](/notes/prefix-caching-quota-control-and-upstream-drift/)) and three notes on **Endless Werewolf** ([canary hand isolation](/notes/canary-testing-multi-agent-visibility/), [event-driven open-floor debate](/notes/event-driven-open-floor-multi-agent-debate/), and [local Qwen3-1.7B on Apple M4 MLX](/notes/running-qwen3-1-7b-local-mlx-multi-agent-werewolf/)).
