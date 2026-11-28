// Draws markups and tool previews into the SVG overlay. Geometry is stored in
// PDF space; converted to the viewBox (viewport@1) here. Sizes are paper-space
// points, so markups look like printed PDF annotations at any zoom.

import { state, type Markup, type Pt, calibrationFor, calibrationForMarkup, defaultLabel, ratioOn } from './state';
import type { FillPattern } from '../engine/types';
import { markupsLayer, previewLayer, pdfToView } from './viewer';
import { formatMarkupValue } from '../engine/export';
import { formatLength, formatArea } from '../engine/units';
import { markupAngle } from '../engine/geometry';
import { isVisibleLayer } from './layers';
import { ratioForMetersPerPt } from '../engine/units';

const NS = 'http://www.w3.org/2000/svg';

export const COLORS: Record<string, string> = {
  length: '#e11d48',
  area: '#7c3aed',
  count: '#0284c7',
  perimeter: '#0d9488',
  volume: '#4f46e5',
  angle: '#db2777',
  note: '#d97706',
  calibrate: '#d97706',
};

/**
 * Fill identity for a new area/volume: colour + texture + opacity cycle
 * together (Trello card-cover style), so two areas are never told apart by
 * colour alone. The index counts the area/volume markups already on the
 * page, so each new area gets the next combination; colour and pattern
 * cycle at different lengths (8 × 6), so the pairing only repeats after 24.
 */
export const AREA_FILL_COLORS = ['#7c3aed', '#0d9488', '#e11d48', '#0284c7', '#d97706', '#059669', '#db2777', '#4f46e5'];
export const FILL_PATTERNS: FillPattern[] = ['solid', 'diagonal', 'dots', 'crosshatch', 'horizontal', 'vertical'];
const FILL_OPACITIES = [0.12, 0.18, 0.09, 0.14];

export function nextAreaFill(): { fillColor: string; fillPattern: FillPattern; fillOpacity: number } {
  const n = state.markups.filter((m) => (m.type === 'area' || m.type === 'volume') && m.page === state.pageNum).length;
  return {
    fillColor: AREA_FILL_COLORS[n % AREA_FILL_COLORS.length],
    fillPattern: FILL_PATTERNS[n % FILL_PATTERNS.length],
    fillOpacity: FILL_OPACITIES[n % FILL_OPACITIES.length],
  };
}

/**
 * SVG hatch/dot patterns, built lazily per (pattern, colour) pair into the
 * overlay's <defs>. Tiles are 12×12 in viewBox (paper-point) units, so the
 * texture scales with the sheet like the fill itself. 'solid' needs no def.
 */
const patternIds = new Set<string>();

function patternUrl(color: string, pattern: FillPattern): string | null {
  if (pattern === 'solid') return null;
  const svgRoot = markupsLayer.ownerSVGElement;
  if (!svgRoot) return null;
  const id = `ft-${pattern}-${color.replace('#', '')}`;
  if (!patternIds.has(id)) {
    let defs = svgRoot.querySelector('defs');
    if (!defs) {
      defs = document.createElementNS(NS, 'defs');
      svgRoot.prepend(defs);
    }
    const p = document.createElementNS(NS, 'pattern');
    p.setAttribute('id', id);
    p.setAttribute('width', '16');
    p.setAttribute('height', '16');
    p.setAttribute('patternUnits', 'userSpaceOnUse');
    const line = (x1: number, y1: number, x2: number, y2: number) => {
      const l = document.createElementNS(NS, 'line');
      l.setAttribute('x1', String(x1));
      l.setAttribute('y1', String(y1));
      l.setAttribute('x2', String(x2));
      l.setAttribute('y2', String(y2));
      l.setAttribute('stroke', color);
      l.setAttribute('stroke-width', '1');
      return l;
    };
    if (pattern === 'diagonal') p.appendChild(line(0, 16, 16, 0));
    else if (pattern === 'crosshatch') {
      p.appendChild(line(0, 16, 16, 0));
      p.appendChild(line(0, 0, 16, 16));
    } else if (pattern === 'horizontal') p.appendChild(line(0, 8, 16, 8));
    else if (pattern === 'vertical') p.appendChild(line(8, 0, 8, 16));
    else if (pattern === 'dots') {
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', '8');
      c.setAttribute('cy', '8');
      c.setAttribute('r', '1.4');
      c.setAttribute('fill', color);
      p.appendChild(c);
    }
    defs.appendChild(p);
    patternIds.add(id);
  }
  return `url(#${id})`;
}

/** A polygon filled with a markup's colour + texture + opacity. */
function fillPolygon(pts: { x: number; y: number }[], color: string, pattern: FillPattern, opacity: number, extra: Record<string, string | number> = {}): SVGGElement {
  const g = el('g', {});
  g.appendChild(
    el('polygon', {
      points: pts.map((p) => `${p.x},${p.y}`).join(' '),
      fill: color,
      'fill-opacity': opacity,
      stroke: color,
      'stroke-width': 1.6,
      'stroke-linejoin': 'round',
      ...extra,
    }),
  );
  const url = patternUrl(color, pattern);
  if (url) {
    g.appendChild(
      el('polygon', {
        points: pts.map((p) => `${p.x},${p.y}`).join(' '),
        fill: url,
        'fill-opacity': 0.45,
        stroke: 'none',
        'pointer-events': 'none',
      }),
    );
  }
  return g;
}

function el<K extends keyof SVGElementTagNameMap>(
  name: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

/** Value only ("57.8 m²") — the plan already names the room, so the "Filled
 *  area:" / "Area:" prefix only covers it up. 'Filled area' (what Magic Fill
 *  stores) counts as a default label, like defaultLabel(). */
function shortLabel(m: Markup): string {
  return formatMarkupValue(m, calibrationForMarkup(m), state.displayUnit) || '-';
}

function labelText(m: Markup, full = false): string {
  const value = shortLabel(m);
  const isDefault = m.label === defaultLabel(m.type) || m.label === 'Filled area';
  // a named area (room name from the plan, e.g. B04 / STORAGE) always shows
  // its name on the plan — that is the room's identity, not a prefix
  const namedArea = (m.type === 'area' || m.type === 'volume') && !isDefault;
  return !full && !namedArea ? value : isDefault ? value : `${m.label}: ${value}`;
}

/**
 * CSS background for a markup's own colour + texture, so the table shows
 * exactly what the plan shows (same colour, same hatch, same opacity).
 * Patterns are approximated with gradients — the plan's SVG hatches are
 * the source of truth, these only echo them in a 14px swatch.
 */
export function fillSwatchStyle(m: Markup): string {
  const color = m.fillColor ?? COLORS[m.type] ?? '#64748b';
  const pat = m.fillPattern ?? 'solid';
  // A legend swatch must read at a glance: FULL-strength colour + hatch.
  // It used to echo the plan fill's translucency (opacity 0.12–0.18), which
  // is a near-invisible pale wash at 14 px next to the bold purple tag —
  // the table looked like it had no colour or texture at all. The plan
  // fill itself stays translucent; only the swatch is opaque. The hatch
  // is white on the colour, so the texture reads instead of vanishing
  // into the same-colour background.
  const hatch = (angle: string, step = 4) => `repeating-linear-gradient(${angle}, rgb(255 255 255 / 0.9) 0 1.5px, transparent 1.5px ${step}px)`;
  const bg =
    pat === 'diagonal' ? hatch('45deg')
    : pat === 'crosshatch' ? `${hatch('45deg')}, ${hatch('-45deg')}`
    : pat === 'horizontal' ? hatch('0deg')
    : pat === 'vertical' ? hatch('90deg')
    : pat === 'dots' ? `radial-gradient(circle at 3px 3px, rgb(255 255 255 / 0.9) 1.6px, transparent 1.7px)`
    : 'none';
  return bg === 'none' ? `background-color: ${color}; background-image: none` : `background-color: ${color}; background-image: ${bg}; background-size: ${pat === 'dots' ? '7px 7px' : 'auto'}`;
}

/**
 * Small pill label: translucent white background, 7px text, never clipped
 * off the sheet edge. `at` is the anchor (centroid); the pill is clamped
 * inside the SVG viewBox, and inside `bounds` (the markup's own bbox) when
 * given, so it never sits on a room name outside its own area.
 */
function addLabel(g: SVGGElement, text: string, at: Pt, bounds?: { minX: number; maxX: number; minY: number; maxY: number }): void {
  const svg = markupsLayer.ownerSVGElement;
  const vb = svg?.viewBox.baseVal;
  const vbW = vb?.width ?? 0;
  const vbH = vb?.height ?? 0;
  const t = el('text', {
    x: at.x,
    y: at.y,
    'text-anchor': 'middle',
    'dominant-baseline': 'central',
    'font-size': 7,
    fill: '#111827',
    'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
    'font-weight': '600',
    'pointer-events': 'none',
  });
  t.textContent = text;
  g.appendChild(t);
  const halfW = t.getComputedTextLength() / 2 + 5;
  const halfH = 8;
  // clamp the pill centre so the whole pill stays on the sheet
  let cx = vbW ? Math.min(Math.max(at.x, halfW + 2), vbW - halfW - 2) : at.x;
  let cy = vbH ? Math.min(Math.max(at.y, halfH + 2), vbH - halfH - 2) : at.y;
  if (bounds) {
    cx = Math.min(Math.max(cx, bounds.minX + halfW), bounds.maxX - halfW);
    cy = Math.min(Math.max(cy, bounds.minY + halfH), bounds.maxY - halfH);
    // bounds narrower than the pill: fall back to the viewport clamp only
    if (bounds.maxX - bounds.minX < halfW * 2) cx = at.x;
    if (vbW) cx = Math.min(Math.max(cx, halfW + 2), vbW - halfW - 2);
    if (vbH) cy = Math.min(Math.max(cy, halfH + 2), vbH - halfH - 2);
  }
  t.setAttribute('x', String(cx));
  t.setAttribute('y', String(cy));
  const rect = el('rect', {
    x: cx - halfW,
    y: cy - halfH,
    width: halfW * 2,
    height: halfH * 2,
    rx: 4,
    fill: '#ffffff',
    'fill-opacity': 0.82,
    stroke: '#9ca3af',
    'stroke-width': 0.5,
    'pointer-events': 'none',
  });
  g.insertBefore(rect, t);
}

function bboxOf(pts: Pt[]): { minX: number; maxX: number; minY: number; maxY: number } {
  return {
    minX: Math.min(...pts.map((p) => p.x)),
    maxX: Math.max(...pts.map((p) => p.x)),
    minY: Math.min(...pts.map((p) => p.y)),
    maxY: Math.max(...pts.map((p) => p.y)),
  };
}

function centroid(pts: Pt[]): Pt {
  let x = 0;
  let y = 0;
  for (const p of pts) {
    x += p.x;
    y += p.y;
  }
  return { x: x / pts.length, y: y / pts.length };
}

/** Count numbers run per label per page in creation order, like Bluebeam. */
/**
 * Scan-review styling, driven by the review card: hits of the open scan that
 * aren't doubtful (drawn plainly although they are still 'check'), the hit
 * that was clicked (a halo) and the hit under review (a ring).
 */
export const scanStyle = { quiet: new Set<string>(), example: null as string | null, reviewing: null as string | null, hidden: new Set<string>() };
const HUMAN = '#9a5218'; // a person decides
const HALO = '#4fd0c6';

export function countNumberFor(m: Markup): number {
  const same = state.markups
    .filter((o) => o.type === 'count' && o.label === m.label && o.page === m.page)
    .sort((a, b) => a.createdAt - b.createdAt);
  return same.findIndex((o) => o.id === m.id) + 1;
}

export function renderMarkups(): void {
  markupsLayer.replaceChildren();
  // a selected quantity row keeps its markups bright and fades the rest
  markupsLayer.classList.toggle('focusing', state.focusLabel !== null);
  const page = state.pageNum;
  for (const v of state.viewports.filter((x) => x.page === page)) {
    markupsLayer.appendChild(renderViewport(v));
  }
  for (const m of state.markups.filter((x) => x.page === page && isVisibleLayer(x))) {
    markupsLayer.appendChild(renderMarkup(m));
  }
}

function renderViewport(v: { points: Pt[]; metersPerPt: number; source: string }): SVGGElement {
  const pts = v.points.map(pdfToView);
  const g = el('g', { class: 'viewport' });
  g.appendChild(
    el('polygon', {
      points: pts.map((p) => `${p.x},${p.y}`).join(' '),
      fill: '#d97706',
      'fill-opacity': 0.04,
      stroke: '#d97706',
      'stroke-width': 1,
      'stroke-dasharray': '5 3',
    }),
  );
  const c = centroid(pts);
  const label = el('text', {
    x: c.x, y: c.y - 6, 'text-anchor': 'middle', 'font-size': 8, fill: '#b45309',
    'paint-order': 'stroke', stroke: '#ffffff', 'stroke-width': 2.4, 'stroke-linejoin': 'round',
    'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
  });
  const ratio = ratioOn(state.pageNum, v.metersPerPt) ?? ratioForMetersPerPt(v.metersPerPt);
  label.textContent = ` viewport 1:${Math.abs(ratio - Math.round(ratio)) < 0.5 ? Math.round(ratio) : ratio.toFixed(1)} `;
  g.appendChild(label);
  return g;
}

/** Vertex dots; selected markups get a fat invisible hit-target per vertex for dragging. */
function addVertices(g: SVGGElement, pts: { x: number; y: number }[], color: string, selected: boolean): void {
  pts.forEach((p, i) => {
    if (selected) {
      const h = el('g', { class: 'vtx', 'data-idx': i });
      h.appendChild(el('circle', { cx: p.x, cy: p.y, r: 6.5, fill: 'transparent', 'pointer-events': 'all' }));
      h.appendChild(
        el('circle', { cx: p.x, cy: p.y, r: 2.6, fill: color, stroke: '#ffffff', 'stroke-width': 0.9 }),
      );
      g.appendChild(h);
    } else {
      g.appendChild(el('circle', { cx: p.x, cy: p.y, r: 1.8, fill: color }));
    }
  });
}

function renderMarkup(m: Markup): SVGGElement {
  const color = COLORS[m.type] ?? '#333';
  const selected = m.id === state.selectedId;
  const focus = state.focusLabel === `${m.type}|${m.label}`;
  const g = el('g', {
    class: `markup m-${m.type}${selected ? ' selected' : ''}${focus ? ' focus' : ''}${scanStyle.hidden.has(m.id) ? ' fx-pending' : ''}`,
    'data-id': m.id,
  });
  const title = el('title');
  title.textContent = labelText(m, true);
  g.appendChild(title);
  const pts = m.points.map(pdfToView);

  if (m.type === 'length') {
    g.appendChild(
      el('polyline', {
        points: pts.map((p) => `${p.x},${p.y}`).join(' '),
        fill: 'none',
        stroke: color,
        'stroke-width': selected ? 2.4 : 1.6,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
    );
    addVertices(g, pts, color, selected);
    const mid = pts[Math.max(0, pts.length - 2)] ?? pts[0];
    const end = pts[pts.length - 1] ?? mid;
    // a line too short on screen to carry its label (dozens of proposed wall
    // runs) shows it only when selected; the hover tooltip always has it
    const text = labelText(m, selected);
    const onScreen = pts.reduce((s, p, i) => (i ? s + Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) : 0), 0);
    if (state.labelsVisible && (selected || onScreen >= text.length * 3.5)) addLabel(g, text, { x: (mid.x + end.x) / 2, y: (mid.y + end.y) / 2 });
  } else if (m.type === 'area' || m.type === 'volume') {
    // colour + texture + opacity per area (nextAreaFill): old markups
    // without those fields fall back to the type colour, solid.
    const fillColor = m.fillColor ?? color;
    const fillPattern = m.fillPattern ?? 'solid';
    const baseOpacity = m.fillOpacity ?? 0.13;
    g.appendChild(
      fillPolygon(pts, fillColor, fillPattern, selected ? Math.min(0.32, baseOpacity + 0.08) : baseOpacity, {
        'stroke-width': selected ? 2.4 : 1.6,
        ...(m.type === 'volume' ? { 'stroke-dasharray': '6 2' } : {}),
      }),
    );
    addVertices(g, pts, fillColor, selected);
    // value only ("57.8 m²") in a small pill at the centroid, clamped inside
    // the area's own bbox — never clipped at the sheet edge, never covering
    // a room name outside the area; full "Label: value" only when selected
    if (state.labelsVisible) {
      const bb = bboxOf(pts);
      const tooSmall = bb.maxX - bb.minX < 46 || bb.maxY - bb.minY < 18;
      if (selected || !tooSmall) addLabel(g, labelText(m, selected), centroid(pts), bb);
    }
  } else if (m.type === 'perimeter') {
    g.appendChild(
      el('polygon', {
        points: pts.map((p) => `${p.x},${p.y}`).join(' '),
        fill: 'none',
        stroke: color,
        'stroke-width': selected ? 2.4 : 1.6,
        'stroke-linejoin': 'round',
      }),
    );
    addVertices(g, pts, color, selected);
    if (state.labelsVisible) addLabel(g, labelText(m, selected), centroid(pts), bboxOf(pts));
  } else if (m.type === 'angle') {
    const [v, a, b] = pts;
    for (const ray of [a, b]) {
      if (!ray) continue;
      g.appendChild(
        el('line', { x1: v.x, y1: v.y, x2: ray.x, y2: ray.y, stroke: color, 'stroke-width': selected ? 2.4 : 1.6 }),
      );
    }
    addVertices(g, pts, color, selected);
    if (state.labelsVisible) addLabel(g, labelText(m, selected), { x: v.x, y: v.y - 8 });
  } else if (m.type === 'note') {
    const p = pts[0];
    const g2 = el('g', {});
    const text = m.label.length > 60 ? m.label.slice(0, 57) + '…' : m.label;
    g2.appendChild(el('circle', { cx: p.x, cy: p.y, r: selected ? 8 : 7, fill: color, 'fill-opacity': 0.92 }));
    const num = el('text', { x: p.x, y: p.y + 0.5, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': 8, 'font-weight': '700', fill: '#ffffff' });
    num.textContent = '✎';
    g2.appendChild(num);
    const label = el('text', {
      x: p.x + 11, y: p.y + 3, 'font-size': 8, fill: '#111827',
      'paint-order': 'stroke', stroke: '#ffffff', 'stroke-width': 2.4, 'stroke-linejoin': 'round',
      'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
    });
    label.textContent = text;
    g2.appendChild(label);
    g.appendChild(g2);
  } else {
    // count marker
    const p = pts[0];
    const num = countNumberFor(m);
    // needs checking: white with the human-signal ring, until a person decides
    const flagged = m.status === 'check' && !scanStyle.quiet.has(m.id);
    if (scanStyle.reviewing === m.id) g.appendChild(el('circle', { cx: p.x, cy: p.y, r: 14, fill: 'none', stroke: HUMAN, 'stroke-width': 2.5 }));
    if (scanStyle.example === m.id) g.appendChild(el('circle', { cx: p.x, cy: p.y, r: 11.5, fill: 'none', stroke: HALO, 'stroke-width': 2, opacity: 0.8 }));
    g.appendChild(
      el(
        'circle',
        flagged
          ? { cx: p.x, cy: p.y, r: selected ? 8.5 : 7, fill: '#ffffff', stroke: HUMAN, 'stroke-width': 1.8 }
          : { cx: p.x, cy: p.y, r: selected ? 8.5 : 7, fill: color, 'fill-opacity': 0.92 },
      ),
    );
    const t = el('text', {
      x: p.x,
      y: p.y + 0.5,
      'text-anchor': 'middle',
      'dominant-baseline': 'central',
      'font-size': 8,
      'font-weight': '700',
      fill: flagged ? HUMAN : '#ffffff',
      'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
    });
    t.textContent = String(num);
    g.appendChild(t);
  }
  return g;
}

// --- in-progress preview ---

export interface PreviewSpec {
  kind: 'length' | 'area' | 'perimeter' | 'volume' | 'angle' | 'calibrate';
  points: Pt[]; // PDF space
  cursor: Pt | null;
}

export function renderPreview(spec: PreviewSpec | null): void {
  previewLayer.replaceChildren();
  if (!spec || spec.points.length === 0) return;
  const color = spec.kind === 'calibrate' ? COLORS.calibrate : COLORS[spec.kind];
  const g = el('g', { class: 'preview' });
  const pts = spec.points.map(pdfToView);
  const cur = spec.cursor ? pdfToView(spec.cursor) : null;
  const chain = cur ? [...pts, cur] : pts;

  if (spec.kind === 'area' || spec.kind === 'volume' || spec.kind === 'perimeter') {
    if (spec.kind === 'perimeter') {
      g.appendChild(
        el('polygon', {
          points: chain.map((p) => `${p.x},${p.y}`).join(' '),
          fill: 'none',
          stroke: color,
          'stroke-width': 1.4,
          'stroke-dasharray': '4 2',
        }),
      );
    } else {
      // preview shows the colour + texture this area will be created with
      const next = nextAreaFill();
      const pg = fillPolygon(chain, next.fillColor, next.fillPattern, 0.1, { 'stroke-width': 1.4, 'stroke-dasharray': '4 2' });
      g.appendChild(pg);
    }
  } else {
    g.appendChild(
      el('polyline', {
        points: chain.map((p) => `${p.x},${p.y}`).join(' '),
        fill: 'none',
        stroke: color,
        'stroke-width': 1.4,
        'stroke-dasharray': '4 2',
      }),
    );
  }
  for (const p of pts) {
    g.appendChild(el('circle', { cx: p.x, cy: p.y, r: 2.2, fill: color }));
  }

  // live measurement readout follows the cursor
  if (cur) {
    const cal = calibrationFor(state.pageNum);
    let text = '';
    if (spec.kind === 'calibrate') {
      // no factor yet — show raw paper distance so the user can sanity-check
      let totalPt = 0;
      for (let i = 1; i < chain.length; i++) totalPt += Math.hypot(chain[i].x - chain[i - 1].x, chain[i].y - chain[i - 1].y);
      text = `${(totalPt * (25.4 / 72)).toFixed(1)} mm on paper`;
    } else if (spec.kind === 'angle') {
      // scale-free: live degrees as soon as vertex + one ray exist
      if (spec.points.length >= 2) {
        const poly = spec.points.length >= 3 ? spec.points : [spec.points[0], spec.points[1], spec.cursor!];
        text = `${markupAngle({ points: poly } as Markup).toFixed(1)}°`;
      }
    } else if (cal) {
      const toM = (a: Pt, b: Pt) => Math.hypot(b.x - a.x, b.y - a.y) * cal.metersPerPt;
      if (spec.kind === 'area' || spec.kind === 'volume') {
        const poly = [...spec.points, spec.cursor!];
        let sum = 0;
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i];
          const b = poly[(i + 1) % poly.length];
          sum += a.x * b.y - b.x * a.y;
        }
        text = `${formatArea(Math.abs(sum / 2) * cal.metersPerPt ** 2, state.displayUnit)}${spec.kind === 'volume' ? ' × d' : ''}`;
      } else if (spec.kind === 'perimeter') {
        const poly = [...spec.points, spec.cursor!];
        let total = 0;
        for (let i = 0; i < poly.length; i++) total += toM(poly[i], poly[(i + 1) % poly.length]);
        text = formatLength(total, state.displayUnit);
      } else {
        let total = 0;
        for (let i = 1; i < chain.length; i++) total += toM(chain[i - 1], chain[i]);
        text = formatLength(total, state.displayUnit);
      }
    }
    addLabel(g, text, cur);
  }
  previewLayer.appendChild(g);
}
