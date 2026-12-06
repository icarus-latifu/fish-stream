import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "../scripts/parse-notes.mjs");

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

test("CLI recurses into subfolders and skips hidden vault folders", (t) => {
  const vault = mkdtempSync(join(tmpdir(), "fish-stream-vault-"));
  t.after(() => rmSync(vault, { recursive: true, force: true }));

  mkdirSync(join(vault, "Projects", "Deep"), { recursive: true });
  mkdirSync(join(vault, ".obsidian"));
  mkdirSync(join(vault, ".trash"));
  writeFileSync(join(vault, "Root.md"), "---\nstage: upstream\n---\nRoot body");
  writeFileSync(join(vault, "Projects", "Child.md"), "---\nupstreamCauses: [\"[[Root]]\"]\n---\nChild body");
  writeFileSync(join(vault, "Projects", "Deep", "Leaf.markdown"), "# Leaf heading\n\nLeaf body");
  writeFileSync(join(vault, ".obsidian", "Hidden.md"), "hidden");
  writeFileSync(join(vault, ".trash", "Deleted.md"), "deleted");
  writeFileSync(join(vault, "Projects", "image.png"), "not a note");

  const result = runCli([vault]);
  assert.equal(result.status, 0, result.stderr);
  const notes = JSON.parse(result.stdout);
  assert.deepEqual(
    notes.map((n) => n.sourcePath),
    ["Projects/Child.md", "Projects/Deep/Leaf.markdown", "Root.md"]
  );
  assert.deepEqual(notes.map((n) => n.id), ["child", "leaf", "root"]);
});

test("CLI prints a friendly error for a missing directory", () => {
  const result = runCli([join(tmpdir(), "fish-stream-does-not-exist-42")]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not a readable directory/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
  assert.equal(result.stdout, "");
});
