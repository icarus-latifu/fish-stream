// Pure helpers for resolving upstream-cause links between notes and ranking root causes.
// Shared by the browser app and the Node tests; no DOM or Node APIs.

function normalizeKey(value) {
  return String(value ?? "")
    .trim()
    .replace(/\.(md|markdown)$/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function lastSegment(value) {
  return String(value).split(/[\\/]/).pop();
}

/**
 * Normalise one cause reference.
 * "[[Folder/Note#Heading|Shown text]]" -> { keys: ["folder/note", "note"], label: "Shown text", isLink: true }
 * Plain text is matched as-is first, then with any "|alias" or "#heading" suffix removed.
 */
export function normalizeCauseRef(raw) {
  const text = String(raw ?? "").trim();
  const wiki = text.match(/^!?\[\[([^\]]*)\]\]$/);
  const inner = wiki ? wiki[1] : text;
  const [targetPart, ...aliasParts] = inner.split("|");
  const target = targetPart.split("#")[0].trim();
  const alias = aliasParts.join("|").trim();

  const candidates = wiki ? [target] : [text, target];
  const keys = [];
  for (const candidate of candidates) {
    for (const variant of [candidate, lastSegment(candidate)]) {
      const key = normalizeKey(variant);
      if (key && !keys.includes(key)) keys.push(key);
    }
  }
  return {
    raw: text,
    keys,
    label: alias || (wiki ? target || text : text),
    isLink: Boolean(wiki)
  };
}

function fileBaseName(sourcePath) {
  return sourcePath ? lastSegment(sourcePath).replace(/\.(md|markdown|json)$/i, "") : "";
}

/**
 * Build a lookup from every name a note can be referenced by
 * (filename without .md, title, id, frontmatter aliases) to that note.
 * Earlier kinds win when two notes share a name.
 */
export function buildNoteIndex(notes) {
  const index = new Map();
  const add = (key, note) => {
    const normalized = normalizeKey(key);
    if (normalized && !index.has(normalized)) index.set(normalized, note);
  };
  for (const note of notes) add(fileBaseName(note.sourcePath), note);
  for (const note of notes) add(note.title, note);
  for (const note of notes) add(note.id, note);
  for (const note of notes) for (const alias of note.aliases || []) add(alias, note);
  return index;
}

export function resolveCause(raw, index) {
  const ref = normalizeCauseRef(raw);
  for (const key of ref.keys) {
    const match = index.get(key);
    if (match) return { ...ref, target: match };
  }
  return { ...ref, target: null };
}

/**
 * Resolve every note's upstream causes.
 * Returns {
 *   causesById: Map<id, [{ raw, label, isLink, targetId|null }]>,
 *   upstreamOf: Map<id, id[]>   resolved causes of a note,
 *   downstreamOf: Map<id, id[]> notes that list this note as a cause,
 *   unresolved: [{ noteId, raw, label, isLink }]
 * }
 */
export function analyzeLinks(notes) {
  const index = buildNoteIndex(notes);
  const causesById = new Map();
  const upstreamOf = new Map();
  const downstreamOf = new Map();
  const unresolved = [];

  for (const note of notes) {
    upstreamOf.set(note.id, []);
    downstreamOf.set(note.id, []);
  }

  for (const note of notes) {
    const resolved = [];
    for (const raw of note.upstreamCauses || []) {
      const ref = resolveCause(raw, index);
      const targetId = ref.target ? ref.target.id : null;
      resolved.push({ raw: ref.raw, label: ref.label, isLink: ref.isLink, targetId });
      if (!targetId) {
        unresolved.push({ noteId: note.id, raw: ref.raw, label: ref.label, isLink: ref.isLink });
        continue;
      }
      if (targetId === note.id) continue; // self-reference adds no edge
      if (!upstreamOf.get(note.id).includes(targetId)) upstreamOf.get(note.id).push(targetId);
      if (!downstreamOf.get(targetId).includes(note.id)) downstreamOf.get(targetId).push(note.id);
    }
    causesById.set(note.id, resolved);
  }

  return { causesById, upstreamOf, downstreamOf, unresolved };
}

// All notes reachable by following edges from startId (cycle-safe, excludes startId)
export function collectReachable(startId, edges) {
  const seen = new Set([startId]);
  const stack = [...(edges.get(startId) || [])];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(edges.get(id) || []));
  }
  seen.delete(startId);
  return seen;
}

/**
 * Rank notes by transitive downstream impact: the sum of severities of every note
 * that lists them (directly or indirectly) as an upstream cause.
 */
export function rankRootCauses(notes, analysis = analyzeLinks(notes), limit = 5) {
  const byId = new Map(notes.map((n) => [n.id, n]));
  const ranked = [];
  for (const note of notes) {
    const affected = collectReachable(note.id, analysis.downstreamOf);
    if (!affected.size) continue;
    let impact = 0;
    for (const id of affected) impact += byId.get(id)?.severity || 0;
    ranked.push({ id: note.id, title: note.title, impact, affectedIds: [...affected] });
  }
  ranked.sort(
    (a, b) =>
      b.impact - a.impact ||
      b.affectedIds.length - a.affectedIds.length ||
      a.title.localeCompare(b.title)
  );
  return limit ? ranked.slice(0, limit) : ranked;
}
