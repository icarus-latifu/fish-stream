import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isNoteFile,
  parseFrontmatter,
  parseMarkdownNote,
  parseNoteEntries,
  parseNotesBatch
} from "../scripts/parse-notes.mjs";
import { validateAgainstSchema } from "../scripts/validate-schema.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SCHEMA = JSON.parse(readFileSync(resolve(ROOT, "schemas/problem-note.schema.json"), "utf8"));

test("parses complete YAML frontmatter with stage, severity, team, owner, and upstreamCauses", () => {
  const md = `---
id: issue-42
title: "Sales handoff drops event deadline"
stage: upstream
severity: 5
team: Sales
owner: Alex
upstreamCauses:
  - No mandatory qualification gate in CRM
  - Proposal templates out of date
---

# Sales handoff drops event deadline

Account executives close verbal scope without writing delivery dates into CRM.
`;

  const note = parseMarkdownNote(md, { sourcePath: "notes/issue-42.md" });
  assert.equal(note.id, "issue-42");
  assert.equal(note.title, "Sales handoff drops event deadline");
  assert.equal(note.stage, "upstream");
  assert.equal(note.severity, 5);
  assert.equal(note.team, "Sales");
  assert.equal(note.owner, "Alex");
  assert.deepEqual(note.upstreamCauses, [
    "No mandatory qualification gate in CRM",
    "Proposal templates out of date"
  ]);
  assert.equal(note.sourcePath, "notes/issue-42.md");
  assert.deepEqual(validateAgainstSchema(note, SCHEMA), []);
});

test("supports inline array syntax and clamps severity to 1..5", () => {
  const high = parseMarkdownNote(
    `---
stage: downstream
severity: 99
team: Delivery
upstreamCauses: [Late brief, Unclear owner]
---
Delivery teams absorb late rework.`,
    { sourcePath: "late-rework.md" }
  );
  assert.equal(high.stage, "downstream");
  assert.equal(high.severity, 5);
  assert.deepEqual(high.upstreamCauses, ["Late brief", "Unclear owner"]);
  assert.deepEqual(validateAgainstSchema(high, SCHEMA), []);

  const low = parseMarkdownNote(
    `---
stage: midstream
severity: -2
team: Ops
---
Minor sync delay.`,
    { sourcePath: "sync-delay.md" }
  );
  assert.equal(low.severity, 1);
  assert.deepEqual(validateAgainstSchema(low, SCHEMA), []);
});

test("applies clean fallback defaults for untagged Markdown notes", () => {
  const untagged = `# Weekly forecasting spreadsheet breaks on Mondays

Every regional director edits a separate local copy before the pipeline call.`;

  const note = parseMarkdownNote(untagged, { sourcePath: "raw-note.md" });
  assert.equal(note.title, "Weekly forecasting spreadsheet breaks on Mondays");
  assert.equal(note.stage, "midstream");
  assert.equal(note.severity, 3);
  assert.equal(note.team, "General");
  assert.equal(note.owner, null);
  assert.deepEqual(note.upstreamCauses, []);
  assert.deepEqual(validateAgainstSchema(note, SCHEMA), []);
});

test("parseNotesBatch deduplicates colliding ids across untagged files", () => {
  const batch = parseNotesBatch([
    { sourcePath: "a.md", content: "---\nid: dup\nstage: upstream\n---\nFirst note body." },
    { sourcePath: "b.md", content: "---\nid: dup\nstage: downstream\n---\nSecond note body." }
  ]);
  assert.equal(batch[0].id, "dup");
  assert.equal(batch[1].id, "dup-2");
});

test("sample-team-issues.json conforms strictly to schemas/problem-note.schema.json", () => {
  const sample = JSON.parse(readFileSync(resolve(ROOT, "data/sample-team-issues.json"), "utf8"));
  assert.ok(sample.length >= 15);
  const stages = new Set(sample.map((n) => n.stage));
  assert.deepEqual([...stages].sort(), ["downstream", "midstream", "upstream"]);

  for (const note of sample) {
    const errors = validateAgainstSchema(note, SCHEMA);
    assert.deepEqual(errors, [], `Schema errors for ${note.id}: ${errors.join(", ")}`);
  }
});

test("handles CRLF line endings and a UTF-8 BOM", () => {
  const md = "\uFEFF---\r\ntitle: Windows note\r\nstage: Upstream\r\nseverity: 4\r\nupstreamCauses:\r\n  - First cause\r\n  - Second cause\r\n---\r\nBody text.\r\n";
  const note = parseMarkdownNote(md, { sourcePath: "win.md" });
  assert.equal(note.title, "Windows note");
  assert.equal(note.stage, "upstream");
  assert.equal(note.severity, 4);
  assert.deepEqual(note.upstreamCauses, ["First cause", "Second cause"]);
  assert.equal(note.body, "Body text.");
});

test("strips unquoted inline comments but keeps # inside quotes and wikilinks", () => {
  const { meta } = parseFrontmatter(`---
team: Sales # owned by the EMEA pod
severity: 4 # high
owner: "Ana # not a comment"
link: [[Note#Heading]]
lang: C#
---
Body`);
  assert.equal(meta.team, "Sales");
  assert.equal(meta.severity, "4");
  assert.equal(meta.owner, "Ana # not a comment");
  assert.equal(meta.link, "[[Note#Heading]]");
  assert.equal(meta.lang, "C#");
});

test("treats empty values as missing instead of coercing them", () => {
  const note = parseMarkdownNote(`---
severity:
stage:
team:
owner:
---
Body`, { sourcePath: "empty.md" });
  assert.equal(note.severity, 3);
  assert.equal(note.stage, "midstream");
  assert.equal(note.team, "General");
  assert.equal(note.owner, null);
  assert.deepEqual(validateAgainstSchema(note, SCHEMA), []);
});

test("decodes quoted escapes in single and double quoted scalars", () => {
  const { meta } = parseFrontmatter(`---
title: 'It''s late'
quote: "She said \\"ship it\\" twice"
path: "C:\\\\vault"
---
`);
  assert.equal(meta.title, "It's late");
  assert.equal(meta.quote, 'She said "ship it" twice');
  assert.equal(meta.path, "C:\\vault");
});

test("parses block lists, inline lists, tags and aliases", () => {
  const note = parseMarkdownNote(`---
aliases:
- Handoff gap
- "Scope leak"
tags: [ops, "#handoff"]
upstreamCauses: ["[[Discovery calls]]", Pricing chaos]
---
Body`, { sourcePath: "handoff.md" });
  assert.deepEqual(note.aliases, ["Handoff gap", "Scope leak"]);
  assert.deepEqual(note.tags, ["ops", "handoff"]);
  assert.deepEqual(note.upstreamCauses, ["[[Discovery calls]]", "Pricing chaos"]);
  assert.deepEqual(validateAgainstSchema(note, SCHEMA), []);
});

test("does not split inline arrays inside [[wikilinks]] or quotes", () => {
  const note = parseMarkdownNote(`---
upstreamCauses: [[[A, with comma]], "B, quoted", C]
---
Body`);
  assert.deepEqual(note.upstreamCauses, ["[[A, with comma]]", "B, quoted", "C"]);

  const single = parseMarkdownNote(`---
upstreamCauses: [[Only link|shown]]
---
Body`);
  assert.deepEqual(single.upstreamCauses, ["[[Only link|shown]]"]);
});

test("collects block scalars and nested keys as text instead of dropping them", () => {
  const { meta } = parseFrontmatter(`---
summary: >
  Folded line one
  and line two
details: |
  keep
  lines
nested:
  child: value
  other: 2
stage: downstream
---
Body`);
  assert.equal(meta.summary, "Folded line one and line two");
  assert.equal(meta.details, "keep\nlines");
  assert.equal(meta.nested, "child: value\nother: 2");
  assert.equal(meta.stage, "downstream");
});

test("keeps --- horizontal rules in the body", () => {
  const note = parseMarkdownNote(`---
title: Rule note
---
Part one

---

Part two`);
  assert.equal(note.title, "Rule note");
  assert.match(note.body, /Part one\n\n---\n\nPart two/);
});

test("ids prefer explicit id, then filename slug, then fallback", () => {
  assert.equal(parseMarkdownNote("---\nid: explicit\n---\nx", { sourcePath: "a/My Note.md", fallbackId: "f" }).id, "explicit");
  assert.equal(parseMarkdownNote("x", { sourcePath: "a/My Note.md", fallbackId: "f" }).id, "my-note");
  assert.equal(parseMarkdownNote("# Heading", { fallbackId: "f" }).id, "f");
});

test("id dedupe yields distinct ids for dup, dup, dup-2", () => {
  const batch = parseNotesBatch([
    { sourcePath: "a.md", content: "---\nid: dup\n---\nOne" },
    { sourcePath: "b.md", content: "---\nid: dup\n---\nTwo" },
    { sourcePath: "c.md", content: "---\nid: dup-2\n---\nThree" }
  ]);
  const ids = batch.map((n) => n.id);
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[0], "dup");
  assert.equal(ids[2], "dup-2");
});

test("parseNoteEntries normalises malformed JSON and reports skipped and defaulted files", () => {
  const result = parseNoteEntries([
    { sourcePath: "broken.json", content: "{ not json" },
    { sourcePath: "single.json", content: JSON.stringify({ title: "Single object note", severity: "9" }) },
    {
      sourcePath: "list.json",
      content: JSON.stringify([
        { id: "x1", title: "<img src=x onerror=alert(1)>", stage: "UPSTREAM", severity: 2.6, upstreamCauses: "A; B" },
        42,
        null
      ])
    },
    { sourcePath: "empty.json", content: "[]" },
    { sourcePath: "untagged.md", content: "# Just a heading\n\nNo frontmatter." }
  ]);
  assert.equal(result.notes.length, 3);
  assert.deepEqual(result.skipped.map((s) => s.sourcePath), ["broken.json", "empty.json"]);
  assert.equal(result.defaulted, 2);

  const [single, listed] = result.notes;
  assert.equal(single.severity, 5);
  assert.equal(single.stage, "midstream");
  assert.deepEqual(single.upstreamCauses, []);
  assert.equal(listed.stage, "upstream");
  assert.equal(listed.severity, 3);
  assert.deepEqual(listed.upstreamCauses, ["A", "B"]);
  for (const note of result.notes) {
    assert.deepEqual(validateAgainstSchema(note, SCHEMA), []);
  }
});

test("isNoteFile ignores .obsidian, .trash and non-note files", () => {
  assert.equal(isNoteFile("vault/Projects/a.md"), true);
  assert.equal(isNoteFile("vault/data.json"), true);
  assert.equal(isNoteFile("vault/.obsidian/workspace.json"), false);
  assert.equal(isNoteFile("vault/.trash/old.md"), false);
  assert.equal(isNoteFile("vault/image.png"), false);
  assert.equal(isNoteFile("vault/data.json", { markdownOnly: true }), false);
});
