// Markups list (right sidebar): rows per measurement, group totals, and
// CSV / clipboard / Excel export. Serialization math lives in the engine.

import { state, emit, calibrationForMarkup, takeoffData } from './state';
import {
  groupsOf,
  groupTotal,
  valueParts,
  formatMarkupValue,
  buildMatrix,
  toDelimited,
  xlsxBytes,
} from '../engine/export';
import { defaultLabel, pointInPolygon, polygonAreaPt2 } from '../engine/geometry';
import { formatLength, formatArea, formatVolume } from '../engine/units';
import { exportReport } from './report';
import { syncUpsertMarkup, syncDeleteMarkup, syncClearMarkups } from './session';
import { columnValuesFor } from './columns';
import { isVisibleLayer } from './layers';
import { fileStem } from './inputs';
import { COLORS, scanStyle, fillSwatchStyle } from './render';
import { pushHistory } from './history';
import { templateById, templateSummary, templateMatrix } from '../engine/templates';

let tbody: HTMLElement;
let totalsEl: HTMLElement;

export function initTable(): void {
  tbody = document.getElementById('markupRows')!;
  totalsEl = document.getElementById('markupTotals')!;
  tbody.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const st = target.closest('[data-status-for]');
    if (st) {
      const m = state.markups.find((x) => x.id === st.getAttribute('data-status-for'));
      if (m) {
        // cycle none -> check -> confirmed -> none
        pushHistory('Change status');
        m.status = m.status === 'check' ? 'confirmed' : m.status === 'confirmed' ? undefined : 'check';
        syncUpsertMarkup(m);
        emit();
      }
      return;
    }
    const del = target.closest('[data-del]');
    if (del) {
      const id = del.getAttribute('data-del')!;
      pushHistory('Delete markup');
      state.markups = state.markups.filter((m) => m.id !== id);
      if (state.selectedId === id) state.selectedId = null;
      syncDeleteMarkup(id);
      emit();
      return;
    }
    const row = target.closest('[data-id]') as HTMLElement | null;
    if (row) {
      const id = row.getAttribute('data-id')!;
      const m = state.markups.find((x) => x.id === id);
      if (m) {
        state.selectedId = id;
        if (m.page !== state.pageNum) state.pageNum = m.page;
        emit();
      }
    }
  });
  totalsEl.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.qrow');
    if (!row) return;
    const key = row.dataset.key!;
    state.focusLabel = state.focusLabel === key ? null : key;
    state.selectedId = null;
    // nothing of it on this page: go to the first page that has it
    if (state.focusLabel && !state.markups.some((m) => m.page === state.pageNum && groupKey(m) === key)) {
      const first = state.markups.find((m) => groupKey(m) === key);
      if (first) state.pageNum = first.page;
    }
    emit();
  });
  tbody.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.labelFor) {
      const m = state.markups.find((x) => x.id === input.dataset.labelFor);
      if (m) {
        pushHistory('Rename label');
        m.label = input.value.trim() || defaultLabel(m.type);
        syncUpsertMarkup(m);
        emit();
      }
      return;
    }
    // moving an item to another room: both rooms' counts update at once,
    // because the groups below are derived from where items sit
    const sel = e.target as HTMLSelectElement;
    if (sel.dataset.roomFor) {
      const m = state.markups.find((x) => x.id === sel.dataset.roomFor);
      if (m) {
        pushHistory('Move to room');
        m.roomId = sel.value || undefined;
        m.roomUncertain = false;
        syncUpsertMarkup(m);
        emit();
      }
    }
  });

  document.getElementById('exportCsvBtn')?.addEventListener('click', exportCsv);
  document.getElementById('copyTsvBtn')?.addEventListener('click', copyTsv);
  document.getElementById('templateExportBtn')?.addEventListener('click', () => void exportTemplate());
  document.getElementById('templateCopyBtn')?.addEventListener('click', () => void copyTemplate());
  document.getElementById('exportXlsxBtn')?.addEventListener('click', exportXlsx);
  document.getElementById('reportBtn')?.addEventListener('click', () => void exportReport());
  document.getElementById('clearMarkups')?.addEventListener('click', () => {
    if (state.markups.length === 0) return;
    if (!window.confirm(`Remove all ${state.markups.length} measurements in this takeoff?`)) return;
    pushHistory('Clear all markups');
    state.markups = [];
    state.selectedId = null;
    syncClearMarkups();
    emit();
  });

  const search = document.getElementById('listSearch') as HTMLInputElement | null;
  search?.addEventListener('input', () => {
    state.listFilter.text = search.value;
    renderTable();
  });
  document.querySelectorAll<HTMLElement>('[data-status-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.listFilter.status = btn.getAttribute('data-status-filter') as typeof state.listFilter.status;
      syncFilterUi();
      renderTable();
    });
  });
  document.getElementById('listSort')?.addEventListener('change', (e) => {
    state.listFilter.sort = (e.target as HTMLSelectElement).value as typeof state.listFilter.sort;
    renderTable();
  });
  syncFilterUi();
}

function syncFilterUi(): void {
  document.querySelectorAll<HTMLElement>('[data-status-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-status-filter') === state.listFilter.status);
  });
}

function filteredMarkups() {
  const f = state.listFilter;
  const text = f.text.trim().toLowerCase();
  let rows = state.markups.filter(
    (m) =>
      isVisibleLayer(m) &&
      (f.status === 'all' || (f.status === 'none' ? !m.status : m.status === f.status)) &&
      (!text || m.label.toLowerCase().includes(text)),
  );
  if (f.sort === 'label') rows = [...rows].sort((a, b) => a.label.localeCompare(b.label));
  else if (f.sort === 'page') rows = [...rows].sort((a, b) => a.page - b.page || a.createdAt - b.createdAt);
  return rows;
}

/**
 * Hierarchy: Sheet (page) → Area (room) → items inside it.
 *
 * Assignment rule (also shown under the table): an item belongs to the
 * room whose WALL it sits in — a door to the room it opens INTO (the
 * swing side), a window to the room inside its exterior wall. The app
 * reads that off where the item sits: inside a room polygon it is that
 * room's; in a doorway gap (inside none) it goes to the nearest room and
 * is flagged "confirm room", because the swing side could not be read
 * from the point alone. The room select on a row moves the item to
 * another room; both rooms' counts update, since groups are derived.
 */
export function assignRoom(
  m: import('./state').Markup,
  areas: import('./state').Markup[],
): { room: import('./state').Markup | null; uncertain: boolean } {
  if (m.roomId) {
    const manual = areas.find((a) => a.id === m.roomId);
    if (manual) return { room: manual, uncertain: false };
  }
  const p = m.points[0];
  if (!p) return { room: null, uncertain: false };
  const containing = areas
    .filter((a) => pointInPolygon(p, a.points))
    .sort((a, b) => polygonAreaPt2(a.points) - polygonAreaPt2(b.points)); // smallest room wins (nested rooms)
  if (containing.length) return { room: containing[0], uncertain: false };
  // in a doorway gap or outside every room: nearest room, flagged to confirm
  let best: import('./state').Markup | null = null;
  let bestD = Infinity;
  for (const a of areas) {
    const cx = a.points.reduce((s, q) => s + q.x, 0) / a.points.length;
    const cy = a.points.reduce((s, q) => s + q.y, 0) / a.points.length;
    const d = Math.hypot(p.x - cx, p.y - cy);
    if (d < bestD) {
      bestD = d;
      best = a;
    }
  }
  return { room: best, uncertain: best !== null };
}

export function renderTable(): void {
  tbody.replaceChildren();
  const rows = filteredMarkups();
  if (state.markups.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td colspan="6" class="empty">No measurements yet; calibrate the scale, then use the Length, Area and Count tools.</td>`;
    tbody.appendChild(tr);
  } else if (rows.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td colspan="6" class="empty">No measurements match the filter.</td>`;
    tbody.appendChild(tr);
  }
  // hierarchy, per sheet: areas first as group heads, their items nested
  const pages = [...new Set(rows.map((m) => m.page))].sort((a, b) => a - b);
  for (const page of pages) {
    const sheet = document.createElement('tr');
    sheet.innerHTML = `<td colspan="6" class="sheet-row">Folha · p${page}</td>`;
    tbody.appendChild(sheet);
    const onPage = rows.filter((m) => m.page === page);
    const areas = onPage.filter((m) => m.type === 'area' || m.type === 'volume');
    const others = onPage.filter((m) => m.type !== 'area' && m.type !== 'volume');
    const grouped = new Map<string, { room: import('./state').Markup; items: typeof others; uncertain: Set<string> }>();
    const unassigned: typeof others = [];
    for (const m of others) {
      const { room, uncertain } = assignRoom(m, areas);
      if (!room) {
        unassigned.push(m);
        continue;
      }
      let g = grouped.get(room.id);
      if (!g) grouped.set(room.id, (g = { room, items: [], uncertain: new Set() }));
      g.items.push(m);
      if (uncertain) g.uncertain.add(m.id);
    }
    for (const area of areas) {
      appendMarkupRow(area, { isRoomHead: true, roomAreas: areas });
      const g = grouped.get(area.id);
      for (const m of g?.items ?? []) appendMarkupRow(m, { isChild: true, roomAreas: areas, uncertain: g!.uncertain.has(m.id) });
    }
    if (unassigned.length) {
      const head = document.createElement('tr');
      head.innerHTML = `<td colspan="6" class="room-row">Sem ambiente</td>`;
      tbody.appendChild(head);
      for (const m of unassigned) appendMarkupRow(m, { isChild: true, roomAreas: areas });
    }
  }
  renderTotals();
}

/** One table row; a room head carries the area's own colour + texture swatch, a child row is indented and carries a room-move select. */
function appendMarkupRow(
  m: import('./state').Markup,
  opts: { isRoomHead?: boolean; isChild?: boolean; roomAreas: import('./state').Markup[]; uncertain?: boolean },
): void {
  const tr = document.createElement('tr');
  tr.dataset.id = m.id;
  if (m.id === state.selectedId) tr.classList.add('selected');
  if (opts.isChild) tr.classList.add('child-row');
  if (opts.isRoomHead) tr.classList.add('room-row');
  const { value } = valueParts(m, calibrationForMarkup(m), state.displayUnit);
  const typeIcon =
    m.type === 'length' ? '📏' : m.type === 'area' ? '⬡' : m.type === 'count' ? '🔢'
    : m.type === 'perimeter' ? '↻' : m.type === 'volume' ? '◨' : m.type === 'note' ? '💬' : '∠';
  const swatch =
    m.type === 'area' || m.type === 'volume'
      ? `<span class="fill-swatch" style="${fillSwatchStyle(m)}" title="Colour + texture as on the plan"></span>`
      : '';
  const roomSelect =
    opts.isChild && opts.roomAreas.length > 1
      ? `<select data-room-for="${m.id}" title="Move to another room" aria-label="Move to another room">${opts.roomAreas
          .map((a) => `<option value="${a.id}" ${assignRoom(m, opts.roomAreas).room?.id === a.id ? 'selected' : ''}>${escapeHtml(a.label)}</option>`)
          .join('')}</select>`
      : '';
  const confirmBadge = opts.uncertain ? `<span class="room-flag" title="Swing side unclear — confirm which room this belongs to">confirm room</span>` : '';
  tr.innerHTML = `
    <td class="cell-label"><input data-label-for="${m.id}" value="${escapeAttr(m.label)}" title="Rename" />${confirmBadge}</td>
    <td class="cell-type">${swatch}<span class="tag tag-${m.type}" title="${m.type}">${typeIcon} <span class="tag-word">${m.type}</span></span></td>
    <td class="cell-num">${opts.isChild ? roomSelect || `p${m.page}` : `p${m.page}`}</td>
    <td class="cell-measure">${value ? `${escapeHtml(formatMarkupValue(m, calibrationForMarkup(m), state.displayUnit))}` : '<span class="warn">not calibrated</span>'}</td>
    <td class="cell-status"><button data-status-for="${m.id}" class="status-btn st-${m.status ?? 'none'}" title="${m.status === 'check' ? 'Needs checking — click to confirm' : m.status === 'confirmed' ? 'Confirmed — click to clear' : 'Click to mark for checking'}">${m.status === 'check' ? '⚑' : m.status === 'confirmed' ? '✓' : '○'}</button></td>
    <td class="cell-del"><button data-del="${m.id}" title="Delete">✕</button></td>`;
  tbody.appendChild(tr);
}

/** A quantity row's key: one row per label and type, like the exports' groups. */
export const groupKey = (m: { type: string; label: string }): string => `${m.type}|${m.label}`;

/** "12.00 m" -> ["12.00", "m"]; anything else stays whole. */
function splitUnit(text: string): [string, string] {
  const m = /^([-−]?[\d.,]+)\s+(.+)$/.exec(text);
  return m ? [m[1], m[2]] : [text, ''];
}

function renderTotals(): void {
  totalsEl.replaceChildren();
  // notes carry no quantity; they stay in the Markups view
  const gs = groupsOf(state.markups.filter(isVisibleLayer)).filter((g) => g.type !== 'note');
  if (gs.length === 0) {
    totalsEl.innerHTML = `<div class="totals-empty">Quantities appear here as you measure. Set the scale (C), then use Length, Area, Fill or Scan.</div>`;
    return;
  }
  const selected = state.markups.find((m) => m.id === state.selectedId);
  const focus = state.focusLabel ?? (selected ? groupKey(selected) : null);
  for (const g of gs) {
    const { total, uncalibrated } = groupTotal(g, calibrationForMarkup);
    let value = '';
    let unit = '';
    if (g.type === 'count') [value, unit] = [String(g.items.length), 'ea'];
    else if (g.type === 'angle') value = '—'; // angles don't sum
    else if (total === null) unit = 'not calibrated';
    else if (g.type === 'length' || g.type === 'perimeter') [value, unit] = splitUnit(formatLength(total, state.displayUnit));
    else if (g.type === 'volume') [value, unit] = splitUnit(formatVolume(total, state.displayUnit));
    else [value, unit] = splitUnit(formatArea(total, state.displayUnit));

    // under the label: what needs a person first, then anything else worth knowing
    // flagged for a person: what wears the ring on the drawing (an open scan's plain hits don't)
    const toCheck = g.items.filter((m) => m.status === 'check' && !scanStyle.quiet.has(m.id)).length;
    const pages = new Set(g.items.map((m) => m.page)).size;
    const notes: string[] = [];
    if (uncalibrated && total !== null) notes.push(`${uncalibrated} not calibrated`);
    if (pages > 1) notes.push(`${pages} pages`);
    const sub = toCheck
      ? `<small class="chk">${toCheck} to check${notes.length ? ' · ' + notes.join(' · ') : ''}</small>`
      : notes.length
        ? `<small>${notes.join(' · ')}</small>`
        : '';
    const extras = columnValuesFor(g.type === 'count' ? g.items.length : total, g.items.length);

    const key = groupKey(g);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `qrow${focus === key ? ' sel' : ''}`;
    row.dataset.key = key;
    row.setAttribute('aria-pressed', String(state.focusLabel === key));
    row.title = `Show only ${g.label} on the drawing`;
    // the dot follows each area's own colour + texture, so the list
    // matches the plan: one swatch per distinct fill in the group
    const swatchItems = g.items.filter((m) => m.fillColor);
    const seenColors = new Set<string>();
    const dots = (swatchItems.length ? swatchItems : []).filter((m) => {
      if (seenColors.has(m.fillColor!)) return false;
      seenColors.add(m.fillColor!);
      return true;
    }).slice(0, 3).map((m) => `<span class="qrow-dot" style="${fillSwatchStyle(m)}"></span>`).join('');
    const dotHtml = dots || `<span class="qrow-dot" style="background:${COLORS[g.type] ?? '#64748b'}"></span>`;
    row.innerHTML =
      dotHtml +
      `<span class="qrow-name"><b>${escapeHtml(g.label)}</b>${sub}</span>` +
      `<span class="qrow-val">${escapeHtml(value)}${unit ? `<em>${escapeHtml(unit)}</em>` : ''}</span>` +
      (extras.length ? `<span class="qrow-extra">${extras.map((x) => `${escapeHtml(x.name)}: ${escapeHtml(x.text)}`).join(' · ')}</span>` : '');
    totalsEl.appendChild(row);
  }
}

// --- export ---

function download(name: string, mime: string, data: string | Uint8Array): void {
  const blob = new Blob([data as BlobPart], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function baseName(): string {
  return fileStem(state.fileName) || 'takeoff';
}

function exportCsv(): void {
  if (!state.markups.length) return;
  // UTF-8 BOM so Excel opens the units correctly
  download(`${baseName()}-takeoff.csv`, 'text/csv;charset=utf-8', '\ufeff' + toDelimited(buildMatrix(takeoffData()), ','));
}

/** Export the takeoff as an Excel workbook. Also used by demo mode. */
export async function exportXlsx(): Promise<void> {
  if (!state.markups.length) return;
  download(
    `${baseName()}-takeoff.xlsx`,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    await xlsxBytes(buildMatrix(takeoffData())),
  );
}

/** The loaded trade template's lines in order, with this takeoff's quantities. */
function templateRows() {
  const t = templateById(state.template);
  if (!t) return null;
  return { t, lines: templateSummary(t, state.markups, calibrationForMarkup) };
}

async function exportTemplate(): Promise<void> {
  const rows = templateRows();
  if (!rows) return;
  const title = state.fileName.replace(/\.[a-z0-9]+$/i, '') || 'takeoff';
  download(`${baseName()}-${rows.t.id}-summary.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', await xlsxBytes(templateMatrix(rows.t, rows.lines, title)));
}

async function copyTemplate(): Promise<void> {
  const rows = templateRows();
  if (!rows) return;
  try {
    await navigator.clipboard.writeText(rows.lines.map((l) => `${l.label}\t${l.quantity}\t${l.unit}`).join('\n'));
    const btn = document.getElementById('templateCopyBtn')!;
    const old = btn.textContent;
    btn.textContent = 'Copied ✓';
    setTimeout(() => (btn.textContent = old), 1200);
  } catch {
    /* clipboard unavailable */
  }
}

async function copyTsv(): Promise<void> {
  if (!state.markups.length) return;
  try {
    await navigator.clipboard.writeText(toDelimited(buildMatrix(takeoffData()), '\t'));
    const btn = document.getElementById('copyTsvBtn')!;
    const old = btn.textContent;
    btn.textContent = 'Copied ✓';
    setTimeout(() => (btn.textContent = old), 1200);
  } catch {
    /* clipboard unavailable */
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}
