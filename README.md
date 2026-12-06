# Upstream and Downstream Fish Stream

Interactive zero-install browser workshop tool where team issue notes swim along a hand-drawn value stream from upstream causes to downstream friction. Built clean-room with HTML5 2D Canvas and zero npm dependencies.

## What it does

- Drag across open water (not on a fish) to draw a new river curve that maps how work flows through your team.
- Load the bundled 18-issue sample dataset, or load your own folder of Markdown notes (an Obsidian vault works) with **Load folder**, **Load .md / .json**, or by dropping a folder anywhere on the page. Subfolders are read recursively; `.obsidian/`, `.trash/` and other hidden folders, plus anything that is not `.md`/`.json`, are ignored. A load report shows how many notes were loaded, skipped, defaulted (no valid `stage`) and how many cause links did not resolve.
- Filter upstream, midstream, and downstream bottlenecks, hover any fish for its issue summary, and click to trace linked root causes in the inspection drawer.
- **Top root causes** ranks notes by the summed severity of every note that lists them, directly or indirectly, as an upstream cause. Select one to highlight its chain.
- **Visible issues** is a keyboard-accessible list of the fish on the canvas, synced with the filters.
- **Pause motion** stops the animation; it starts paused when your system prefers reduced motion.

## Note format

```markdown
---
id: handoff-gap            # optional; defaults to the filename slug
title: Sales-to-Delivery handoff misses scope constraints
stage: midstream           # upstream | midstream | downstream (any case)
severity: 4                # 1..5
team: Delivery
owner: Priya
aliases: [Handoff gap]
tags: [handoff]
upstreamCauses:
  - "[[Discovery calls skip budget fields|discovery gaps]]"
  - Pricing templates drift
---
Body text.
```

Each `upstreamCauses` entry is matched case-insensitively against other notes' filename (without `.md`), `title`, `id` and `aliases`. Wikilink syntax (`[[Note]]`, `[[Note|alias]]`, `[[Note#Heading]]`, `[[Folder/Note]]`) is understood. Causes that match no note stay visible in the drawer as "unresolved". JSON files may hold one note object or an array of them; both go through the same normalisation. The data contract is `schemas/problem-note.schema.json`.

## Quick start

```bash
# Run parser, link-resolution, CLI and schema tests
npm test

# Serve locally on http://127.0.0.1:4173 (zero-dependency Node server)
npm run serve
```

The app uses ES modules, which browsers refuse to load from `file://`. Opening `index.html` directly will not work; use `npm run serve` (set `PORT` to change the port).

## CLI

Convert a folder of Markdown notes (recursively) into the JSON format the app loads:

```bash
node scripts/parse-notes.mjs path/to/vault             # print JSON to stdout
node scripts/parse-notes.mjs path/to/vault notes.json  # write to a file
```

## Debug mode

Append `?debug=1` to expose `window.__fishStream` for automated checks, and `?debug=1&stress=500` to multiply the sample notes for a rendering stress test.

## License

MIT. See [LICENSE](LICENSE).
