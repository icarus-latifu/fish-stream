# Upstream and Downstream Fish Stream

Interactive zero-install browser workshop tool where team issue notes swim along a hand-drawn value stream from upstream causes to downstream friction. Built clean-room with HTML5 2D Canvas and zero npm dependencies.

## What it does

- Drag any river curve across the canvas to map how work flows through your team.
- Load the bundled 18-issue sample dataset or drop your own folder of Markdown notes with YAML frontmatter (`stage`, `severity`, `team`, `owner`, `upstreamCauses`).
- Filter upstream, midstream, and downstream bottlenecks, hover any fish for its issue summary, and click to trace linked root causes in the inspection drawer.

## Quick start

```bash
# Run Markdown parser and schema validation tests
npm test

# Serve locally on http://127.0.0.1:4173 (zero-dependency Node server)
npm run serve
```

The app uses ES modules, which browsers refuse to load from `file://`. Opening `index.html` directly will not work; use `npm run serve` (set `PORT` to change the port).

## License

MIT. See [LICENSE](LICENSE).
