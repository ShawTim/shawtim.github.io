#!/usr/bin/env node
/**
 * Zero-dependency static generator for shawt.im Engineering Notes (/notes/).
 *
 * Reads Markdown articles with YAML frontmatter from `notes/src/*.md` and emits:
 *   1. notes/<slug>/index.html  — 3-skin (Dark | Console | Paper) static HTML + TechArticle JSON-LD
 *   2. notes/<slug>/index.md    — clean Markdown twin for AI crawlers & coding agents
 *   3. notes/index.html         — Guillermo Rauch-inspired high-signal ledger index
 *   4. feed.xml                 — valid RSS 2.0 feed
 *   5. feed.json                — valid JSON Feed 1.1
 *   6. sitemap.xml              — synced root + child + all published note URLs
 *   7. llms.txt                 — auto-synced <!-- NOTES:START --> block (when present)
 *
 * Usage:
 *   node scripts/build-notes.mjs
 *   npx -y tailwindcss@3 -c tailwind.config.js -i input.css -o styles.css --minify
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'notes', 'src');
const OUT_DIR = path.join(ROOT, 'notes');
const SITE = 'https://shawt.im';
const CSS_VER = extractCssVersion();

function extractCssVersion() {
  try {
    const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const m = idx.match(/styles\.css(\?v=[a-zA-Z0-9_-]+)/);
    return m ? m[1] : '?v=20261226';
  } catch {
    return '?v=20261226';
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

function resolveProjectMeta(projectStr) {
  const raw = String(projectStr || '').split('·')[0].trim();
  const key = raw.toUpperCase();
  const canonical = {
    'GEMINI APP2API': 'Gemini App2API',
    'ENDLESS WEREWOLF': 'Endless Werewolf',
    'SHAWT.IM': 'shawt.im',
    'ZENCV.AI': 'ZenCV.ai',
    'CHAMEOW': 'ChaMeow'
  };
  const projectGroup = canonical[key] || (raw ? raw.replace(/\b\w+/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase()) : 'General');
  const projectSlug = projectGroup.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'general';
  return { projectGroup, projectSlug };
}

function parseFrontmatter(raw, filename) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!m) throw new Error(`Missing YAML frontmatter in ${filename}`);
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim();
    let val = trimmed.slice(colon + 1).trim();
    if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val
        .slice(1, -1)
        .split(',')
        .map((x) => x.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else if (val === 'true' || val === 'false') {
      meta[key] = val === 'true';
    } else {
      meta[key] = val.replace(/^["']|["']$/g, '');
    }
  }
  const body = m[2].trim();
  const slug = meta.slug || path.basename(filename, '.md');
  const words = body.replace(/```[\s\S]*?```/g, ' ').split(/\s+/).filter(Boolean).length;
  const readingTime = meta.readingTime || `${Math.max(1, Math.round(words / 220))} min read`;
  const project = meta.project || '';
  const { projectGroup, projectSlug } = resolveProjectMeta(project);
  return {
    title: meta.title || slug,
    slug,
    date: meta.date || new Date().toISOString().slice(0, 10),
    updated: meta.updated || meta.date || new Date().toISOString().slice(0, 10),
    description: meta.description || '',
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    project,
    projectGroup,
    projectSlug,
    repo: meta.repo || '',
    ogImage: meta.ogImage || `${SITE}/img/og-image.png${CSS_VER}`,
    order: meta.order ? Number(meta.order) : 99,
    draft: Boolean(meta.draft),
    words,
    readingTime,
    body,
    raw
  };
}

function renderInline(text) {
  // Extract inline code first so markdown inside backticks is untouched
  const slots = [];
  let s = text.replace(/`([^`]+)`/g, (_, code) => {
    const id = `\x00CODE${slots.length}\x00`;
    slots.push(`<code>${escapeHtml(code)}</code>`);
    return id;
  });

  s = escapeHtml(s);

  // Images ![alt](src)
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => (
    `<img src="${escapeHtml(src)}" alt="${alt}" loading="lazy" decoding="async">`
  ));

  // Links [label](url)
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const isExt = /^https?:\/\//.test(href) && !href.startsWith(SITE);
    const attrs = isExt ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a href="${href}"${attrs}>${label}</a>`;
  });

  // Bold & italic
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  // Restore inline code
  s = s.replace(/\x00CODE(\d+)\x00/g, (_, i) => slots[Number(i)]);
  return s;
}

function renderMarkdown(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  const toc = [];
  const usedIds = new Map();

  function uniqueId(text) {
    const base = slugify(text) || 'section';
    const n = usedIds.get(base) || 0;
    usedIds.set(base, n + 1);
    return n === 0 ? base : `${base}-${n + 1}`;
  }

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) { i++; continue; }

    // Optional raw HTML passthrough block for custom interactive widgets
    if (line.trim() === '<!-- html:start -->') {
      const htmlLines = [];
      i++;
      while (i < lines.length && lines[i].trim() !== '<!-- html:end -->') {
        htmlLines.push(lines[i]);
        i++;
      }
      i++;
      out.push(htmlLines.join('\n'));
      continue;
    }

    // Fenced code block ```lang
    const fence = line.match(/^```([a-zA-Z0-9_+-]*)\s*(.*)$/);
    if (fence) {
      const lang = (fence[1] || 'text').toLowerCase();
      const label = fence[2] ? `${lang} · ${fence[2]}` : lang;
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      const rawCode = codeLines.join('\n');
      let renderedCode;
      if (lang === 'diff') {
        renderedCode = codeLines.map((cl) => {
          const esc = escapeHtml(cl);
          if (cl.startsWith('+') && !cl.startsWith('+++')) return `<span class="diff-add">${esc}</span>`;
          if (cl.startsWith('-') && !cl.startsWith('---')) return `<span class="diff-del">${esc}</span>`;
          return esc;
        }).join('\n');
      } else {
        renderedCode = escapeHtml(rawCode);
      }
      out.push(
        `<div class="code-block">` +
        `<div class="code-head"><span>${escapeHtml(label)}</span><button type="button" class="cli-copy" data-copy-code aria-label="Copy code block">Copy</button></div>` +
        `<pre tabindex="0" role="region" aria-label="${escapeHtml(label)} code block"><code>${renderedCode}</code></pre>` +
        `</div>`
      );
      continue;
    }

    // Headings ## / ### / ####
    const hm = line.match(/^(#{2,4})\s+(.+)$/);
    if (hm) {
      const level = hm[1].length;
      const rawText = hm[2].trim();
      const id = uniqueId(rawText);
      if (level === 2 || level === 3) {
        toc.push({ level, id, text: rawText.replace(/[`*_]/g, '') });
      }
      out.push(`<h${level} id="${id}">${renderInline(rawText)}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      out.push('<hr>');
      i++;
      continue;
    }

    // Blockquote / GitHub-style Callout
    if (line.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        qLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const callout = qLines[0].match(/^\[!(NOTE|IMPORTANT|WARNING|TIP)\]$/i);
      let cls = '';
      let head = '';
      if (callout) {
        const kind = callout[1].toUpperCase();
        cls = kind === 'IMPORTANT' || kind === 'TIP' ? ' class="callout-important"' : kind === 'WARNING' ? ' class="callout-warning"' : '';
        head = `<span class="callout-title">${kind}</span>`;
        qLines.shift();
      }
      const inner = qLines.filter((l) => l.trim() !== '').map((l) => `<p>${renderInline(l)}</p>`).join('');
      out.push(`<blockquote${cls}>${head}${inner}</blockquote>`);
      continue;
    }

    // Markdown table (respects inline backticks and \| escapes inside cells)
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      const splitRow = (r) => {
        const s = r.trim().replace(/^\|/, '').replace(/\|$/, '');
        const cells = [];
        let cur = '';
        let inCode = false;
        for (let k = 0; k < s.length; k++) {
          const ch = s[k];
          if (ch === '\\' && s[k + 1] === '|' && !inCode) { cur += '|'; k++; continue; }
          if (ch === '`') { inCode = !inCode; cur += ch; continue; }
          if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
          cur += ch;
        }
        cells.push(cur.trim());
        return cells;
      };
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th scope="col">${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`).join('')}</tbody>`;
      out.push(`<div class="table-scroll" tabindex="0" role="region" aria-label="Data table"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^[-*]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Standalone image figure ![caption](src)
    const fig = line.trim().match(/^!\[([^\]]+)\]\(([^)]+)\)$/);
    if (fig) {
      out.push(
        `<figure><img src="${escapeHtml(fig[2])}" alt="${escapeHtml(fig[1])}" loading="lazy" decoding="async">` +
        `<figcaption>${escapeHtml(fig[1])}</figcaption></figure>`
      );
      i++;
      continue;
    }

    // Paragraph (join consecutive plain lines)
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{2,4}\s|```|>|[-*]\s|\d+\.\s|---|\*\*\*|<!-- html:start -->)/.test(lines[i])
    ) {
      pLines.push(lines[i].trim());
      i++;
    }
    out.push(`<p>${renderInline(pLines.join(' '))}</p>`);
  }

  return { html: out.join('\n'), toc };
}

function sharedShell({ title, description, canonical, ogType, ogImage, mdTwinUrl, articleMeta, jsonLd, activeNav, totalNotes, bodyHtml, extraScript }) {
  const mdLink = mdTwinUrl
    ? `\n    <link rel="alternate" type="text/markdown" href="${escapeHtml(mdTwinUrl)}" title="Markdown Source">`
    : '';
  const articleOgTags = articleMeta
    ? `\n    <meta property="article:published_time" content="${escapeHtml(articleMeta.published)}">` +
      `\n    <meta property="article:modified_time" content="${escapeHtml(articleMeta.modified)}">` +
      `\n    <meta property="article:author" content="${SITE}/">` +
      (articleMeta.section ? `\n    <meta property="article:section" content="${escapeHtml(articleMeta.section)}">` : '') +
      (articleMeta.tags || []).map((t) => `\n    <meta property="article:tag" content="${escapeHtml(t)}">`).join('')
    : '';
  const countBadge = totalNotes ? `<span class="nav-note-count">${totalNotes}</span>` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="dark">
    <meta name="referrer" content="strict-origin-when-cross-origin">
    <script>document.documentElement.classList.add('js');
    try {
        var m = localStorage.getItem('ui-mode');
        if (m === 'showroom') document.documentElement.classList.add('showroom');
        else if (m === 'paper') document.documentElement.classList.add('paper');
    } catch (e) {}</script>
    <title>${escapeHtml(title)}</title>
    <link rel="icon" type="image/x-icon" href="/favicon.ico">
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">

    <meta name="description" content="${escapeHtml(description)}">
    <link rel="canonical" href="${escapeHtml(canonical)}">
    <link rel="alternate" type="application/rss+xml" href="${SITE}/feed.xml" title="ShawTim Engineering Notes (RSS)">
    <link rel="alternate" type="application/feed+json" href="${SITE}/feed.json" title="ShawTim Engineering Notes (JSON Feed)">
    <link rel="alternate" type="text/markdown" href="${SITE}/llms.txt" title="LLM Context Index">${mdLink}

    <meta property="og:type" content="${ogType}">
    <meta property="og:site_name" content="ShawTim">
    <meta property="og:locale" content="en_US">
    <meta property="og:url" content="${escapeHtml(canonical)}">
    <meta property="og:title" content="${escapeHtml(title)}">
    <meta property="og:description" content="${escapeHtml(description)}">
    <meta property="og:image" content="${escapeHtml(ogImage)}">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta property="og:image:alt" content="${escapeHtml(title)}">${articleOgTags}

    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapeHtml(title)}">
    <meta name="twitter:description" content="${escapeHtml(description)}">
    <meta name="twitter:image" content="${escapeHtml(ogImage)}">
    <meta name="twitter:image:alt" content="${escapeHtml(title)}">

    <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
    <link rel="stylesheet" href="/styles.css${CSS_VER}">
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Caveat:wght@600&family=Inter:opsz,wght@14..32,400..700&family=JetBrains+Mono:wght@400;500;700&family=Newsreader:ital,opsz,wght@0,6..72,400..600;1,6..72,400..500&display=swap" rel="stylesheet">
</head>
<body class="text-zinc-100 min-h-screen selection:bg-cyan-500 selection:text-black">
    <a href="#main-content" class="skip-link">Skip to main content</a>
    <div id="scrollProgress" class="bg-cyan-400" aria-hidden="true"></div>

    <div class="sr-noise" aria-hidden="true"></div>
    <div class="sr-scan" aria-hidden="true"></div>
    <aside class="sr-side sr-side-l" aria-hidden="true">SHOWROOM — ENGINEERING NOTES — SAME DOM, DIFFERENT CSS — 2026 ©</aside>
    <aside class="sr-side sr-side-r" aria-hidden="true">SCROLL — <span id="srScrollPct">000%</span></aside>

    <header class="border-b border-white/10 bg-black/70 backdrop-blur-md sticky top-0 z-50">
        <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-20 flex items-center justify-between gap-2 sm:gap-4">
            <a href="/" class="flex items-center space-x-2.5 sm:space-x-3 shrink-0 group focus-visible:outline-2 focus-visible:outline-cyan-400 rounded-lg">
                <div class="w-9 h-9 sm:w-10 sm:h-10 rounded-lg border border-white/15 bg-white/[0.03] p-[2px] flex items-center justify-center group-hover:border-cyan-400/50 transition-colors">
                    <img src="/img/logo-256.webp" alt="ShawTim monogram logo" width="36" height="36" decoding="async" class="w-full h-full object-cover rounded-md">
                </div>
                <span class="font-mono font-bold text-lg sm:text-xl tracking-wider text-zinc-100">SHAWT<span class="text-cyan-400">.IM</span></span>
            </a>
            <nav aria-label="Primary" class="hidden md:flex space-x-8 text-sm font-medium text-zinc-400">
                <a href="/#shipped" class="hover:text-zinc-100 transition-colors">Systems</a>
                <a href="/#strengths" class="hover:text-zinc-100 transition-colors">Strengths</a>
                <a href="/notes/" ${activeNav === 'notes' ? 'aria-current="page" class="inline-flex items-center gap-1.5 text-cyan-400"' : 'class="inline-flex items-center gap-1.5 hover:text-zinc-100 transition-colors"'}>Notes${countBadge}</a>
                <a href="/#about" class="hover:text-zinc-100 transition-colors">About</a>
                <a href="/#contact" class="hover:text-zinc-100 transition-colors">Contact</a>
            </nav>
            <div class="flex items-center gap-2 sm:gap-3">
                <div class="skin-seg" role="group" aria-label="Page skin switcher — same DOM, 3 CSS skins">
                    <button type="button" data-skin="dark" aria-pressed="true">Dark</button>
                    <button type="button" data-skin="showroom" aria-pressed="false">Console</button>
                    <button type="button" data-skin="paper" aria-pressed="false">Paper</button>
                </div>
                <button type="button" id="mobileMenuBtn" class="md:hidden p-2 -mr-2 text-zinc-400 hover:text-zinc-100 transition-colors pressable" aria-label="Toggle navigation menu" aria-expanded="false" aria-controls="mobileMenu">
                    <svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" class="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h16" />
                    </svg>
                </button>
            </div>
        </div>
        <div id="mobileMenu" class="hidden md:hidden border-t border-white/10 bg-black/95">
            <nav aria-label="Mobile navigation" class="px-4 py-4 flex flex-col space-y-4 text-sm font-medium text-zinc-400">
                <a href="/#shipped" class="hover:text-zinc-100 transition-colors">Systems</a>
                <a href="/#strengths" class="hover:text-zinc-100 transition-colors">Strengths</a>
                <a href="/notes/" aria-current="page" class="inline-flex items-center gap-1.5 text-cyan-400">Notes${countBadge}</a>
                <a href="/#about" class="hover:text-zinc-100 transition-colors">About</a>
                <a href="/#contact" class="hover:text-zinc-100 transition-colors">Contact</a>
            </nav>
        </div>
    </header>

    <main id="main-content" tabindex="-1">
${bodyHtml}
    </main>

    <footer class="defer-section py-12 border-t border-white/[0.06] bg-black/75 mt-16">
        <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col md:flex-row justify-between items-start md:items-center gap-4 text-xs font-mono text-zinc-400">
            <div>
                <a href="/" class="font-bold text-zinc-100">SHAWT<span class="text-cyan-400">.IM</span></a>
                <span class="ml-3">Proof first. Claims annotate evidence.</span>
            </div>
            <div class="flex flex-wrap items-center gap-4">
                <a href="/notes/" class="hover:text-cyan-400">All Notes</a>
                <a href="/feed.xml" class="hover:text-cyan-400">RSS</a>
                <a href="/feed.json" class="hover:text-cyan-400">JSON Feed</a>
                <a href="/llms.txt" class="hover:text-cyan-400">llms.txt</a>
                <a href="https://github.com/ShawTim" target="_blank" rel="me noopener noreferrer" class="hover:text-cyan-400">GitHub ↗</a>
            </div>
        </div>
    </footer>

    <script>
        (function () {
            const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const docEl = document.documentElement;
            const skinBtns = Array.from(document.querySelectorAll('.skin-seg button[data-skin]'));
            const iconLinks = Array.from(document.querySelectorAll('link[rel~="icon"]'));
            const origIcons = iconLinks.map((l) => l.getAttribute('href'));
            const SR_ICON = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' fill='%23060706'/><rect x='18' y='18' width='64' height='64' fill='%2333ff88'/></svg>";
            const PP_ICON = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' fill='%23fafaf9'/><rect x='18' y='18' width='64' height='64' fill='%23111113'/></svg>";
            const cur = () => docEl.classList.contains('showroom') ? 'showroom' : docEl.classList.contains('paper') ? 'paper' : 'dark';
            function apply(mode) {
                docEl.classList.toggle('showroom', mode === 'showroom');
                docEl.classList.toggle('paper', mode === 'paper');
                skinBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-skin') === mode)));
                iconLinks.forEach((l, i) => l.setAttribute('href', mode === 'showroom' ? SR_ICON : mode === 'paper' ? PP_ICON : origIcons[i]));
                try { localStorage.setItem('ui-mode', mode === 'dark' ? 'portfolio' : mode); } catch (e) {}
            }
            skinBtns.forEach((btn) => btn.addEventListener('click', (e) => {
                const next = btn.getAttribute('data-skin');
                if (next === cur()) return;
                if (!document.startViewTransition || prefersReduced) { apply(next); return; }
                const x = e.clientX || window.innerWidth - 96, y = e.clientY || 40;
                const r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
                const t = document.startViewTransition(() => apply(next));
                t.ready.then(() => docEl.animate(
                    { clipPath: [\`circle(0px at \${x}px \${y}px)\`, \`circle(\${r}px at \${x}px \${y}px)\`] },
                    { duration: 480, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', pseudoElement: '::view-transition-new(root)' }
                )).catch(() => {});
            }));
            apply(cur());

            // Scroll progress fallback + Showroom scroll %
            const bar = document.getElementById('scrollProgress');
            const pctEl = document.getElementById('srScrollPct');
            const nativeTl = window.CSS && CSS.supports && CSS.supports('animation-timeline', 'scroll()');
            window.addEventListener('scroll', () => {
                const max = docEl.scrollHeight - window.innerHeight;
                const p = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
                if (bar && !nativeTl) bar.style.transform = \`scaleX(\${p})\`;
                if (pctEl && docEl.classList.contains('showroom')) pctEl.textContent = String(Math.round(p * 100)).padStart(3, '0') + '%';
            }, { passive: true });

            // Mobile menu
            const btn = document.getElementById('mobileMenuBtn'), menu = document.getElementById('mobileMenu');
            if (btn && menu) {
                const close = (rf) => { if (menu.classList.contains('hidden')) return; menu.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); if (rf) btn.focus(); };
                btn.addEventListener('click', () => { const h = menu.classList.toggle('hidden'); btn.setAttribute('aria-expanded', String(!h)); });
                document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(true); });
            }

            // Copy buttons on code blocks
            document.querySelectorAll('[data-copy-code]').forEach((b) => {
                b.addEventListener('click', () => {
                    const code = b.closest('.code-block')?.querySelector('pre code')?.textContent;
                    if (!code || !navigator.clipboard) return;
                    navigator.clipboard.writeText(code).then(() => {
                        b.textContent = 'Copied ✓'; b.setAttribute('data-copied', 'true');
                        setTimeout(() => { b.textContent = 'Copy'; b.removeAttribute('data-copied'); }, 1600);
                    }).catch(() => {});
                });
            });
        })();
    </script>${extraScript ? `\n    <script>\n${extraScript}\n    </script>` : ''}
</body>
</html>
`;
}

function buildArticlePage(post, prevPost, nextPost, totalNotes) {
  const { html, toc } = renderMarkdown(post.body);
  const canonical = `${SITE}/notes/${post.slug}/`;
  const mdTwinUrl = `${SITE}/notes/${post.slug}/index.md`;
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'TechArticle',
        '@id': `${canonical}#article`,
        headline: post.title,
        description: post.description,
        url: canonical,
        datePublished: post.date,
        dateModified: post.updated,
        inLanguage: 'en',
        wordCount: post.words,
        articleSection: post.projectGroup,
        keywords: post.tags.join(', '),
        image: post.ogImage,
        ...(post.repo ? { isBasedOn: { '@type': 'SoftwareSourceCode', codeRepository: post.repo } } : {}),
        author: { '@type': 'Person', '@id': `${SITE}/#person`, name: 'ShawTim', url: `${SITE}/` },
        publisher: { '@type': 'Person', '@id': `${SITE}/#person`, name: 'ShawTim', url: `${SITE}/` },
        mainEntityOfPage: { '@type': 'WebPage', '@id': canonical }
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'ShawTim', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: 'Notes', item: `${SITE}/notes/` },
          { '@type': 'ListItem', position: 3, name: post.title, item: canonical }
        ]
      }
    ]
  };

  const tocHtml = toc.length > 1
    ? `<aside class="hidden lg:block sticky top-28 self-start">
            <p class="text-[11px] font-mono uppercase tracking-widest text-zinc-400 mb-3">On this page</p>
            <nav aria-label="Table of contents" class="note-toc">
                ${toc.map((t) => `<a href="#${t.id}" class="${t.level === 3 ? 'toc-sub' : ''}">${escapeHtml(t.text)}</a>`).join('\n                ')}
            </nav>
            <div class="mt-6 pt-5 border-t border-white/[0.08] font-mono text-[11px] space-y-2 text-zinc-400">
                <div><a href="./index.md" class="hover:text-cyan-400">View raw Markdown (.md) ↗</a></div>
                ${post.repo ? `<div><a href="${escapeHtml(post.repo)}" target="_blank" rel="noopener noreferrer" class="hover:text-cyan-400">Inspect source repo ↗</a></div>` : ''}
            </div>
        </aside>`
    : '';

  const tagsHtml = post.tags.map((t) => `<a href="/notes/?tag=${encodeURIComponent(t)}" class="stack-tag px-2.5 py-0.5 rounded-md bg-white/[0.03] border border-white/10 hover:border-cyan-400/40 text-zinc-300 hover:text-cyan-300 text-[11px] font-mono transition-colors">#${escapeHtml(t)}</a>`).join(' ');

  const pagerHtml = (prevPost || nextPost)
    ? `<nav aria-label="Adjacent notes" class="mt-16 pt-8 border-t border-white/10 grid grid-cols-1 sm:grid-cols-2 gap-4 font-mono text-xs">
            <div>${prevPost ? `<a href="/notes/${prevPost.slug}/" class="surface-card block rounded-xl p-4"><span class="text-zinc-400 block mb-1">&larr; Older note</span><span class="text-zinc-100 font-semibold">${escapeHtml(prevPost.title)}</span></a>` : ''}</div>
            <div class="sm:text-right">${nextPost ? `<a href="/notes/${nextPost.slug}/" class="surface-card block rounded-xl p-4"><span class="text-zinc-400 block mb-1">Newer note &rarr;</span><span class="text-zinc-100 font-semibold">${escapeHtml(nextPost.title)}</span></a>` : ''}</div>
        </nav>`
    : '';

  const bodyHtml = `        <article class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-12 pb-8">
            <div class="mb-8 font-mono text-xs text-zinc-400 flex flex-wrap items-center gap-2">
                <a href="/notes/" class="hover:text-cyan-400">&larr; All Engineering Notes</a>
                <span aria-hidden="true">·</span>
                <time datetime="${escapeHtml(post.date)}">${escapeHtml(post.date)}</time>
                <span aria-hidden="true">·</span>
                <span>${escapeHtml(post.readingTime)}</span>
                <span aria-hidden="true">·</span>
                <a href="./index.md" class="hover:text-cyan-400">.md</a>
                ${post.repo ? `<span aria-hidden="true">·</span><a href="${escapeHtml(post.repo)}" target="_blank" rel="noopener noreferrer" class="text-cyan-400 hover:underline">Source repo ↗</a>` : ''}
            </div>

            <header class="max-w-3xl mb-12 pb-8 border-b border-white/10">
                ${post.project ? `<p class="hero-eyebrow text-xs font-mono uppercase tracking-widest text-zinc-400 mb-3">${escapeHtml(post.project)}</p>` : ''}
                <h1 class="text-3xl sm:text-4xl lg:text-[2.65rem] font-bold tracking-tight leading-[1.12] text-zinc-50 mb-4">${escapeHtml(post.title)}</h1>
                <p class="text-base sm:text-lg text-zinc-300 leading-relaxed mb-5">${escapeHtml(post.description)}</p>
                <div class="flex flex-wrap gap-1.5">${tagsHtml}</div>
            </header>

            <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_16rem] gap-12 lg:gap-16 items-start">
                <div class="prose-note">
${html}
                    ${pagerHtml}
                </div>
                ${tocHtml}
            </div>
        </article>`;

  return sharedShell({
    title: `${post.title} — ShawTim`,
    description: post.description,
    canonical,
    ogType: 'article',
    ogImage: post.ogImage,
    mdTwinUrl,
    articleMeta: {
      published: `${post.date}T00:00:00Z`,
      modified: `${post.updated}T00:00:00Z`,
      section: post.projectGroup,
      tags: post.tags
    },
    jsonLd,
    activeNav: 'notes',
    totalNotes,
    bodyHtml
  });
}

function buildIndexPage(posts) {
  const canonical = `${SITE}/notes/`;
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Blog',
    '@id': `${canonical}#blog`,
    name: 'ShawTim Engineering Notes',
    description: 'Deep-dive architecture notes, invariants, and postmortems from shipping zero-dependency AI infrastructure, multi-agent harnesses, and fail-closed products.',
    url: canonical,
    author: { '@type': 'Person', '@id': `${SITE}/#person`, name: 'ShawTim', url: `${SITE}/` },
    blogPost: posts.map((p) => ({
      '@type': 'TechArticle',
      headline: p.title,
      url: `${SITE}/notes/${p.slug}/`,
      datePublished: p.date,
      dateModified: p.updated,
      articleSection: p.projectGroup,
      keywords: p.tags.join(', ')
    }))
  };

  // Build project filter groups automatically from posts (sorted by count desc, then first seen)
  const projMap = new Map();
  for (const p of posts) {
    const existing = projMap.get(p.projectSlug);
    if (existing) existing.count += 1;
    else projMap.set(p.projectSlug, { slug: p.projectSlug, name: p.projectGroup, count: 1 });
  }
  const projects = Array.from(projMap.values()).sort((a, b) => b.count - a.count);

  const filterBar = `
            <div class="notes-filter-bar" role="group" aria-label="Filter notes by project">
                <button type="button" class="filter-pill" data-filter-project="all" aria-pressed="true">All <span class="fp-count">${posts.length}</span></button>
                ${projects.map((pr) => `<button type="button" class="filter-pill" data-filter-project="${escapeHtml(pr.slug)}" aria-pressed="false">${escapeHtml(pr.name)} <span class="fp-count">${pr.count}</span></button>`).join('\n                ')}
            </div>
            <div id="notesFilterStatus" class="notes-filter-status" hidden aria-live="polite">
                <span id="notesFilterLabel"></span>
                <button type="button" id="notesFilterClear" class="notes-filter-clear">Clear filter</button>
            </div>`;

  const rows = posts.map((p) => {
    const visibleTags = p.tags.slice(0, 3);
    const tagButtons = visibleTags.map((t) => `<button type="button" class="note-tag-pill" data-filter-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`).join('');
    return `
                <article class="note-row" data-project="${escapeHtml(p.projectSlug)}" data-tags="${escapeHtml(p.tags.join(','))}">
                    <time class="nr-date" datetime="${escapeHtml(p.date)}">${escapeHtml(p.date)}</time>
                    <div>
                        ${p.project ? `<button type="button" class="nr-project" data-filter-project="${escapeHtml(p.projectSlug)}" title="Filter by ${escapeHtml(p.projectGroup)}">${escapeHtml(p.project)}</button>` : ''}
                        <a href="/notes/${p.slug}/" class="nr-link">
                            <div class="nr-title">${escapeHtml(p.title)}</div>
                            <p class="nr-desc">${escapeHtml(p.description)}</p>
                        </a>
                        ${tagButtons ? `<div class="nr-tags" aria-label="Topics">${tagButtons}</div>` : ''}
                    </div>
                    <a href="/notes/${p.slug}/" class="nr-meta">${escapeHtml(p.readingTime)} &rarr;</a>
                </article>`;
  }).join('\n');

  const bodyHtml = `        <section class="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 pt-14 pb-12">
            <div class="sec-head mb-6">
                <span class="sec-num" aria-hidden="true">00</span>
                <div>
                    <p class="hero-eyebrow text-xs font-mono uppercase tracking-widest text-zinc-400 mb-2">ENGINEERING NOTES &amp; POSTMORTEMS</p>
                    <h1 class="sec-title text-3xl sm:text-4xl font-bold text-zinc-100">Invariants, tradeoffs, and production teardowns</h1>
                </div>
            </div>
            <p class="text-sm sm:text-base text-zinc-400 max-w-2xl mb-8 leading-relaxed">
                Long-form architecture write-ups grounded in live repositories and shipped systems. Every note publishes alongside a raw <code class="text-zinc-200 font-mono text-xs">.md</code> twin for agents and subscribable <a href="/feed.xml" class="text-cyan-400 hover:underline">RSS</a> / <a href="/feed.json" class="text-cyan-400 hover:underline">JSON</a> feeds.
            </p>${filterBar}
            <div class="notes-ledger" id="notesLedger">
${rows}
            </div>
        </section>`;

  const filterScript = `        (function () {
            const rows = Array.from(document.querySelectorAll('#notesLedger .note-row'));
            const projBtns = Array.from(document.querySelectorAll('.notes-filter-bar [data-filter-project]'));
            const inlineProjBtns = Array.from(document.querySelectorAll('#notesLedger [data-filter-project]'));
            const tagBtns = Array.from(document.querySelectorAll('#notesLedger [data-filter-tag]'));
            const statusBar = document.getElementById('notesFilterStatus');
            const statusLabel = document.getElementById('notesFilterLabel');
            const clearBtn = document.getElementById('notesFilterClear');
            let activeProject = 'all';
            let activeTag = '';

            function render(syncUrl) {
                let shown = 0;
                rows.forEach((row) => {
                    const matchProj = activeProject === 'all' || row.dataset.project === activeProject;
                    const tags = (row.dataset.tags || '').split(',').filter(Boolean);
                    const matchTag = !activeTag || tags.includes(activeTag);
                    const vis = matchProj && matchTag;
                    row.hidden = !vis;
                    if (vis) shown++;
                });
                projBtns.forEach((b) => {
                    const on = !activeTag && b.dataset.filterProject === activeProject;
                    b.setAttribute('aria-pressed', String(on));
                });
                tagBtns.forEach((b) => {
                    b.classList.toggle('is-active', Boolean(activeTag && b.dataset.filterTag === activeTag));
                });
                if (statusBar && statusLabel) {
                    if (activeTag || activeProject !== 'all') {
                        const parts = [];
                        if (activeProject !== 'all') {
                            const matchBtn = projBtns.find((b) => b.dataset.filterProject === activeProject);
                            parts.push('project: ' + (matchBtn ? matchBtn.childNodes[0].textContent.trim() : activeProject));
                        }
                        if (activeTag) parts.push('tag: #' + activeTag);
                        statusLabel.textContent = 'Showing ' + shown + ' of ' + rows.length + ' notes · ' + parts.join(' · ');
                        statusBar.hidden = false;
                    } else {
                        statusBar.hidden = true;
                    }
                }
                if (syncUrl && window.history && history.replaceState) {
                    const url = new URL(window.location.href);
                    if (activeProject !== 'all') url.searchParams.set('project', activeProject); else url.searchParams.delete('project');
                    if (activeTag) url.searchParams.set('tag', activeTag); else url.searchParams.delete('tag');
                    history.replaceState(null, '', url.pathname + url.search);
                }
            }

            projBtns.concat(inlineProjBtns).forEach((b) => {
                b.addEventListener('click', () => {
                    const next = b.dataset.filterProject || 'all';
                    activeProject = (activeProject === next && next !== 'all') ? 'all' : next;
                    activeTag = '';
                    render(true);
                });
            });
            tagBtns.forEach((b) => {
                b.addEventListener('click', () => {
                    const next = b.dataset.filterTag || '';
                    activeTag = activeTag === next ? '' : next;
                    activeProject = 'all';
                    render(true);
                });
            });
            if (clearBtn) clearBtn.addEventListener('click', () => { activeProject = 'all'; activeTag = ''; render(true); });

            const params = new URLSearchParams(window.location.search);
            const initProj = params.get('project');
            const initTag = params.get('tag');
            if (initProj && projBtns.some((b) => b.dataset.filterProject === initProj)) activeProject = initProj;
            if (initTag) activeTag = initTag;
            render(false);
        })();`;

  return sharedShell({
    title: 'Engineering Notes — ShawTim',
    description: 'Architecture teardowns, invariants, and postmortems by ShawTim: zero-dependency HTTP/2 LLM gateways, multi-agent eval harnesses, and fail-closed systems.',
    canonical,
    ogType: 'website',
    ogImage: `${SITE}/img/og-image.png${CSS_VER}`,
    mdTwinUrl: null,
    articleMeta: null,
    jsonLd,
    activeNav: 'notes',
    totalNotes: posts.length,
    bodyHtml,
    extraScript: filterScript
  });
}

function buildRss(posts) {
  const updated = posts[0]?.updated || new Date().toISOString().slice(0, 10);
  const items = posts.map((p) => `    <item>
      <title>${escapeXml(p.title)}</title>
      <link>${SITE}/notes/${p.slug}/</link>
      <guid isPermaLink="true">${SITE}/notes/${p.slug}/</guid>
      <pubDate>${new Date(`${p.date}T00:00:00Z`).toUTCString()}</pubDate>
      <description>${escapeXml(p.description)}</description>
      ${Array.from(new Set([p.projectGroup, ...p.tags])).map((t) => `<category>${escapeXml(t)}</category>`).join('\n      ')}
    </item>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>ShawTim — Engineering Notes</title>
    <link>${SITE}/notes/</link>
    <atom:link href="${SITE}/feed.xml" rel="self" type="application/rss+xml"/>
    <description>Architecture teardowns, invariants, and postmortems from shipping zero-dependency AI infrastructure, multi-agent harnesses, and fail-closed systems.</description>
    <language>en-us</language>
    <lastBuildDate>${new Date(`${updated}T00:00:00Z`).toUTCString()}</lastBuildDate>
${items}
  </channel>
</rss>
`;
}

function buildJsonFeed(posts) {
  return JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'ShawTim — Engineering Notes',
    home_page_url: `${SITE}/notes/`,
    feed_url: `${SITE}/feed.json`,
    description: 'Architecture teardowns, invariants, and postmortems from shipping zero-dependency AI infrastructure, multi-agent harnesses, and fail-closed systems.',
    authors: [{ name: 'ShawTim', url: `${SITE}/` }],
    language: 'en',
    items: posts.map((p) => ({
      id: `${SITE}/notes/${p.slug}/`,
      url: `${SITE}/notes/${p.slug}/`,
      title: p.title,
      summary: p.description,
      content_text: p.body,
      date_published: `${p.date}T00:00:00Z`,
      date_modified: `${p.updated}T00:00:00Z`,
      tags: p.tags
    }))
  }, null, 2) + '\n';
}

function buildSitemap(posts) {
  const latest = posts[0]?.updated || '2026-12-26';
  const urls = [
    { loc: `${SITE}/`, lastmod: latest },
    { loc: `${SITE}/notes/`, lastmod: latest },
    ...posts.map((p) => ({ loc: `${SITE}/notes/${p.slug}/`, lastmod: p.updated })),
    { loc: `${SITE}/endless-werewolf/`, lastmod: '2026-12-25' },
    { loc: `${SITE}/chess3d/`, lastmod: '2026-12-25' }
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `    <url>\n        <loc>${u.loc}</loc>\n        <lastmod>${u.lastmod}</lastmod>\n    </url>`).join('\n')}
</urlset>
`;
}

function syncLlmsTxt(posts) {
  const llmsPath = path.join(ROOT, 'llms.txt');
  if (!fs.existsSync(llmsPath)) return;
  const current = fs.readFileSync(llmsPath, 'utf8');
  const start = '<!-- NOTES:START -->';
  const end = '<!-- NOTES:END -->';
  const lines = [
    start,
    '## Engineering Notes (Long-Form Write-Ups + Markdown Twins)',
    '',
    `- [All Engineering Notes](${SITE}/notes/) ([RSS](${SITE}/feed.xml) · [JSON Feed](${SITE}/feed.json))`,
    ...posts.map((p) => `- [${p.title}](${SITE}/notes/${p.slug}/) ([raw .md](${SITE}/notes/${p.slug}/index.md)): ${p.description}`),
    end
  ].join('\n');

  if (current.includes(start) && current.includes(end)) {
    const updated = current.replace(new RegExp(`${start}[\\s\\S]*?${end}`), lines);
    fs.writeFileSync(llmsPath, updated);
  }
}

function main() {
  if (!fs.existsSync(SRC_DIR)) {
    console.error(`Source directory not found: ${SRC_DIR}`);
    process.exit(1);
  }
  const files = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.md')).sort();
  const posts = files
    .map((f) => parseFrontmatter(fs.readFileSync(path.join(SRC_DIR, f), 'utf8'), f))
    .filter((p) => !p.draft)
    .sort((a, b) => b.date.localeCompare(a.date) || a.order - b.order || a.slug.localeCompare(b.slug));

  fs.mkdirSync(OUT_DIR, { recursive: true });

  posts.forEach((post, idx) => {
    const postDir = path.join(OUT_DIR, post.slug);
    fs.mkdirSync(postDir, { recursive: true });
    const newer = idx > 0 ? posts[idx - 1] : null;
    const older = idx < posts.length - 1 ? posts[idx + 1] : null;
    fs.writeFileSync(path.join(postDir, 'index.html'), buildArticlePage(post, older, newer, posts.length));
    fs.writeFileSync(path.join(postDir, 'index.md'), post.raw.trimEnd() + '\n');
  });

  fs.writeFileSync(path.join(OUT_DIR, 'index.html'), buildIndexPage(posts));
  fs.writeFileSync(path.join(ROOT, 'feed.xml'), buildRss(posts));
  fs.writeFileSync(path.join(ROOT, 'feed.json'), buildJsonFeed(posts));
  fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), buildSitemap(posts));
  syncLlmsTxt(posts);

  console.log(`Built ${posts.length} note(s): ${posts.map((p) => p.slug).join(', ')}`);
}

main();
