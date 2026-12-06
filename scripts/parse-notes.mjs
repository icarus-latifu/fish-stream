const VALID_STAGES = new Set(["upstream", "midstream", "downstream"]);
const NOTE_EXTENSIONS = /\.(md|markdown|json)$/i;
const MARKDOWN_EXTENSIONS = /\.(md|markdown)$/i;

function slugify(value) {
  return String(value || "note")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "note";
}

function baseName(sourcePath) {
  return String(sourcePath || "").split(/[\\/]/).pop().replace(/\.(md|markdown|json)$/i, "");
}

// True for .md/.markdown/.json files outside hidden folders such as .obsidian/ and .trash/
export function isNoteFile(path, { markdownOnly = false } = {}) {
  const segments = String(path || "").split(/[\\/]/).filter(Boolean);
  if (!segments.length) return false;
  if (segments.some((segment) => segment.startsWith("."))) return false;
  return (markdownOnly ? MARKDOWN_EXTENSIONS : NOTE_EXTENSIONS).test(segments[segments.length - 1]);
}

// ---------------------------------------------------------------------------
// Minimal YAML frontmatter reader (flat keys, lists, quoted scalars)
// ---------------------------------------------------------------------------

function readQuoted(text) {
  const quote = text[0];
  let out = "";
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") {
        out += "'";
        i++;
      } else if (ch === "'") {
        return { value: out, rest: text.slice(i + 1) };
      } else {
        out += ch;
      }
    } else if (ch === "\\" && i + 1 < text.length) {
      const next = text[++i];
      out += next === "n" ? "\n" : next === "t" ? "\t" : next;
    } else if (ch === '"') {
      return { value: out, rest: text.slice(i + 1) };
    } else {
      out += ch;
    }
  }
  return null; // unterminated quote: caller treats the text as plain
}

function stripComment(text) {
  // YAML comments need whitespace before "#" so "C#" and "[[Note#Heading]]" survive
  const match = text.match(/(^|\s)#/);
  return (match ? text.slice(0, match.index) : text).trim();
}

export function parseScalar(raw) {
  const text = String(raw).trim();
  if (text.startsWith('"') || text.startsWith("'")) {
    const quoted = readQuoted(text);
    if (quoted) return quoted.value;
  }
  return stripComment(text);
}

// Split "a, "b, c", [[A, with comma]]" on top-level commas only
export function splitInlineList(inner) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) {
        current += inner[++i];
      } else if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          current += inner[++i];
        } else {
          quote = null;
        }
      }
      continue;
    }
    if ((ch === '"' || ch === "'") && !current.trim()) {
      quote = ch;
    } else if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map(parseScalar).filter((part) => part !== "");
}

function findInlineListEnd(text) {
  // Index of the "]" closing the leading "[", honouring quotes and nested brackets
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) return i;
  }
  return -1;
}

function parseValue(rawVal) {
  const text = rawVal.trim();
  // A bare wikilink such as [[Note]] is a scalar for Obsidian users, not a nested list
  if (/^\[\[[^\]]*\]\](\s+#.*)?$/.test(text)) {
    return stripComment(text);
  }
  if (text.startsWith("[")) {
    const end = findInlineListEnd(text);
    if (end !== -1 && !stripComment(text.slice(end + 1))) {
      return splitInlineList(text.slice(1, end));
    }
  }
  return parseScalar(text);
}

function splitFrontmatter(markdown) {
  const normalized = String(markdown || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0].trimEnd() !== "---") {
    return { header: null, body: normalized.trim() };
  }
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (line === "---" || line === "...") {
      return {
        header: lines.slice(1, i),
        body: lines.slice(i + 1).join("\n").trim()
      };
    }
  }
  return { header: null, body: normalized.trim() };
}

export function parseFrontmatter(markdown) {
  const { header, body } = splitFrontmatter(markdown);
  const meta = {};
  if (!header) return { meta, body };

  let i = 0;
  while (i < header.length) {
    const line = header[i];
    i++;
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\s/.test(line)) continue; // stray indented line without a parent key

    const kvMatch = line.match(/^([^\s:#][^:]*?)\s*:(?:\s+(.*))?$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    const rawVal = (kvMatch[2] || "").trim();

    // Gather the indented (or "- " list) block that belongs to this key
    const block = [];
    while (i < header.length && (/^\s/.test(header[i]) || /^-(\s|$)/.test(header[i]) || !header[i].trim())) {
      block.push(header[i]);
      i++;
    }
    while (block.length && !block[block.length - 1].trim()) block.pop();

    const blockScalar = rawVal.match(/^([|>])[+-]?\d*\s*(#.*)?$/);
    if (blockScalar) {
      const textLines = block.map((l) => l.trim());
      const joined = blockScalar[1] === "|" ? textLines.join("\n") : textLines.join(" ").replace(/\s+/g, " ");
      if (joined.trim()) meta[key] = joined.trim();
      continue;
    }

    const value = rawVal ? parseValue(rawVal) : "";
    if (value !== "") {
      meta[key] = value;
      continue;
    }
    if (!block.length) continue; // empty value with nothing below: treat as missing

    if (block.every((l) => /^\s*-(\s|$)/.test(l) || !l.trim())) {
      meta[key] = block
        .filter((l) => l.trim())
        .map((l) => parseScalar(l.replace(/^\s*-\s*/, "")))
        .filter((item) => item !== "");
    } else {
      // Nested mapping or other structure: keep its text instead of dropping it
      meta[key] = block
        .map((l) => l.trim())
        .filter(Boolean)
        .join("\n");
    }
  }

  return { meta, body };
}

// ---------------------------------------------------------------------------
// Note normalisation (shared by Markdown and JSON inputs)
// ---------------------------------------------------------------------------

function cleanString(value) {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return typeof value === "string" ? value.trim() : "";
}

function inferTitle(meta, body, sourcePath) {
  const metaTitle = cleanString(meta.title);
  if (metaTitle.length >= 2) return metaTitle;
  const headingMatch = String(body || "").match(/^#\s+(.+)$/m);
  if (headingMatch && headingMatch[1].trim().length >= 2) {
    return headingMatch[1].trim();
  }
  if (sourcePath) {
    const cleaned = baseName(sourcePath).replace(/[-_]+/g, " ").trim();
    if (cleaned.length >= 2) return cleaned;
  }
  return "Untitled team issue";
}

function isValidStage(value) {
  return VALID_STAGES.has(String(value ?? "").trim().toLowerCase());
}

function normalizeStage(value) {
  const lowered = String(value ?? "").trim().toLowerCase();
  return VALID_STAGES.has(lowered) ? lowered : "midstream";
}

export function normalizeSeverity(value) {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) return 3;
  const num = Number(value);
  if (!Number.isFinite(num)) return 3;
  return Math.max(1, Math.min(5, Math.round(num)));
}

function normalizeList(raw, { splitPattern = /[;,]/, stripHash = false } = {}) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw.flat(Infinity).map(cleanString);
  } else if (typeof raw === "string" && raw.trim()) {
    items = raw.includes("[[") ? splitInlineList(raw) : raw.split(splitPattern);
    items = items.map(cleanString);
  }
  if (stripHash) items = items.map((item) => item.replace(/^#/, ""));
  return [...new Set(items.filter(Boolean))];
}

function buildNote(meta, body, { sourcePath = null, fallbackId = null } = {}) {
  const title = inferTitle(meta, body, sourcePath);
  const cleanBody =
    String(body || "")
      .replace(/^#\s+.+\n*/, "")
      .trim() || title;

  const explicitId = cleanString(meta.id);
  const fileSlug = sourcePath ? slugify(baseName(sourcePath)) : "";
  const id = explicitId || (fileSlug && fileSlug !== "note" ? fileSlug : "") || fallbackId || slugify(title);

  const rawCauses = meta.upstreamCauses ?? meta.upstream_causes ?? meta.causes ?? [];

  const note = {
    id,
    title,
    stage: normalizeStage(meta.stage),
    severity: normalizeSeverity(meta.severity),
    team: cleanString(meta.team) || "General",
    owner: cleanString(meta.owner) || null,
    body: cleanBody,
    upstreamCauses: normalizeList(rawCauses),
    aliases: normalizeList(meta.aliases ?? meta.alias, { splitPattern: /,/ }),
    tags: normalizeList(meta.tags ?? meta.tag, { splitPattern: /[\s,]+/, stripHash: true }),
    sourcePath: cleanString(sourcePath) || null
  };
  return { note, defaulted: !isValidStage(meta.stage) };
}

export function parseMarkdownNote(markdown, options = {}) {
  const { meta, body } = parseFrontmatter(markdown);
  return buildNote(meta, body, options).note;
}

// Normalise one JSON note object through the same rules as Markdown notes
export function normalizeNoteObject(raw, { sourcePath = null, fallbackId = null } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return buildNote(raw, cleanString(raw.body), {
    sourcePath: cleanString(raw.sourcePath) || sourcePath,
    fallbackId
  }).note;
}

// Make every id unique; first holders of an id keep it, later duplicates get -2, -3...
export function dedupeIds(notes) {
  const used = new Set();
  const claimed = new Set(notes.map((n) => n.id));
  const firstSeen = new Set();
  for (const note of notes) {
    if (!firstSeen.has(note.id) && !used.has(note.id)) {
      firstSeen.add(note.id);
      used.add(note.id);
      continue;
    }
    let n = 2;
    while (used.has(`${note.id}-${n}`) || claimed.has(`${note.id}-${n}`)) n++;
    note.id = `${note.id}-${n}`;
    used.add(note.id);
  }
  return notes;
}

/**
 * Parse a mixed set of Markdown and JSON files.
 * entries: [{ sourcePath, content }]
 * returns { notes, skipped: [{ sourcePath, reason }], defaulted }
 */
export function parseNoteEntries(entries) {
  const notes = [];
  const skipped = [];
  let defaulted = 0;
  let counter = 0;
  const nextFallback = () => `note-${String(++counter).padStart(2, "0")}`;

  for (const entry of entries) {
    const sourcePath = entry.sourcePath || null;
    if (/\.json$/i.test(sourcePath || "")) {
      let parsed;
      try {
        parsed = JSON.parse(String(entry.content || "").replace(/^\uFEFF/, ""));
      } catch (err) {
        skipped.push({ sourcePath, reason: `invalid JSON (${err.message})` });
        continue;
      }
      const items = Array.isArray(parsed) ? parsed : [parsed];
      let accepted = 0;
      for (const item of items) {
        const fallbackId = nextFallback();
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const { note, defaulted: wasDefaulted } = buildNote(item, cleanString(item.body), {
          sourcePath: cleanString(item.sourcePath) || (items.length === 1 ? sourcePath : null),
          fallbackId
        });
        notes.push(note);
        if (wasDefaulted) defaulted++;
        accepted++;
      }
      if (!accepted) skipped.push({ sourcePath, reason: "no note objects in JSON" });
      continue;
    }
    const { meta, body } = parseFrontmatter(entry.content);
    const { note, defaulted: wasDefaulted } = buildNote(meta, body, {
      sourcePath,
      fallbackId: nextFallback()
    });
    notes.push(note);
    if (wasDefaulted) defaulted++;
  }

  return { notes: dedupeIds(notes), skipped, defaulted };
}

export function parseNotesBatch(entries) {
  return parseNoteEntries(entries).notes;
}

// ---------------------------------------------------------------------------
// Optional Node CLI: node scripts/parse-notes.mjs <notes-dir> [out.json]
// ---------------------------------------------------------------------------

export async function collectMarkdownFiles(rootDir) {
  const { readdir } = await import("node:fs/promises");
  const { join, relative } = await import("node:path");
  const found = [];
  async function walk(dir) {
    const dirents = await readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".")) continue;
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        await walk(full);
      } else if (dirent.isFile() && isNoteFile(dirent.name, { markdownOnly: true })) {
        found.push(relative(rootDir, full).split("\\").join("/"));
      }
    }
  }
  await walk(rootDir);
  return found.sort();
}

async function runCli(args) {
  const { resolve } = await import("node:path");
  const { readFileSync, writeFileSync, statSync } = await import("node:fs");
  const folder = args[0];
  if (!folder) {
    console.error("Usage: node scripts/parse-notes.mjs <notes-dir> [output.json]");
    return 1;
  }
  const absDir = resolve(process.cwd(), folder);
  let isDir = false;
  try {
    isDir = statSync(absDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    console.error(`Error: "${folder}" is not a readable directory.`);
    return 1;
  }

  const files = await collectMarkdownFiles(absDir);
  const entries = files.map((rel) => ({
    sourcePath: rel,
    content: readFileSync(resolve(absDir, rel), "utf8")
  }));
  const { notes, defaulted } = parseNoteEntries(entries);
  const outPath = args[1];
  if (outPath) {
    writeFileSync(resolve(process.cwd(), outPath), `${JSON.stringify(notes, null, 2)}\n`, "utf8");
    console.log(`Parsed ${notes.length} Markdown notes (${defaulted} defaulted to midstream) -> ${outPath}`);
  } else {
    console.log(JSON.stringify(notes, null, 2));
  }
  return 0;
}

if (typeof process !== "undefined" && process.argv && process.argv[1]) {
  const { resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
      process.exitCode = await runCli(process.argv.slice(2));
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exitCode = 1;
    }
  }
}
