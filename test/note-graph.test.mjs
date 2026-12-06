import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseNoteEntries } from "../scripts/parse-notes.mjs";
import {
  analyzeLinks,
  collectReachable,
  normalizeCauseRef,
  rankRootCauses
} from "../scripts/note-graph.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function note(id, overrides = {}) {
  return {
    id,
    title: overrides.title || `Title ${id}`,
    stage: "midstream",
    severity: 3,
    team: "Ops",
    owner: null,
    body: "Body",
    upstreamCauses: [],
    aliases: [],
    tags: [],
    sourcePath: null,
    ...overrides
  };
}

test("normalizeCauseRef strips wikilink brackets, alias and heading", () => {
  const ref = normalizeCauseRef("[[Folder/Pricing Chaos#Root|pricing mess]]");
  assert.equal(ref.isLink, true);
  assert.equal(ref.label, "pricing mess");
  assert.deepEqual(ref.keys, ["folder/pricing chaos", "pricing chaos"]);

  const plain = normalizeCauseRef("  Late Brief ");
  assert.equal(plain.isLink, false);
  assert.equal(plain.label, "Late Brief");
  assert.deepEqual(plain.keys, ["late brief"]);
});

test("resolves causes by filename, title, id and alias case-insensitively", () => {
  const { notes } = parseNoteEntries([
    { sourcePath: "vault/Pricing Chaos.md", content: "---\ntitle: Pricing templates drift\n---\nBody" },
    { sourcePath: "vault/brief.md", content: "---\ntitle: Late Brief\naliases: [Brief delay]\n---\nBody" },
    { sourcePath: "vault/ops/scope.md", content: "---\nid: scope-gap\n---\nBody" },
    {
      sourcePath: "vault/symptom.md",
      content: `---
upstreamCauses:
  - "[[pricing chaos#History|prices]]"
  - "[[PRICING TEMPLATES DRIFT]]"
  - "[[Brief Delay]]"
  - late brief
  - "[[ops/Scope-Gap]]"
  - "[[Missing note]]"
  - Free text cause
---
Body`
    }
  ]);
  const analysis = analyzeLinks(notes);
  const symptom = notes.find((n) => n.sourcePath === "vault/symptom.md");
  const causes = analysis.causesById.get(symptom.id);

  assert.deepEqual(
    causes.map((c) => c.targetId),
    ["pricing-chaos", "pricing-chaos", "brief", "brief", "scope-gap", null, null]
  );
  assert.equal(causes[0].label, "prices");
  assert.deepEqual(analysis.upstreamOf.get(symptom.id), ["pricing-chaos", "brief", "scope-gap"]);
  assert.deepEqual(analysis.downstreamOf.get("brief"), [symptom.id]);
});

test("reports unresolved causes with their labels", () => {
  const notes = [
    note("a", { upstreamCauses: ["[[Ghost|Ghost note]]", "Title b"] }),
    note("b", { upstreamCauses: ["Nothing here"] })
  ];
  const { unresolved } = analyzeLinks(notes);
  assert.deepEqual(
    unresolved.map((u) => [u.noteId, u.label, u.isLink]),
    [
      ["a", "Ghost note", true],
      ["b", "Nothing here", false]
    ]
  );
});

test("sample dataset resolves every midstream and downstream cause", () => {
  const sample = readFileSync(resolve(ROOT, "data/sample-team-issues.json"), "utf8");
  const { notes } = parseNoteEntries([{ sourcePath: "sample-team-issues.json", content: sample }]);
  const { unresolved } = analyzeLinks(notes);
  const byId = new Map(notes.map((n) => [n.id, n]));
  assert.ok(unresolved.every((u) => byId.get(u.noteId).stage === "upstream"));
});

test("rankRootCauses sums transitive downstream severity and survives cycles", () => {
  // root -> mid -> leaf, plus a cycle mid <-> loop
  const notes = [
    note("root", { title: "Root", severity: 2 }),
    note("mid", { title: "Mid", severity: 3, upstreamCauses: ["Root", "Loop"] }),
    note("loop", { title: "Loop", severity: 4, upstreamCauses: ["Mid"] }),
    note("leaf", { title: "Leaf", severity: 5, upstreamCauses: ["[[mid]]"] }),
    note("lonely", { title: "Lonely", severity: 5 })
  ];
  const analysis = analyzeLinks(notes);
  assert.deepEqual([...collectReachable("mid", analysis.downstreamOf)].sort(), ["leaf", "loop"]);

  const ranked = rankRootCauses(notes, analysis, 0);
  const impact = Object.fromEntries(ranked.map((r) => [r.id, r.impact]));
  assert.equal(impact.root, 3 + 4 + 5); // mid, loop, leaf
  assert.equal(impact.mid, 4 + 5); // loop, leaf (never itself)
  assert.equal(impact.loop, 3 + 5); // mid, leaf
  assert.equal(impact.lonely, undefined);
  assert.equal(ranked[0].id, "root");
  assert.equal(rankRootCauses(notes, analysis, 2).length, 2);
});
