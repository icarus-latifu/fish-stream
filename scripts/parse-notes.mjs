const VALID_STAGES = new Set(["upstream", "midstream", "downstream"]);

function slugify(value) {
  return String(value || "note")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "note";
}

function unquote(val) {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseFrontmatter(markdown) {
  const normalized = String(markdown || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: normalized.trim() };
  }

  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { meta: {}, body: normalized.trim() };
  }

  const header = normalized.slice(4, endIdx);
  const afterClose = normalized.slice(endIdx + 4);
  const body = afterClose.replace(/^\n+/, "").trim();

  const meta = {};
  const lines = header.split("\n");
  let currentArrayKey = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const listMatch = line.match(/^\s*-\s+(.+)$/);
    if (listMatch && currentArrayKey) {
      meta[currentArrayKey].push(unquote(listMatch[1]));
      continue;
    }

    currentArrayKey = null;
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) continue;

    const key = kvMatch[1].trim();
    const rawVal = kvMatch[2].trim();

    if (rawVal === "") {
      meta[key] = [];
      currentArrayKey = key;
    } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1).trim();
      meta[key] = inner
        ? inner.split(",").map((part) => unquote(part)).filter(Boolean)
        : [];
    } else {
      meta[key] = unquote(rawVal);
    }
  }

  return { meta, body };
}

function inferTitle(meta, body, sourcePath) {
  if (typeof meta.title === "string" && meta.title.trim().length >= 2) {
    return meta.title.trim();
  }
  const headingMatch = body.match(/^#\s+(.+)$/m);
  if (headingMatch && headingMatch[1].trim().length >= 2) {
    return headingMatch[1].trim();
  }
  if (sourcePath) {
    const base = sourcePath.split(/[\\/]/).pop().replace(/\.md$/i, "");
    const cleaned = base.replace(/[-_]+/g, " ").trim();
    if (cleaned.length >= 2) return cleaned;
  }
  return "Untitled team issue";
}

function normalizeStage(value) {
  const lowered = String(value || "").trim().toLowerCase();
  return VALID_STAGES.has(lowered) ? lowered : "midstream";
}

function normalizeSeverity(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 3;
  return Math.max(1, Math.min(5, Math.round(num)));
}

function normalizeCauses(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw.split(/[;,]/).map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

export function parseMarkdownNote(markdown, { sourcePath = null, fallbackId = null } = {}) {
  const { meta, body } = parseFrontmatter(markdown);
  const title = inferTitle(meta, body, sourcePath);
  const cleanBody = body.replace(/^#\s+.+\n*/, "").trim() || title;

  const id =
    (typeof meta.id === "string" && meta.id.trim()) ||
    fallbackId ||
    slugify(sourcePath ? sourcePath.replace(/\.md$/i, "") : title);

  const team =
    typeof meta.team === "string" && meta.team.trim() ? meta.team.trim() : "General";

  const owner =
    typeof meta.owner === "string" && meta.owner.trim() ? meta.owner.trim() : null;

  const rawCauses = meta.upstreamCauses ?? meta.upstream_causes ?? meta.causes ?? [];

  return {
    id,
    title,
    stage: normalizeStage(meta.stage),
    severity: normalizeSeverity(meta.severity),
    team,
    owner,
    body: cleanBody,
    upstreamCauses: normalizeCauses(rawCauses),
    sourcePath: sourcePath || null
  };
}

export function parseNotesBatch(entries) {
  const seen = new Map();
  return entries.map((entry, idx) => {
    const note = parseMarkdownNote(entry.content, {
      sourcePath: entry.sourcePath || null,
      fallbackId: `note-${String(idx + 1).padStart(2, "0")}`
    });
    const count = seen.get(note.id) || 0;
    seen.set(note.id, count + 1);
    if (count > 0) {
      note.id = `${note.id}-${count + 1}`;
    }
    return note;
  });
}

// Optional Node CLI: node scripts/parse-notes.mjs <folder-of-md> [out.json]
if (typeof process !== "undefined" && process.argv && process.argv[1]) {
  const { resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { readdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const folder = process.argv[2];
    if (!folder) {
      console.error("Usage: node scripts/parse-notes.mjs <notes-dir> [output.json]");
      process.exit(1);
    }
    const absDir = resolve(process.cwd(), folder);
    const mdFiles = readdirSync(absDir)
      .filter((name) => name.toLowerCase().endsWith(".md"))
      .sort();
    const entries = mdFiles.map((name) => ({
      sourcePath: name,
      content: readFileSync(resolve(absDir, name), "utf8")
    }));
    const notes = parseNotesBatch(entries);
    const outPath = process.argv[3];
    if (outPath) {
      writeFileSync(resolve(process.cwd(), outPath), `${JSON.stringify(notes, null, 2)}\n`, "utf8");
      console.log(`Parsed ${notes.length} Markdown notes -> ${outPath}`);
    } else {
      console.log(JSON.stringify(notes, null, 2));
    }
  }
}
