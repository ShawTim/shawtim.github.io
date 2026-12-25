---
title: "The LLM Writes Only the CSS: Two Failed Prompt Fixes and Three Wrapper Divs"
slug: "llm-writes-only-css-fixed-html-shell"
date: "2026-08-18"
updated: "2026-12-26"
description: "ZenCV's styling model may only write CSS for a fixed HTML shell. Why I drew the line there, and which layout rules the prompt could not enforce."
tags: ["llm-architecture", "prompt-engineering", "structured-output", "css-layout", "caching", "nodejs"]
project: "ZENCV.AI · AI ARCHITECTURE"
ogImage: "https://shawt.im/img/preview-zencv.png"
---

ZenCV.ai takes a person's CV, designs three versions of it, and exports the one they choose as a PDF. My first build offered five styles that were really one style: the templates differed in accent colour and corner radius, and the model only filled in the text. Within a week I deleted them and gave the design work to the model.

I gave it a narrow version of that work. The styling model writes a stylesheet and nothing else. It never produces HTML, and it has no way to edit the text of the CV. This note explains why the line sits there, and what I learned from the bugs that a better prompt did not fix.

## Choosing what the model is allowed to write

There were three ways to split the work:

| Approach | What it allows | What it costs |
| :--- | :--- | :--- |
| Fixed templates, model fills in the text | Predictable pages | Every design shares one layout |
| Model writes the HTML and the CSS | Any layout | The CV's text passes through the model again, and each edit needs another call or a merge |
| Model writes CSS for fixed HTML | New type, layout and decoration on known markup | A design cannot use an element the HTML lacks |

ZenCV uses the third. A content stage reads the uploaded CV and returns typed JSON, which the user can correct. A design stage then makes three parallel calls, and each one receives a creative brief and returns a stylesheet. Between the two stages sits one hand-written HTML renderer with a documented list of `cv-*` classes. Simplified, a styling call looks like this:

```js style-call.js
const brief = buildStylePrompt(style, axis);        // brief, class list, output format
const reply = await callModel(brief, sizeHints(cv));
const { css } = parseJson(reply);
const page  = renderDocument(cv, sanitizeCss(css)); // markup comes from code, never from the reply
```

The styling model never sees the full CV. It gets a shortened name, title and summary, plus counts of jobs, degrees and skills, because a design depends more on how much text there is than on what it says. Those strings are cleaned of known injection markers and labelled as data, so an instruction hidden in an uploaded file has little room to work with. The content stage does have to read the whole document, so there the CV text is fenced off as untrusted input.

The split has three practical benefits:

- **Edits need no model call.** A finished design is the CV data plus a stylesheet. When someone fixes a typo or adds a job, the server renders the page again with the same CSS.
- **The output is small enough to filter.** Before the CSS reaches a page, code removes `@import`, remote `url()` references, script-in-CSS tricks and anything that would close the style tag. The CV's own text goes through HTML escaping separately.
- **Other code can depend on the markup.** The PDF exporter finds safe page breaks by class name, which works because every design shares the same classes.

It is not a complete guarantee. CSS can still hide an element or add generated text, so the rendered preview remains the final check.

## A styling bug that was really a data bug

The first big fix landed 75 minutes after the switch. Job titles, dates and descriptions were all coming out at the same visual level. It looked like weak CSS, but the fault was in the JSON.

The content stage was returning a person's whole work history as one block of text. The renderer could tell a bullet from a paragraph and nothing more, so no element in the HTML meant "job title". A stylesheet cannot emphasise something the markup does not identify, and no change to the design prompt would have helped. The schema had to change:

```diff cv-schema.json
- "experience": "Product Designer, Example Ltd, 2022 to now\n- Led the redesign"
+ "experience": [{
+   "title": "Product Designer",
+   "company": "Example Ltd",
+   "period": "2022 to now",
+   "location": "Berlin",
+   "bullets": ["Led the redesign"]
+ }]
```

Each field now has its own class, so a design can make the title dominant and move the dates aside. The schema is strict about shape and relaxed about completeness. If the model cannot find a field, the request still succeeds and returns a warning that names it, and the user fills it in beside the preview.

## Making three designs actually different

The three styling calls share a brief, and each is told to vary a different axis: typography, layout or accents. The axis is there to produce three designs instead of one design in three colours. It failed twice, for opposite reasons.

In May, the brief for the two-column style described its layout in so much detail that the axis had nothing left to change. Three near-identical designs came back. I gave each variation its own layout decision, such as which side the sidebar goes on.

In July I found the reverse in the other four styles. Their typography variation was defined as type only, with no colour or decoration, and all four had drifted to the same white page in a different font. Nothing had failed and nothing was logged. I noticed because I looked at the styles and they did not look very different.

The fix was to write down what must stay the same. Each brief now names the traits that all three variations keep, then says how each axis may move within them. The minimal style stays monochrome in every variation, and the two-column style always shows its column boundary. Parallel calls need that shared part as much as they need the axis that separates them.

## The empty rectangle that two prompts did not remove

The two-column style had an obvious defect. When the main column was longer than the sidebar, an empty rectangle appeared below the sidebar's content.

My first fix was written guidance in the brief, asking the model to colour the parent element so that the sidebar would reach the bottom of the page. The model ignored it in two of the three variations. It fell back on floats, `:nth-child` selectors or backgrounds on inner elements, and all of those reproduced the gap.

The second fix came eight hours later. I replaced the prose with a starter stylesheet and documented a class for each section, so that the model could place sections in columns directly. My check was that all three prompts contained the new text, and they did. That check covers string assembly and says nothing about what the model returns. I reverted the change ten minutes after committing it.

The real cause was in my HTML. The sections were all siblings, so a two-column design had to place them in a single grid, and a grid row is as tall as its tallest cell. A long Experience section stretched its row and left a hole in the other column. Assigning sections to columns does not change that, because they still share rows.

So the third fix changed the shell. Everything below the header now sits inside three wrapper elements:

```html cv-shell.html
<header class="cv-header">...</header>
<div class="cv-body">
  <div class="cv-col cv-col-main"><!-- Summary, Experience --></div>
  <div class="cv-col cv-col-side"><!-- Education, Skills --></div>
</div>
```

```css cv-columns.css
/* Shell default: the wrappers take no part in layout. */
.cv-body, .cv-col { display: contents; }

/* A two-column design opts in, and colours the full height. */
.cv-body {
  display: grid;
  grid-template-columns: 2fr 1fr;
  background: linear-gradient(to right, #fff 66.67%, #eef1f4 66.67%);
}
.cv-col { display: block; }
```

Each column now stacks its own sections, with no rows shared between them. The colour belongs to the wrapper around both columns, so it runs to the bottom even when the sidebar is short. Defaulting to `display: contents` meant the other four styles, which target sections directly, kept their layout.

The prompt had to change as well, because the model needs to know the wrappers exist. The difference is that it now points to an element that solves the problem, where before it could only describe the result I wanted.

> [!IMPORTANT]
> `display: contents` removes an element's box and leaves the element in the tree. Layout ignores the wrapper, but `:last-child`, `:nth-child` and `>` still see it.

That has a side effect. `.cv-section:last-child` now matches two sections, one in each column. A single-column design that uses it to drop the final margin also loses the gap between Experience and Education. The rules sent to the model now warn about this.

## Serving three slow calls from one request

**One bad reply costs one option.** The three calls settle independently. A reply that is not valid JSON, or that has almost no CSS left after filtering, counts as a failed variation. If all three fail, the error carries the first specific reason instead of a generic message.

**Long calls outlast proxies.** Early on, the server logged a request as successful after 62 seconds while the browser was already showing an error, because the reverse proxy had given up at 60. The server now sends its headers immediately and writes a space at intervals until the JSON is ready. JSON allows leading whitespace, so the client parses the result as usual. The cost is that the status code goes out before the outcome is known:

```js keepalive.js
res.writeHead(200, { 'Content-Type': 'application/json', 'X-Accel-Buffering': 'no' });
const beat = setInterval(() => res.write(' '), HEARTBEAT_MS);
let body;
try {
  body = { success: true, variations: await runStyleCalls(input) };
} catch (err) {
  body = { success: false, error: publicMessage(err) }; // the 200 has already been sent
} finally {
  clearInterval(beat);
}
res.end(JSON.stringify(body));
```

Validation runs before the first byte, so a malformed request still gets a real 4xx.

**The cache broke Regenerate.** Generated CSS is cached by style, axis and the shape of the CV: which sections it has, and how many jobs, degrees and skills. That suits a first visit. Regenerate sends the same shape, so it received the same stylesheet and the button seemed to do nothing. It now skips the cache read but still stores the new result.

**The preview was laid out at the wrong width.** The same stylesheet was being laid out at about 1,400 pixels for the thumbnails, at the container's width for the main preview, and at 794 pixels for the PDF. The design someone approved was not quite the one they downloaded. All three now lay out at 794 pixels and are scaled with a transform.

## Where a rule belongs

These fixes left me with one question to ask before I edit a prompt: what happens to the page if the model ignores this rule? Asking it in May would have saved me both failed fixes to the two-column style.

| If ignoring the rule gives you | Put the rule in | Example |
| :--- | :--- | :--- |
| Text with no structure | The JSON schema | A job has a title, a company and a period |
| A broken layout | The HTML shell | Each column stacks on its own |
| Unsafe output | Code that runs after the call | No remote resources in a stylesheet |
| A different look | The prompt | How restrained the executive style should feel |

Moving a rule out of the prompt has a cost too. A new element in the shell has to work with every existing stylesheet and with the PDF exporter, and anything fixed in code is something the model can no longer vary. So a rule moves only when ignoring it breaks the page, and questions of taste stay in the prompt.

I also changed how I check prompt edits. The repository's checklist now requires generating real variations, rendering them and looking at the pages before a prompt change ships. My check in May had only confirmed what the prompt said.

*This site makes the same split without a model: [Same DOM, Three Physical Media](/notes/same-dom-three-skins-zero-framework/) keeps one HTML document and changes only the CSS.*
