import { parseNotesBatch } from "./scripts/parse-notes.mjs";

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
  stageFilter: "all",
  teamFilter: "all",
  selectedId: null,
  hoveredId: null,
  curvePoints: [],
  sampledCurve: [],
  drawing: false,
  draftPoints: [],
  pointerDownPos: null,
  dragMoved: false,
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
    .replace(/"/g, "&quot;");
}

function getTeamPalette(team) {
  return TEAM_COLORS[team] || TEAM_COLORS.General;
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
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = width * (0.06 + t * 0.88);
    const y = height * (0.52 + Math.sin(t * Math.PI * 2 - 0.6) * 0.22);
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
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, "#0c1c22");
  grad.addColorStop(0.5, "#112830");
  grad.addColorStop(1, "#0b1a20");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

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
  const titleLower = focusFish.note.title.toLowerCase();
  const focusCauses = new Set(focusFish.note.upstreamCauses.map((c) => c.toLowerCase()));

  const upstream = [];
  const downstream = [];
  for (const candidate of visibleFish) {
    if (candidate.note.id === focusFish.note.id) continue;
    if (focusCauses.has(candidate.note.title.toLowerCase())) {
      upstream.push(candidate);
    }
    if (candidate.note.upstreamCauses.some((c) => c.toLowerCase() === titleLower)) {
      downstream.push(candidate);
    }
  }
  return { upstream, downstream };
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

function renderFrame(now) {
  if (!state.lastFrameTime) state.lastFrameTime = now;
  const dt = Math.min(0.05, (now - state.lastFrameTime) / 1000);
  state.lastFrameTime = now;
  state.time += dt;

  updateFishPositions(dt);
  drawRiverBackground();

  const visibleFish = getVisibleFish();
  const focusId = state.hoveredId || state.selectedId;
  const focusFish = focusId ? visibleFish.find((f) => f.note.id === focusId) : null;

  drawCausalArcs(focusFish, visibleFish);

  for (const f of visibleFish) {
    drawSingleFish(f, f.note.id === state.hoveredId, f.note.id === state.selectedId);
  }

  requestAnimationFrame(renderFrame);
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
    tooltipEl.classList.remove("is-visible");
    return;
  }
  const rect = canvas.getBoundingClientRect();
  const relX = clientX - rect.left;
  const relY = clientY - rect.top;
  tooltipEl.innerHTML = `
    <div class="tooltip-title">${escapeHtml(fish.note.title)}</div>
    <div class="tooltip-meta">${escapeHtml(fish.note.stage)} &middot; ${escapeHtml(fish.note.team)} &middot; Severity ${fish.note.severity}/5</div>
  `;
  tooltipEl.classList.add("is-visible");
  const left = Math.min(rect.width - 270, Math.max(10, relX + 14));
  const top = Math.max(10, relY - 56);
  tooltipEl.style.left = `${left}px`;
  tooltipEl.style.top = `${top}px`;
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

    const up = state.notes.filter((n) => n.stage === "upstream").length;
    const mid = state.notes.filter((n) => n.stage === "midstream").length;
    const down = state.notes.filter((n) => n.stage === "downstream").length;

    content.innerHTML = `
      <p class="drawer-empty">
        Click any swimming fish to inspect the note behind it, trace its upstream root causes, and see which downstream client symptoms it drives.
      </p>
      <div class="stage-summary-list">
        <div class="stage-stat"><strong>${up}</strong><span>Upstream</span></div>
        <div class="stage-stat"><strong>${mid}</strong><span>Midstream</span></div>
        <div class="stage-stat"><strong>${down}</strong><span>Downstream</span></div>
      </div>
      <p class="drawer-empty">
        Load your own team's Markdown notes with YAML frontmatter (<code>stage</code>, <code>severity</code>, <code>team</code>, <code>upstreamCauses</code>) using <strong>Load .md / .json</strong>. Files stay 100% inside your browser.
      </p>
    `;
    return;
  }

  eyebrow.textContent = `${selected.team} team issue`;
  title.textContent = selected.title;
  clearBtn.hidden = false;

  const noteByTitle = new Map(state.notes.map((n) => [n.title.toLowerCase(), n]));
  const downstreamMatches = state.notes.filter((n) =>
    n.upstreamCauses.some((c) => c.toLowerCase() === selected.title.toLowerCase())
  );

  const causesHtml = selected.upstreamCauses.length
    ? `<ul class="cause-list">
        ${selected.upstreamCauses
          .map((cause) => {
            const match = noteByTitle.get(cause.toLowerCase());
            if (match) {
              return `<li><button type="button" class="cause-item cause-btn" data-jump-id="${escapeHtml(match.id)}">&larr; ${escapeHtml(cause)}</button></li>`;
            }
            return `<li class="cause-item">${escapeHtml(cause)}</li>`;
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
      <span class="meta-pill">Severity ${selected.severity} / 5</span>
      <span class="meta-pill">${escapeHtml(selected.team)}</span>
      ${selected.owner ? `<span class="meta-pill">Owner: ${escapeHtml(selected.owner)}</span>` : ""}
    </div>
    <p class="drawer-body">${escapeHtml(selected.body)}</p>
    <div>
      <div class="drawer-section-label">Upstream causes (${selected.upstreamCauses.length})</div>
      ${causesHtml}
    </div>
    ${effectsHtml}
    ${selected.sourcePath ? `<div class="source-foot">Source: ${escapeHtml(selected.sourcePath)}</div>` : ""}
  `;

  content.querySelectorAll("button[data-jump-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedId = btn.dataset.jumpId;
      renderDrawer();
    });
  });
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
      return `<span class="legend-dot"><span class="legend-swatch" style="background:${c.body}"></span>${escapeHtml(team)}</span>`;
    })
    .join("");

  const meta = document.getElementById("stream-meta");
  const up = state.notes.filter((n) => n.stage === "upstream").length;
  const mid = state.notes.filter((n) => n.stage === "midstream").length;
  const down = state.notes.filter((n) => n.stage === "downstream").length;
  meta.innerHTML = `
    <span><strong>${visible.length}</strong> of <strong>${state.notes.length}</strong> fish visible</span>
    <span>Upstream: <strong>${up}</strong></span>
    <span>Midstream: <strong>${mid}</strong></span>
    <span>Downstream: <strong>${down}</strong></span>
  `;
}

function setNotes(notes, statusMessage = null) {
  state.notes = notes;
  state.fish = buildFishFromNotes(notes);
  if (state.selectedId && !notes.some((n) => n.id === state.selectedId)) {
    state.selectedId = null;
  }
  refreshMetaAndFilters();
  renderDrawer();
  if (statusMessage) {
    document.getElementById("status-banner").textContent = statusMessage;
  }
}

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

function bindEvents() {
  canvas.addEventListener("pointerdown", (ev) => {
    canvas.setPointerCapture(ev.pointerId);
    const pt = getCanvasCoords(ev);
    state.drawing = true;
    state.dragMoved = false;
    state.pointerDownPos = pt;
    state.draftPoints = [pt];
  });

  canvas.addEventListener("pointermove", (ev) => {
    const pt = getCanvasCoords(ev);
    if (state.drawing) {
      const dist = Math.hypot(pt.x - state.pointerDownPos.x, pt.y - state.pointerDownPos.y);
      if (dist > 10) {
        state.dragMoved = true;
      }
      state.draftPoints.push(pt);
      if (state.dragMoved && state.draftPoints.length >= 4) {
        state.curvePoints = [...state.draftPoints];
        state.sampledCurve = resampleCurve(state.curvePoints);
      }
      return;
    }

    const hit = hitTestFish(pt.x, pt.y);
    state.hoveredId = hit ? hit.note.id : null;
    canvas.style.cursor = hit ? "pointer" : "crosshair";
    updateTooltip(hit, ev.clientX, ev.clientY);
  });

  canvas.addEventListener("pointerup", (ev) => {
    if (!state.drawing) return;
    const pt = getCanvasCoords(ev);
    state.drawing = false;

    if (state.dragMoved && state.draftPoints.length >= 4) {
      state.curvePoints = [...state.draftPoints];
      state.sampledCurve = resampleCurve(state.curvePoints);
      document.getElementById("status-banner").textContent =
        "Updated river path. Hover any fish to trace root causes or click to inspect details.";
    } else {
      const hit = hitTestFish(pt.x, pt.y);
      if (hit) {
        state.selectedId = hit.note.id;
        renderDrawer();
      }
    }
    state.draftPoints = [];
    state.dragMoved = false;
  });

  canvas.addEventListener("pointerleave", () => {
    state.hoveredId = null;
    updateTooltip(null, 0, 0);
  });

  document.getElementById("stage-filters").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-stage]");
    if (!btn) return;
    state.stageFilter = btn.dataset.stage;
    for (const el of document.querySelectorAll("#stage-filters .filter-btn")) {
      el.classList.toggle("is-active", el === btn);
    }
    refreshMetaAndFilters();
  });

  document.getElementById("team-filter").addEventListener("change", (ev) => {
    state.teamFilter = ev.target.value;
    refreshMetaAndFilters();
  });

  document.getElementById("drawer-clear-btn").addEventListener("click", () => {
    state.selectedId = null;
    renderDrawer();
  });

  document.getElementById("reset-river-btn").addEventListener("click", () => {
    state.curvePoints = buildDefaultCurve(state.width, state.height);
    state.sampledCurve = resampleCurve(state.curvePoints);
    document.getElementById("status-banner").textContent = "River path reset to default S-curve.";
  });

  document.getElementById("sample-data-btn").addEventListener("click", async () => {
    await loadSampleNotes();
  });

  document.getElementById("notes-upload").addEventListener("change", async (ev) => {
    const files = Array.from(ev.target.files || []);
    if (!files.length) return;

    const loadedNotes = [];
    const mdEntries = [];
    for (const file of files) {
      const text = await file.text();
      if (file.name.toLowerCase().endsWith(".json")) {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) loadedNotes.push(...parsed);
      } else {
        mdEntries.push({ sourcePath: file.name, content: text });
      }
    }
    if (mdEntries.length) {
      loadedNotes.push(...parseNotesBatch(mdEntries));
    }
    if (loadedNotes.length) {
      setNotes(
        loadedNotes,
        `Loaded ${loadedNotes.length} local note${loadedNotes.length === 1 ? "" : "s"} directly in browser (zero uploads).`
      );
    }
    ev.target.value = "";
  });

  window.addEventListener("resize", resizeCanvas);
}

async function loadSampleNotes() {
  const res = await fetch("./data/sample-team-issues.json", { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading sample-team-issues.json`);
  const notes = await res.json();
  setNotes(
    notes,
    `Loaded ${notes.length} sample team issues across Sales, GTM, Marketing, Delivery, and Ops. Drag across the water to redraw the river.`
  );
}

async function init() {
  resizeCanvas();
  bindEvents();
  try {
    await loadSampleNotes();
    const params = new URLSearchParams(window.location.search);
    const stressParam = Number(params.get("stress"));
    if (Number.isInteger(stressParam) && stressParam > 0) {
      setStressFishCount(stressParam);
    }
  } catch (err) {
    document.getElementById("status-banner").textContent =
      `Could not load sample notes. Serve over HTTP (npm run serve). (${err.message})`;
  }

  window.__fishStream = {
    getState: () => ({
      totalNotes: state.notes.length,
      visibleCount: getVisibleFish().length,
      stageFilter: state.stageFilter,
      selectedId: state.selectedId,
      hoveredId: state.hoveredId,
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

  requestAnimationFrame(renderFrame);
}

init();
