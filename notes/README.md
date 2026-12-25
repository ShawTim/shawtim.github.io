# Engineering Notes (`notes/`)

Zero-dependency static blog pipeline for `https://shawt.im/notes/`.

## Authoring a New Note

1. Add a Markdown file under `notes/src/<slug>.md` with YAML frontmatter:

```markdown
---
title: "Clear, Specific Technical Headline"
slug: "url-friendly-slug"
date: "2026-12-26"
updated: "2026-12-26"
description: "120-155 character concrete summary for SERPs, OG cards, and AI citations."
tags: ["tag-one", "tag-two"]
project: "PROJECT NAME · ARCHITECTURE"
repo: "https://github.com/ShawTim/<repo>"
---

Opening paragraph with concrete constraint + verifiable claim...
```

2. Build all HTML pages, `.md` twins, `/notes/` index, `/feed.xml`, `/feed.json`, `/sitemap.xml`, and `/llms.txt`:

```bash
node scripts/build-notes.mjs
npx -y tailwindcss@3 -c tailwind.config.js -i input.css -o styles.css --minify
```

3. Bump the `?v=...` query string on `styles.css` in `index.html` whenever `input.css` changes (Cloudflare caches `styles.css` for 4h), then re-run `node scripts/build-notes.mjs` so notes inherit the exact same CSS version.
