import { isNoteFile, parseNoteEntries } from "./scripts/parse-notes.mjs";
import { analyzeLinks, rankRootCauses } from "./scripts/note-graph.mjs";

const DEBUG = new URLSearchParams(window.location.search).has("debug");
const DRAW_THRESHOLD_PX = 8;

const TEAM_COLORS = {
  Sales: { body: "#e88855", fin: "#f6b78f", accent: "#fff0e3" },
  GTM: { body: "#45b89a", fin: "#8ee0c9", accent: "#e4fbf4" },
  Marketing: { body: "#e0b341", fin: "#f4d786", accent: "#fff8df" },
  Delivery: { body: "#6aa6e8", fin: "#a9cdf5", accent: "#ebf4ff" },
  Ops: { body: "#c488d8", fin: "#e0bcf0", accent: "#f8ecfc" },
  General: { body: "#9fb5b0", fin: "#c9d9d5", accent: "#f1f6f5" }
};

const STAGE_BANDS = {
  upstream: { min: 0.03, max: 0.33, label: "UPSTREAM", sub: "Root causes" },
  midstream: { min: 0.35, max: 0.66, label: "MIDSTREAM", sub: "Handoffs & ops" },
  downstream: { min: 0.68, max: 0.97, label: "DOWNSTREAM", sub: "Client symptoms" }
};

const state = {
  notes: [],
  fish: [],
  analysis: analyzeLinks([]),
  rootCauses: [],
  chainIds: null,
  chainRootId: null,
  stageFilter: "all",
  teamFilter: "all",
  selectedId: null,
  hoveredId: null,
  curvePoints: [],
  sampledCurve: [],
  drawing: false,
  draftPoints: [],
  pointerDown: null,
  curveBeforeDraw: null,
  pointer: { x: 0, y: 0, clientX: 0, clientY: 0, inside: false },
  tooltipId: null,
  paused: false,
  frameErrorShown: false,
  width: 800,
  height: 480,
  dpr: 1,
  time: 0,
  lastFrameTime: 0,
  stressCount: null
};

const canvas = document.getElementById("river-canvas");
const ctx = canvas.getContext("2d");
const tooltipEl = document.getElementById("river-tooltip");

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const paletteCache = new Map();

// Known teams keep their palette; any other team gets a stable hue from its name
function getTeamPalette(team) {
  if (TEAM_COLORS[team]) return TEAM_COLORS[team];
  if (!paletteCache.has(team)) {
    const hue = Math.round(hashSeed(`team:${team}`) * 360);
    paletteCache.set(team, {
      body: `hsl(${hue}, 62%, 63%)`,
      fin: `hsl(${hue}, 70%, 78%)`,
      accent: `hsl(${hue}, 80%, 94%)`
    });
  }
  return paletteCache.get(team);
}

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

function buildDefaultCurve(width, height) {
  const pts = [];
  const steps = 14;
  const startFrac = width > 900 ? 0.32 : 0.08;
  const spanFrac = width > 900 ? 0.60 : 0.84;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = width * (startFrac + t * spanFrac);
    const y = height * (0.52 + Math.sin(t * Math.PI * 2 - 0.6) * 0.2);
    pts.push({ x, y });
  }
  return pts;
}

function catmullRom(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x:
      0.5 *
      (2 * p1.x +
        (-p0.x + p2.x) * t +
        (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
        (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
    y:
      0.5 *
      (2 * p1.y +
        (-p0.y + p2.y) * t +
        (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
        (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3)
  };
}

function resampleCurve(rawPoints, targetSamples = 140) {
  if (!rawPoints || rawPoints.length < 2) {
    return resampleCurve(buildDefaultCurve(state.width, state.height), targetSamples);
  }

  // Thin out dense pointer points first
  const thinned = [rawPoints[0]];
  for (let i = 1; i < rawPoints.length; i++) {
    const prev = thinned[thinned.length - 1];
    const dx = rawPoints[i].x - prev.x;
    const dy = rawPoints[i].y - prev.y;
    if (dx * dx + dy * dy >= 18 * 18) {
      thinned.push(rawPoints[i]);
    }
  }
  const last = rawPoints[rawPoints.length - 1];
  const prevLast = thinned[thinned.length - 1];
  if (Math.hypot(last.x - prevLast.x, last.y - prevLast.y) > 4) {
    thinned.push(last);
  }
  if (thinned.length < 2) {
    return resampleCurve(buildDefaultCurve(state.width, state.height), targetSamples);
  }

  const dense = [];
  const segSub = 12;
  for (let i = 0; i < thinned.length - 1; i++) {
    const p0 = thinned[Math.max(0, i - 1)];
    const p1 = thinned[i];
    const p2 = thinned[i + 1];
    const p3 = thinned[Math.min(thinned.length - 1, i + 2)];
    for (let s = 0; s < segSub; s++) {
      dense.push(catmullRom(p0, p1, p2, p3, s / segSub));
    }
  }
  dense.push(thinned[thinned.length - 1]);

  // Uniform arc-length resampling
  const lengths = [0];
  let totalLen = 0;
  for (let i = 1; i < dense.length; i++) {
    totalLen += Math.hypot(dense[i].x - dense[i - 1].x, dense[i].y - dense[i - 1].y);
    lengths.push(totalLen);
  }
  if (totalLen < 1) {
    return resampleCurve(buildDefaultCurve(state.width, state.height), targetSamples);
  }

  const uniform = [];
  let cursor = 0;
  for (let i = 0; i < targetSamples; i++) {
    const targetDist = (i / (targetSamples - 1)) * totalLen;
    while (cursor < lengths.length - 2 && lengths[cursor + 1] < targetDist) {
      cursor++;
    }
    const segLen = Math.max(1e-6, lengths[cursor + 1] - lengths[cursor]);
    const alpha = (targetDist - lengths[cursor]) / segLen;
    const a = dense[cursor];
    const b = dense[cursor + 1];
    uniform.push({
      x: a.x + (b.x - a.x) * alpha,
      y: a.y + (b.y - a.y) * alpha
    });
  }

  // Precompute unit tangents and normals for fast frame rendering
  return uniform.map((pt, idx) => {
    const prev = uniform[Math.max(0, idx - 1)];
    const next = uniform[Math.min(uniform.length - 1, idx + 1)];
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy) || 1;
    const tx = dx / len;
    const ty = dy / len;
    return { x: pt.x, y: pt.y, tx, ty, nx: -ty, ny: tx };
  });
}

function sampleAtT(t) {
  const samples = state.sampledCurve;
  if (!samples.length) return { x: 0, y: 0, tx: 1, ty: 0, nx: 0, ny: 1 };
  const clamped = Math.max(0, Math.min(1, t));
  const pos = clamped * (samples.length - 1);
  const idx = Math.floor(pos);
  const nextIdx = Math.min(samples.length - 1, idx + 1);
  const frac = pos - idx;
  const a = samples[idx];
  const b = samples[nextIdx];
  const tx = a.tx + (b.tx - a.tx) * frac;
  const ty = a.ty + (b.ty - a.ty) * frac;
  const len = Math.hypot(tx, ty) || 1;
  return {
    x: a.x + (b.x - a.x) * frac,
    y: a.y + (b.y - a.y) * frac,
    tx: tx / len,
    ty: ty / len,
    nx: -ty / len,
    ny: tx / len
  };
}

function buildFishFromNotes(notes) {
  return notes.map((note, idx) => {
    const band = STAGE_BANDS[note.stage] || STAGE_BANDS.midstream;
    const seed = hashSeed(`${note.id}-${idx}`);
    const seed2 = hashSeed(`${note.title}-${idx}-lane`);
    const span = band.max - band.min;
    return {
      note,
      t: band.min + seed * span,
      bandMin: band.min,
      bandMax: band.max,
      speed: 0.016 + (0.012 * (1 - (note.severity - 1) / 5)) + seed * 0.008,
      laneOffset: (seed2 - 0.5) * 92,
      wobbleAmp: 5 + seed * 8,
      wobbleFreq: 1.1 + seed2 * 1.1,
      tailPhase: seed * Math.PI * 2,
      tailSpeed: 5.5 + seed2 * 2.5,
      size: 13 + note.severity * 4.2,
      x: 0,
      y: 0,
      angle: 0
    };
  });
}

function getVisibleFish() {
  return state.fish.filter((f) => {
    if (state.stageFilter !== "all" && f.note.stage !== state.stageFilter) return false;
    if (state.teamFilter !== "all" && f.note.team !== state.teamFilter) return false;
    return true;
  });
}

function updateFishPositions(dt) {
  for (const f of state.fish) {
    f.t += f.speed * dt;
    if (f.t > f.bandMax) {
      f.t = f.bandMin + (f.t - f.bandMax);
    }
    const base = sampleAtT(f.t);
    const sway = Math.sin(state.time * f.wobbleFreq + f.tailPhase) * f.wobbleAmp;
    const offset = f.laneOffset + sway;
    f.x = base.x + base.nx * offset;
    f.y = base.y + base.ny * offset;
    const driftAngle = Math.cos(state.time * f.wobbleFreq + f.tailPhase) * 0.12;
    f.angle = Math.atan2(base.ty, base.tx) + driftAngle;
  }
}

function drawRiverBackground() {
  const { width, height, sampledCurve } = state;
  const grad = ctx.createRadialGradient(width * 0.64, height * 0.48, 40, width * 0.64, height * 0.48, Math.max(width, height) * 0.8);
  grad.addColorStop(0, "#0f1922");
  grad.addColorStop(0.55, "#090d13");
  grad.addColorStop(1, "#040609");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Subtle architectural dark-map grid
  ctx.save();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.032)";
  ctx.lineWidth = 1;
  const gridStep = 48;
  for (let gx = gridStep; gx < width; gx += gridStep) {
    ctx.beginPath();
    ctx.moveTo(gx + 0.5, 0);
    ctx.lineTo(gx + 0.5, height);
    ctx.stroke();
  }
  for (let gy = gridStep; gy < height; gy += gridStep) {
    ctx.beginPath();
    ctx.moveTo(0, gy + 0.5);
    ctx.lineTo(width, gy + 0.5);
    ctx.stroke();
  }
  ctx.restore();

  if (sampledCurve.length < 2) return;

  // Wide river channel halo
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  ctx.beginPath();
  ctx.moveTo(sampledCurve[0].x, sampledCurve[0].y);
  for (let i = 1; i < sampledCurve.length; i++) {
    ctx.lineTo(sampledCurve[i].x, sampledCurve[i].y);
  }
  ctx.strokeStyle = "rgba(69, 184, 154, 0.08)";
  ctx.lineWidth = 148;
  ctx.stroke();

  ctx.strokeStyle = "rgba(130, 214, 194, 0.09)";
  ctx.lineWidth = 84;
  ctx.stroke();

  // Animated flow dashes along the centerline
  ctx.setLineDash([12, 18]);
  ctx.lineDashOffset = -state.time * 28;
  ctx.strokeStyle = "rgba(195, 236, 224, 0.22)";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.setLineDash([]);

  // Stage markers along the curve
  const stageMarkers = [
    { key: "upstream", t: 0.16 },
    { key: "midstream", t: 0.50 },
    { key: "downstream", t: 0.84 }
  ];

  ctx.font = '600 10px ui-monospace, "Cascadia Code", Consolas, monospace';
  ctx.textAlign = "center";

  for (const marker of stageMarkers) {
    const pt = sampleAtT(marker.t);
    const band = STAGE_BANDS[marker.key];
    const isDimmed = state.stageFilter !== "all" && state.stageFilter !== marker.key;
    const count = state.notes.filter((n) => n.stage === marker.key).length;
    const labelY = pt.y > height * 0.62 ? pt.y - 84 : pt.y + 84;
    const clampedY = Math.max(28, Math.min(height - 26, labelY));
    const clampedX = Math.max(76, Math.min(width - 76, pt.x));

    ctx.fillStyle = isDimmed ? "rgba(11, 24, 29, 0.35)" : "rgba(11, 24, 29, 0.78)";
    ctx.strokeStyle = isDimmed ? "rgba(180, 206, 198, 0.1)" : "rgba(180, 218, 208, 0.22)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(clampedX - 62, clampedY - 14, 124, 34, 8);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isDimmed ? "rgba(180, 206, 198, 0.32)" : "rgba(226, 244, 239, 0.92)";
    ctx.fillText(`${band.label} (${count})`, clampedX, clampedY);
    ctx.font = '400 10px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = isDimmed ? "rgba(180, 206, 198, 0.22)" : "rgba(176, 210, 201, 0.72)";
    ctx.fillText(band.sub, clampedX, clampedY + 13);
    ctx.font = '600 10px ui-monospace, "Cascadia Code", Consolas, monospace';
  }

  // Live stroke preview while dragging
  if (state.drawing && state.draftPoints.length > 1) {
    ctx.beginPath();
    ctx.moveTo(state.draftPoints[0].x, state.draftPoints[0].y);
    for (let i = 1; i < state.draftPoints.length; i++) {
      ctx.lineTo(state.draftPoints[i].x, state.draftPoints[i].y);
    }
    ctx.strokeStyle = "rgba(244, 215, 134, 0.75)";
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  ctx.restore();
}

function findRelatedFish(focusFish, visibleFish) {
  if (!focusFish) return { upstream: [], downstream: [] };
  const upIds = new Set(state.analysis.upstreamOf.get(focusFish.note.id) || []);
  const downIds = new Set(state.analysis.downstreamOf.get(focusFish.note.id) || []);
  return {
    upstream: visibleFish.filter((f) => upIds.has(f.note.id)),
    downstream: visibleFish.filter((f) => downIds.has(f.note.id))
  };
}

function drawChainHighlight(visibleFish) {
  if (!state.chainIds) return;
  const chainFish = visibleFish.filter((f) => state.chainIds.has(f.note.id));
  const byId = new Map(chainFish.map((f) => [f.note.id, f]));

  ctx.save();
  ctx.setLineDash([4, 6]);
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = "rgba(244, 215, 134, 0.6)";
  for (const f of chainFish) {
    for (const downId of state.analysis.downstreamOf.get(f.note.id) || []) {
      const dst = byId.get(downId);
      if (!dst) continue;
      ctx.beginPath();
      ctx.moveTo(f.x, f.y);
      ctx.quadraticCurveTo((f.x + dst.x) / 2, (f.y + dst.y) / 2 - 22, dst.x, dst.y);
      ctx.stroke();
    }
  }
  ctx.setLineDash([]);
  for (const f of chainFish) {
    ctx.beginPath();
    ctx.arc(f.x, f.y, f.size * 0.95, 0, Math.PI * 2);
    ctx.strokeStyle = f.note.id === state.chainRootId ? "#f4d786" : "rgba(244, 215, 134, 0.7)";
    ctx.lineWidth = f.note.id === state.chainRootId ? 2.4 : 1.6;
    ctx.stroke();
  }
  ctx.restore();
}

function drawCausalArcs(focusFish, visibleFish) {
  if (!focusFish) return;
  const { upstream, downstream } = findRelatedFish(focusFish, visibleFish);
  if (!upstream.length && !downstream.length) return;

  ctx.save();
  ctx.lineWidth = 1.6;
  ctx.setLineDash([5, 5]);

  for (const src of upstream) {
    ctx.beginPath();
    const mx = (src.x + focusFish.x) / 2;
    const my = (src.y + focusFish.y) / 2 - 28;
    ctx.moveTo(src.x, src.y);
    ctx.quadraticCurveTo(mx, my, focusFish.x, focusFish.y);
    ctx.strokeStyle = "rgba(142, 224, 201, 0.72)";
    ctx.stroke();
  }

  for (const dst of downstream) {
    ctx.beginPath();
    const mx = (focusFish.x + dst.x) / 2;
    const my = (focusFish.y + dst.y) / 2 + 28;
    ctx.moveTo(focusFish.x, focusFish.y);
    ctx.quadraticCurveTo(mx, my, dst.x, dst.y);
    ctx.strokeStyle = "rgba(246, 183, 143, 0.72)";
    ctx.stroke();
  }

  ctx.restore();
}

function drawSingleFish(f, isHovered, isSelected) {
  const palette = getTeamPalette(f.note.team);
  const len = f.size;
  const halfW = len * 0.34;
  const wag = Math.sin(state.time * f.tailSpeed + f.tailPhase) * (len * 0.22);

  ctx.save();
  ctx.translate(f.x, f.y);
  ctx.rotate(f.angle);

  // Subtle depth shadow (fast alpha path, zero shadowBlur cost)
  ctx.fillStyle = "rgba(3, 9, 12, 0.32)";
  ctx.beginPath();
  ctx.ellipse(-2, 7, len * 0.56, halfW * 0.78, 0, 0, Math.PI * 2);
  ctx.fill();

  // Selection or hover halo
  if (isSelected || isHovered) {
    ctx.strokeStyle = isSelected ? "#f6f4ef" : "rgba(246, 244, 239, 0.65)";
    ctx.lineWidth = isSelected ? 2 : 1.3;
    ctx.beginPath();
    ctx.ellipse(0, 0, len * 0.76, halfW * 1.55, 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Pectoral fins
  ctx.fillStyle = palette.fin;
  ctx.globalAlpha = 0.72;
  ctx.beginPath();
  ctx.moveTo(len * 0.1, halfW * 0.55);
  ctx.quadraticCurveTo(-len * 0.08, halfW * 1.55, -len * 0.22, halfW * 0.6);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(len * 0.1, -halfW * 0.55);
  ctx.quadraticCurveTo(-len * 0.08, -halfW * 1.55, -len * 0.22, -halfW * 0.6);
  ctx.closePath();
  ctx.fill();

  // Articulated tail fin
  ctx.globalAlpha = 0.85;
  ctx.beginPath();
  ctx.moveTo(-len * 0.42, 0);
  ctx.quadraticCurveTo(-len * 0.72, wag * 0.6 - halfW * 0.9, -len * 0.95, wag - halfW * 0.75);
  ctx.quadraticCurveTo(-len * 0.74, wag * 0.85, -len * 0.95, wag + halfW * 0.75);
  ctx.quadraticCurveTo(-len * 0.72, wag * 0.6 + halfW * 0.9, -len * 0.42, 0);
  ctx.closePath();
  ctx.fill();

  // Torpedo koi body
  ctx.globalAlpha = 1;
  ctx.fillStyle = palette.body;
  ctx.beginPath();
  ctx.moveTo(len * 0.58, 0);
  ctx.bezierCurveTo(len * 0.36, -halfW * 1.15, -len * 0.15, -halfW * 0.92, -len * 0.52, 0);
  ctx.bezierCurveTo(-len * 0.15, halfW * 0.92, len * 0.36, halfW * 1.15, len * 0.58, 0);
  ctx.closePath();
  ctx.fill();

  // Dorsal spine highlight
  ctx.fillStyle = palette.accent;
  ctx.globalAlpha = 0.42;
  ctx.beginPath();
  ctx.ellipse(len * 0.08, 0, len * 0.26, halfW * 0.28, 0, 0, Math.PI * 2);
  ctx.fill();

  // Eyes
  ctx.globalAlpha = 0.9;
  ctx.fillStyle = "#0d1a1f";
  ctx.beginPath();
  ctx.arc(len * 0.34, -halfW * 0.36, Math.max(1.2, len * 0.05), 0, Math.PI * 2);
  ctx.arc(len * 0.34, halfW * 0.36, Math.max(1.2, len * 0.05), 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

function drawFrame(now) {
  if (!state.lastFrameTime) state.lastFrameTime = now;
  const elapsed = Math.min(0.05, (now - state.lastFrameTime) / 1000);
  state.lastFrameTime = now;
  const dt = state.paused ? 0 : elapsed;
  state.time += dt;

  updateFishPositions(dt);
  updateHover();
  drawRiverBackground();

  const visibleFish = getVisibleFish();
  const focusId = state.hoveredId || state.selectedId;
  const focusFish = focusId ? visibleFish.find((f) => f.note.id === focusId) : null;

  drawChainHighlight(visibleFish);
  drawCausalArcs(focusFish, visibleFish);

  for (const f of visibleFish) {
    drawSingleFish(f, f.note.id === state.hoveredId, f.note.id === state.selectedId);
  }
}

function renderFrame(now) {
  try {
    drawFrame(now);
  } catch (err) {
    // Never let one bad frame stop the animation loop
    console.error(err);
    if (!state.frameErrorShown) {
      state.frameErrorShown = true;
      setStatus(`Rendering error: ${err.message}. Try reloading your notes.`, { error: true });
    }
  } finally {
    requestAnimationFrame(renderFrame);
  }
}

// Recompute hover from the last pointer position so moving fish update it too
function updateHover() {
  const { pointer } = state;
  const hit = pointer.inside && !state.drawing ? hitTestFish(pointer.x, pointer.y) : null;
  state.hoveredId = hit ? hit.note.id : null;
  canvas.style.cursor = hit ? "pointer" : "crosshair";
  updateTooltip(hit, pointer.clientX, pointer.clientY);
}

function hitTestFish(x, y) {
  const visible = getVisibleFish();
  let best = null;
  let bestDist = Infinity;
  for (const f of visible) {
    const hitRadius = Math.max(20, f.size * 0.9);
    const d = Math.hypot(x - f.x, y - f.y);
    if (d <= hitRadius && d < bestDist) {
      best = f;
      bestDist = d;
    }
  }
  return best;
}

function updateTooltip(fish, clientX, clientY) {
  if (!fish) {
    if (state.tooltipId !== null) {
      tooltipEl.classList.remove("is-visible");
      state.tooltipId = null;
    }
    return;
  }
  const rect = canvas.getBoundingClientRect();
  const relX = clientX - rect.left;
  const relY = clientY - rect.top;
  if (state.tooltipId !== fish.note.id) {
    state.tooltipId = fish.note.id;
    tooltipEl.innerHTML = `
    <div class="tooltip-title">${escapeHtml(fish.note.title)}</div>
    <div class="tooltip-meta">${escapeHtml(fish.note.stage)} &middot; ${escapeHtml(fish.note.team)} &middot; Severity ${escapeHtml(fish.note.severity)}/5</div>
  `;
    tooltipEl.classList.add("is-visible");
  }
  const left = Math.min(rect.width - 270, Math.max(10, relX + 14));
  const top = Math.max(10, relY - 56);
  tooltipEl.style.left = `${left}px`;
  tooltipEl.style.top = `${top}px`;
}

function setStatus(message, { error = false } = {}) {
  const banner = document.getElementById("status-banner");
  banner.textContent = message;
  banner.classList.toggle("is-error", error);
}

function notesByStage(stage) {
  return state.notes.filter((n) => n.stage === stage).length;
}

function selectNote(id, { chain = false, focusDrawer = false } = {}) {
  state.selectedId = id;
  if (chain) {
    const entry = state.rootCauses.find((r) => r.id === id);
    state.chainRootId = entry ? id : null;
    state.chainIds = entry ? new Set([id, ...entry.affectedIds]) : null;
  } else if (state.chainIds && !state.chainIds.has(id)) {
    state.chainIds = null;
    state.chainRootId = null;
  }
  renderDrawer();
  renderIssueList();
  renderRootCauses();
  if (focusDrawer) document.getElementById("drawer-title").focus();
}

function clearSelection() {
  state.selectedId = null;
  state.chainIds = null;
  state.chainRootId = null;
  renderDrawer();
  renderIssueList();
  renderRootCauses();
}

function renderDrawer() {
  const eyebrow = document.getElementById("drawer-eyebrow");
  const title = document.getElementById("drawer-title");
  const clearBtn = document.getElementById("drawer-clear-btn");
  const content = document.getElementById("drawer-content");

  const selected = state.notes.find((n) => n.id === state.selectedId) || null;
  if (!selected) {
    eyebrow.textContent = "Workshop inspector";
    title.textContent = "Select a fish in the stream";
    clearBtn.hidden = true;

    content.innerHTML = `
      <p class="drawer-empty">
        Click any swimming fish to inspect the note behind it, trace its upstream root causes, and see which downstream client symptoms it drives.
      </p>
      <div class="stage-summary-list">
        <div class="stage-stat"><strong>${notesByStage("upstream")}</strong><span>Upstream</span></div>
        <div class="stage-stat"><strong>${notesByStage("midstream")}</strong><span>Midstream</span></div>
        <div class="stage-stat"><strong>${notesByStage("downstream")}</strong><span>Downstream</span></div>
      </div>
      <p class="drawer-empty">
        Load your own team's Markdown notes or a whole Obsidian vault with YAML frontmatter (<code>stage</code>, <code>severity</code>, <code>team</code>, <code>upstreamCauses</code>) using <strong>Load folder</strong>, <strong>Load .md / .json</strong>, or drag and drop. Files stay 100% inside your browser.
      </p>
    `;
    return;
  }

  eyebrow.textContent = `${selected.team} team issue`;
  title.textContent = selected.title;
  clearBtn.hidden = false;

  const byId = new Map(state.notes.map((n) => [n.id, n]));
  const causes = state.analysis.causesById.get(selected.id) || [];
  const downstreamMatches = (state.analysis.downstreamOf.get(selected.id) || [])
    .map((id) => byId.get(id))
    .filter(Boolean);
  const unresolvedCount = causes.filter((c) => !c.targetId).length;

  const causesHtml = causes.length
    ? `<ul class="cause-list">
        ${causes
          .map((cause) => {
            const match = cause.targetId ? byId.get(cause.targetId) : null;
            if (match) {
              return `<li><button type="button" class="cause-item cause-btn" data-jump-id="${escapeHtml(match.id)}">&larr; ${escapeHtml(cause.label)}</button></li>`;
            }
            return `<li class="cause-item is-unresolved" title="${escapeHtml(cause.raw)}"><span class="unresolved-tag">unresolved:</span> ${escapeHtml(cause.label)}</li>`;
          })
          .join("")}
      </ul>`
    : `<p class="drawer-empty">No upstream root causes recorded.</p>`;

  const effectsHtml = downstreamMatches.length
    ? `<div class="drawer-section-label">Downstream impact (${downstreamMatches.length})</div>
      <ul class="cause-list">
        ${downstreamMatches
          .map(
            (m) =>
              `<li><button type="button" class="cause-item cause-btn" data-jump-id="${escapeHtml(m.id)}">&rarr; ${escapeHtml(m.title)} (${escapeHtml(m.stage)})</button></li>`
          )
          .join("")}
      </ul>`
    : "";

  content.innerHTML = `
    <div class="drawer-badges">
      <span class="stage-pill ${escapeHtml(selected.stage)}">${escapeHtml(selected.stage)}</span>
      <span class="meta-pill">Severity ${escapeHtml(selected.severity)} / 5</span>
      <span class="meta-pill">${escapeHtml(selected.team)}</span>
      ${selected.owner ? `<span class="meta-pill">Owner: ${escapeHtml(selected.owner)}</span>` : ""}
    </div>
    <p class="drawer-body">${escapeHtml(selected.body)}</p>
    <div>
      <div class="drawer-section-label">Upstream causes (${causes.length}${unresolvedCount ? `, ${unresolvedCount} unresolved` : ""})</div>
      ${causesHtml}
    </div>
    ${effectsHtml}
    ${selected.sourcePath ? `<div class="source-foot">Source: ${escapeHtml(selected.sourcePath)}</div>` : ""}
  `;

  content.querySelectorAll("button[data-jump-id]").forEach((btn) => {
    btn.addEventListener("click", () => selectNote(btn.dataset.jumpId, { focusDrawer: true }));
  });
}

// Keyboard-accessible mirror of the canvas, synced with the stage and team filters
function renderIssueList() {
  const list = document.getElementById("issue-list");
  const count = document.getElementById("issue-list-count");
  const visible = getVisibleFish()
    .map((f) => f.note)
    .sort((a, b) => b.severity - a.severity || a.title.localeCompare(b.title));
  count.textContent = String(visible.length);
  list.innerHTML = visible.length
    ? visible
        .map(
          (note) => `<li><button type="button" class="issue-btn" data-note-id="${escapeHtml(note.id)}"${
            note.id === state.selectedId ? ' aria-current="true"' : ""
          }><span class="issue-btn-title">${escapeHtml(note.title)}</span><span class="issue-btn-meta">${escapeHtml(note.stage)} &middot; ${escapeHtml(note.team)} &middot; S${escapeHtml(note.severity)}</span></button></li>`
        )
        .join("")
    : `<li class="drawer-empty">No issues match the current filters.</li>`;
}

function renderRootCauses() {
  const list = document.getElementById("root-cause-list");
  if (!state.rootCauses.length) {
    list.innerHTML = `<li class="drawer-empty">No linked causes yet. Reference other notes in <code>upstreamCauses</code> (titles, filenames, aliases or <code>[[wikilinks]]</code>) to rank root causes.</li>`;
    return;
  }
  list.innerHTML = state.rootCauses
    .map(
      (entry) => `<li><button type="button" class="rank-btn" data-root-id="${escapeHtml(entry.id)}" aria-pressed="${
        entry.id === state.chainRootId ? "true" : "false"
      }"><span class="rank-title">${escapeHtml(entry.title)}</span><span class="rank-meta">impact ${escapeHtml(entry.impact)} &middot; ${escapeHtml(entry.affectedIds.length)} downstream note${entry.affectedIds.length === 1 ? "" : "s"}</span></button></li>`
    )
    .join("");
}

function refreshMetaAndFilters() {
  const visible = getVisibleFish();
  const teams = [...new Set(state.notes.map((n) => n.team))].sort();

  const teamSelect = document.getElementById("team-filter");
  const prevTeam = state.teamFilter;
  teamSelect.innerHTML = `<option value="all">All teams (${state.notes.length})</option>`;
  for (const team of teams) {
    const count = state.notes.filter((n) => n.team === team).length;
    const opt = document.createElement("option");
    opt.value = team;
    opt.textContent = `${team} (${count})`;
    teamSelect.appendChild(opt);
  }
  teamSelect.value = teams.includes(prevTeam) ? prevTeam : "all";
  state.teamFilter = teamSelect.value;

  const legend = document.getElementById("team-legend");
  legend.innerHTML = teams
    .map((team) => {
      const c = getTeamPalette(team);
      return `<span class="legend-dot"><span class="legend-swatch" style="background:${escapeHtml(c.body)}"></span>${escapeHtml(team)}</span>`;
    })
    .join("");

  const meta = document.getElementById("stream-meta");
  const unresolved = state.analysis.unresolved.length;
  meta.innerHTML = `
    <span><strong>${visible.length}</strong> of <strong>${state.notes.length}</strong> fish visible</span>
    <span>Upstream: <strong>${notesByStage("upstream")}</strong></span>
    <span>Midstream: <strong>${notesByStage("midstream")}</strong></span>
    <span>Downstream: <strong>${notesByStage("downstream")}</strong></span>
    <span title="Cause references that match no loaded note by filename, title, id or alias">Unresolved links: <strong>${unresolved}</strong></span>
  `;
  renderIssueList();
}

function setNotes(notes, statusMessage = null) {
  state.notes = notes;
  state.fish = buildFishFromNotes(notes);
  state.analysis = analyzeLinks(notes);
  state.rootCauses = rankRootCauses(notes, state.analysis, 5);
  state.chainIds = null;
  state.chainRootId = null;
  state.hoveredId = null;
  state.frameErrorShown = false;
  if (state.selectedId && !notes.some((n) => n.id === state.selectedId)) {
    state.selectedId = null;
  }
  refreshMetaAndFilters();
  renderDrawer();
  renderRootCauses();
  if (statusMessage) {
    setStatus(statusMessage);
  }
}

// Debug only (?debug=1&stress=N): multiply notes to stress-test rendering
function setStressFishCount(count) {
  const base = state.notes.length ? state.notes : [];
  if (!base.length) return;
  const expanded = [];
  for (let i = 0; i < count; i++) {
    const src = base[i % base.length];
    expanded.push({
      ...src,
      id: `${src.id}-s${i + 1}`,
      title: i < base.length ? src.title : `${src.title} (#${i + 1})`
    });
  }
  setNotes(expanded, `Stress test mode active: ${expanded.length} fish swimming on canvas.`);
}

function resizeCanvas() {
  const wrap = document.getElementById("river-canvas-wrap");
  const rect = wrap.getBoundingClientRect();
  const prevW = state.width || rect.width;
  const prevH = state.height || rect.height;

  state.width = Math.max(300, Math.round(rect.width));
  state.height = Math.max(380, Math.round(rect.height));
  state.dpr = Math.min(2, window.devicePixelRatio || 1);

  canvas.width = Math.round(state.width * state.dpr);
  canvas.height = Math.round(state.height * state.dpr);
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);

  if (state.curvePoints.length >= 2 && prevW > 0 && prevH > 0) {
    const sx = state.width / prevW;
    const sy = state.height / prevH;
    state.curvePoints = state.curvePoints.map((pt) => ({ x: pt.x * sx, y: pt.y * sy }));
  } else {
    state.curvePoints = buildDefaultCurve(state.width, state.height);
  }
  state.sampledCurve = resampleCurve(state.curvePoints);
}

function getCanvasCoords(ev) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ev.clientX - rect.left,
    y: ev.clientY - rect.top
  };
}

function trackPointer(ev) {
  const pt = getCanvasCoords(ev);
  state.pointer = { x: pt.x, y: pt.y, clientX: ev.clientX, clientY: ev.clientY, inside: true };
  return pt;
}

function endPointerGesture() {
  state.drawing = false;
  state.pointerDown = null;
  state.curveBeforeDraw = null;
  state.draftPoints = [];
}

function setMotionPaused(paused) {
  state.paused = paused;
  const btn = document.getElementById("motion-btn");
  btn.setAttribute("aria-pressed", paused ? "true" : "false");
  btn.textContent = paused ? "Resume motion" : "Pause motion";
}

// ---------------------------------------------------------------------------
// File, folder and drag-and-drop loading
// ---------------------------------------------------------------------------

function isHiddenPath(path) {
  return String(path).split(/[\\/]/).some((segment) => segment.startsWith("."));
}

// files: [{ path, file }]
async function loadNoteFiles(files, sourceLabel) {
  try {
    const visibleFiles = files.filter(({ path }) => !isHiddenPath(path));
    const noteFiles = visibleFiles.filter(({ path }) => isNoteFile(path));
    const ignored = visibleFiles.length - noteFiles.length;
    if (!noteFiles.length) {
      setStatus(`No .md or .json notes found in ${sourceLabel}. Your current notes were kept.`, { error: true });
      return;
    }

    const entries = await Promise.all(
      noteFiles.map(async ({ path, file }) => ({ sourcePath: path, content: await file.text() }))
    );
    const { notes, skipped, defaulted } = parseNoteEntries(entries);
    if (!notes.length) {
      const reason = skipped[0] ? ` (${skipped[0].sourcePath}: ${skipped[0].reason})` : "";
      setStatus(`Could not read any notes from ${sourceLabel}${reason}. Your current notes were kept.`, { error: true });
      return;
    }

    state.selectedId = null;
    setNotes(notes);
    const skippedCount = skipped.length + ignored;
    const report = [
      `Loaded ${notes.length} note${notes.length === 1 ? "" : "s"} from ${sourceLabel}`,
      `${skippedCount} skipped`,
      `${defaulted} defaulted (untagged)`,
      `${state.analysis.unresolved.length} unresolved link${state.analysis.unresolved.length === 1 ? "" : "s"}`
    ].join(" · ");
    const firstProblem = skipped[0] ? ` First skipped: ${skipped[0].sourcePath} (${skipped[0].reason}).` : "";
    setStatus(`${report}. Files stay in your browser.${firstProblem}`, { error: skipped.length > 0 });
  } catch (err) {
    console.error(err);
    setStatus(`Could not load ${sourceLabel}: ${err.message}. Your current notes were kept.`, { error: true });
  }
}

function readDirectoryBatch(reader) {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

function readEntryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function walkEntry(entry, out) {
  if (isHiddenPath(entry.name)) return;
  if (entry.isFile) {
    const path = entry.fullPath.replace(/^\/+/, "");
    out.push({ path, file: isNoteFile(path) ? await readEntryFile(entry) : null });
    return;
  }
  if (!entry.isDirectory) return;
  // readEntries returns results in batches; keep calling until it returns none
  const reader = entry.createReader();
  const children = [];
  for (;;) {
    const batch = await readDirectoryBatch(reader);
    if (!batch.length) break;
    children.push(...batch);
  }
  for (const child of children) {
    await walkEntry(child, out);
  }
}

async function handleDrop(dataTransfer) {
  // DataTransfer items are only valid synchronously, so collect every entry before awaiting
  const roots = [];
  const looseFiles = [];
  const items = Array.from(dataTransfer.items || []);
  for (const item of items) {
    if (item.kind !== "file") continue;
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry) {
      roots.push(entry);
    } else {
      const file = item.getAsFile();
      if (file) looseFiles.push({ path: file.name, file });
    }
  }
  if (!items.length) {
    for (const file of Array.from(dataTransfer.files || [])) looseFiles.push({ path: file.name, file });
  }

  const collected = [...looseFiles];
  for (const root of roots) {
    await walkEntry(root, collected);
  }
  const label = roots.length === 1 && roots[0].isDirectory ? `folder "${roots[0].name}"` : "dropped files";
  await loadNoteFiles(collected, label);
}

function filesFromInput(input) {
  return Array.from(input.files || []).map((file) => ({
    path: file.webkitRelativePath || file.name,
    file
  }));
}

function bindEvents() {
  canvas.addEventListener("pointerdown", (ev) => {
    const pt = trackPointer(ev);
    canvas.setPointerCapture(ev.pointerId);
    state.pointerDown = { x: pt.x, y: pt.y, onFish: Boolean(hitTestFish(pt.x, pt.y)) };
    state.drawing = false;
    state.draftPoints = [];
  });

  canvas.addEventListener("pointermove", (ev) => {
    const pt = trackPointer(ev);
    const down = state.pointerDown;
    if (!down) return;

    // Only start redrawing after a deliberate drag that did not begin on a fish
    if (!state.drawing) {
      const dist = Math.hypot(pt.x - down.x, pt.y - down.y);
      if (down.onFish || dist <= DRAW_THRESHOLD_PX) return;
      state.drawing = true;
      state.curveBeforeDraw = state.curvePoints;
      state.draftPoints = [{ x: down.x, y: down.y }];
    }
    state.draftPoints.push(pt);
    if (state.draftPoints.length >= 4) {
      state.curvePoints = [...state.draftPoints];
      state.sampledCurve = resampleCurve(state.curvePoints);
    }
  });

  canvas.addEventListener("pointerup", (ev) => {
    const pt = trackPointer(ev);
    if (!state.pointerDown) return;

    if (state.drawing) {
      if (state.draftPoints.length >= 4) {
        state.curvePoints = [...state.draftPoints];
        state.sampledCurve = resampleCurve(state.curvePoints);
        setStatus("Updated river path. Hover any fish to trace root causes or click to inspect details.");
      } else if (state.curveBeforeDraw) {
        state.curvePoints = state.curveBeforeDraw;
        state.sampledCurve = resampleCurve(state.curvePoints);
      }
    } else {
      const hit = hitTestFish(pt.x, pt.y);
      if (hit) selectNote(hit.note.id);
    }
    endPointerGesture();
  });

  canvas.addEventListener("pointercancel", () => {
    if (state.drawing && state.curveBeforeDraw) {
      state.curvePoints = state.curveBeforeDraw;
      state.sampledCurve = resampleCurve(state.curvePoints);
    }
    endPointerGesture();
    state.pointer.inside = false;
  });

  canvas.addEventListener("pointerleave", () => {
    state.pointer.inside = false;
  });

  document.getElementById("stage-filters").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-stage]");
    if (!btn) return;
    state.stageFilter = btn.dataset.stage;
    for (const el of document.querySelectorAll("#stage-filters .filter-btn")) {
      el.classList.toggle("is-active", el === btn);
      el.setAttribute("aria-pressed", el === btn ? "true" : "false");
    }
    refreshMetaAndFilters();
  });

  document.getElementById("team-filter").addEventListener("change", (ev) => {
    state.teamFilter = ev.target.value;
    refreshMetaAndFilters();
  });

  for (const btn of document.querySelectorAll("button[data-pick]")) {
    btn.addEventListener("click", () => document.getElementById(btn.dataset.pick).click());
  }

  document.getElementById("drawer-clear-btn").addEventListener("click", clearSelection);

  document.getElementById("issue-list").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-note-id]");
    if (btn) selectNote(btn.dataset.noteId, { focusDrawer: true });
  });

  document.getElementById("root-cause-list").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-root-id]");
    if (!btn) return;
    if (state.chainRootId === btn.dataset.rootId) {
      clearSelection();
      return;
    }
    selectNote(btn.dataset.rootId, { chain: true });
    const entry = state.rootCauses.find((r) => r.id === btn.dataset.rootId);
    if (entry) {
      setStatus(`Highlighting "${entry.title}" and the ${entry.affectedIds.length} downstream note${entry.affectedIds.length === 1 ? "" : "s"} it feeds (gold rings).`);
    }
  });

  document.getElementById("motion-btn").addEventListener("click", () => {
    setMotionPaused(!state.paused);
  });

  const reducedMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  if (reducedMotion) {
    setMotionPaused(reducedMotion.matches);
    reducedMotion.addEventListener?.("change", (ev) => setMotionPaused(ev.matches));
  }

  document.getElementById("reset-river-btn").addEventListener("click", () => {
    state.curvePoints = buildDefaultCurve(state.width, state.height);
    state.sampledCurve = resampleCurve(state.curvePoints);
    setStatus("River path reset to default S-curve.");
  });

  document.getElementById("sample-data-btn").addEventListener("click", async () => {
    try {
      await loadSampleNotes();
    } catch (err) {
      setStatus(`Could not load sample notes: ${err.message}`, { error: true });
    }
  });

  for (const [inputId, label] of [
    ["notes-upload", "selected files"],
    ["folder-upload", "selected folder"]
  ]) {
    document.getElementById(inputId).addEventListener("change", async (ev) => {
      const files = filesFromInput(ev.target);
      ev.target.value = "";
      if (!files.length) return;
      const folderName = inputId === "folder-upload" ? files[0].path.split("/")[0] : "";
      await loadNoteFiles(files, folderName ? `folder "${folderName}"` : label);
    });
  }

  const riverCard = document.querySelector(".river-card");
  const hasFiles = (ev) => Array.from(ev.dataTransfer?.types || []).includes("Files");
  window.addEventListener("dragover", (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
    riverCard.classList.add("is-dragover");
  });
  window.addEventListener("dragleave", (ev) => {
    if (!ev.relatedTarget) riverCard.classList.remove("is-dragover");
  });
  window.addEventListener("drop", (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    riverCard.classList.remove("is-dragover");
    handleDrop(ev.dataTransfer).catch((err) => {
      console.error(err);
      setStatus(`Could not read dropped files: ${err.message}`, { error: true });
    });
  });

  window.addEventListener("resize", resizeCanvas);
}

async function loadSampleNotes() {
  const res = await fetch("./data/sample-team-issues.json", { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading sample-team-issues.json`);
  const { notes } = parseNoteEntries([{ sourcePath: "sample-team-issues.json", content: await res.text() }]);
  if (!notes.length) throw new Error("sample-team-issues.json contains no notes");
  setNotes(
    notes,
    `Loaded ${notes.length} sample team issues across Sales, GTM, Marketing, Delivery, and Ops. Drag across the water to redraw the river.`
  );
}

function exposeDebugHooks() {
  window.__fishStream = {
    getState: () => ({
      totalNotes: state.notes.length,
      visibleCount: getVisibleFish().length,
      stageFilter: state.stageFilter,
      selectedId: state.selectedId,
      hoveredId: state.hoveredId,
      paused: state.paused,
      unresolvedLinks: state.analysis.unresolved.length,
      curvePointCount: state.curvePoints.length,
      curveStart: state.sampledCurve[0] || null,
      curveEnd: state.sampledCurve[state.sampledCurve.length - 1] || null
    }),
    getVisibleFishPositions: () => {
      const rect = canvas.getBoundingClientRect();
      return getVisibleFish().map((f) => ({
        id: f.note.id,
        title: f.note.title,
        stage: f.note.stage,
        clientX: rect.left + f.x,
        clientY: rect.top + f.y
      }));
    },
    setStressFishCount
  };
}

async function init() {
  resizeCanvas();
  bindEvents();
  renderDrawer();
  renderRootCauses();
  requestAnimationFrame(renderFrame);

  try {
    await loadSampleNotes();
    // Debug-only helpers: ?debug=1 exposes window.__fishStream, ?debug=1&stress=N multiplies fish
    if (DEBUG) {
      const stressParam = Number(new URLSearchParams(window.location.search).get("stress"));
      if (Number.isInteger(stressParam) && stressParam > 0) {
        setStressFishCount(Math.min(stressParam, 2000));
      }
    }
  } catch (err) {
    setStatus(`Could not load sample notes. Serve over HTTP with npm run serve. (${err.message})`, { error: true });
  }

  if (DEBUG) exposeDebugHooks();
}

init();
