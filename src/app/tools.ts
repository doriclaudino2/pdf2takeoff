// Tool state machine: calibrate, length, area, count, and selection.
// Click geometry comes in as SVG overlay events, converted to PDF space.

import { state, emit, nextId, type Pt, type Markup, type ScaleCheck, defaultLabel, distPt, calibrationForMarkup, metersPerPtForRatioOn, ratioOn } from './state';
import { openScanReview, isDoubtful } from './scanreview';
import { eventToView, viewToPdf, pdfToView, isTypingTarget, getPageTextItems, getPageVector, getPageAnnotations, getPdfDoc, getFillLayers } from './viewer';
import { fillMergesRooms, NOT_A_ROOM_NAME } from '../engine/cad-layers';
import { dimensionScale, shxWords, checkAgainstDimensions, type DimensionScale } from '../engine/dimensions';
import { doorBridgesFor } from '../engine/fill-vector';
import { renderMarkups, renderPreview, nextAreaFill, type PreviewSpec } from './render';
import { pushHistory, undoHistory, redoHistory, setDraftUndoState } from './history';
import { compareState } from './compare';
import { scanForSimilar } from '../engine/scan';
import { syncUpsertMarkup, syncDeleteMarkup, syncCalibration } from './session';
import { getActiveLayer, DEFAULT_LAYER } from './layers';
import { PRESET_SCALES as SCALES } from '../engine/units';
import { ocrPage, ocrCorridor } from './ocr';
import { findScaleRatio, nearestDimensionValue, roomLabelPoints, wordsFromTextItem } from '../engine/ocr';
import { scaleVotesFromWords, checkAgainstSheet, doorWidthCheck } from '../engine/scale';
import { dynamicFill, sheetDoorWidthPx, DOOR_CHECK_MAX_PX } from '../engine/dynamicfill';
import { renderRaster } from './raster';
import type { RasterPage } from '../engine/ports';
import { scanDeps } from './adapters';
import { parseLength, toMeters, formatLength, PRESET_SCALES, METERS_PER_PT, type Unit } from '../engine/units';
import { pointInPolygon } from '../engine/geometry';

export let onStatusHint: ((text: string) => void) | null = null;
export function setStatusHint(fn: (text: string) => void): void {
  onStatusHint = fn;
}

function hint(text: string): void {
  onStatusHint?.(text);
}

/** One-off hint from other modules (library, etc.). */
export function showHint(text: string): void {
  hint(text);
}

const HINTS: Record<string, string> = {
  pan: 'Drag to pan · Ctrl+wheel to zoom · click a markup to select it',
  calibrate: 'Click two ends of a known dimension to calibrate the scale',
  length: 'Click each vertex of the run · double-click or Enter to finish · Esc cancels',
  area: 'Click each corner of the area · double-click or Enter to finish · Esc cancels',
  count: 'Click to place a count mark · each click counts one item',
  perimeter: 'Click each corner of the boundary · double-click or Enter to close · Esc cancels',
  volume: 'Click each corner of the area · double-click or Enter to finish, then enter the depth',
  angle: 'Click the corner vertex, then one point on each ray',
  note: 'Click where the note belongs, then type the text in the list (rename)',
  fill: 'Click inside a room or slab — the fill reads its area off the walls',
  erase: 'Tap a dot on a shape to erase it — the shape closes around the gap',
  viewport: 'Outline a region drawn at a different scale (e.g. a 1:20 detail), then pick its scale',
  scan: 'Click one instance of a repeated symbol; the scan finds and counts every match on the page',
};

let svg: SVGSVGElement;
let draft: Pt[] = [];
/** Points removed from the draft by per-point Undo, restorable by Redo. */
let draftRedo: Pt[] = [];
let cursor: Pt | null = null;
let calibFirst: Pt | null = null;
let pendingCalib: { a: Pt; b: Pt } | null = null;

/**
 * Pan is a detour, not a destination: switching to the Pan tool (V, or the
 * toolbar button) stashes the tool that was active — plus any shape in
 * progress — and switching back (V again, or tapping that tool) restores
 * both. Before this, Pan silently discarded the active tool and wiped the
 * draft, so panning mid-shape lost the work. Pan mode (H, the hand button)
 * never changes state.tool, so it needs no stash of its own.
 */
let panReturn: { tool: typeof state.tool; draft: Pt[]; draftRedo: Pt[] } | null = null;

/** Leave Pan and go back to the stashed tool + in-progress shape. */
function restorePanReturn(): boolean {
  if (!panReturn) return false;
  const ret = panReturn;
  panReturn = null;
  setTool(ret.tool);
  draft = ret.draft;
  draftRedo = ret.draftRedo;
  syncDraftButtons();
  refreshPreview();
  hint(`Back to ${ret.tool} · ${draft.length} point${draft.length === 1 ? '' : 's'} kept`);
  return true;
}

// Modal elements live in index.html
let calibModal: HTMLElement;
let calibDrawnText: HTMLElement;
let calibInput: HTMLInputElement;
let calibUnitSel: HTMLSelectElement;
let calibPresetSel: HTMLSelectElement;
let calibParsed: HTMLElement | null = null;

/**
 * Feet-and-inches needs ' and " keys, which the iOS decimal keypad does not
 * have — so with ft the field gets the full keyboard and a ft-in placeholder.
 * Other units keep the decimal keypad.
 */
function syncCalibInputMode(): void {
  const isFt = calibUnitSel.value === 'ft';
  calibInput.inputMode = isFt ? 'text' : 'decimal';
  calibInput.placeholder = isFt ? `e.g. 12' 3"` : 'e.g. 6000 or 6.5';
}

/** Live feedback under the field: what "12' 3"" was understood as, or why it failed. */
function syncCalibParsed(): void {
  if (!calibParsed) return;
  const raw = calibInput.value.trim();
  if (!raw) {
    calibParsed.hidden = true;
    calibParsed.textContent = '';
    return;
  }
  const unit = calibUnitSel.value as Unit;
  const value = parseLength(raw, unit);
  calibParsed.hidden = false;
  if (value == null) {
    calibParsed.textContent = unit === 'ft' ? `Couldn't read that — try 12' 3"` : `Couldn't read that number`;
    calibParsed.classList.add('error');
    return;
  }
  calibParsed.classList.remove('error');
  calibParsed.textContent =
    unit === 'ft'
      ? `${formatLength(toMeters(value, 'ft'), 'ft-in')} = ${value.toFixed(2)} ft`
      : `${value} ${unit}`;
}

export function initTools(overlay: SVGSVGElement): void {
  svg = overlay;
  calibModal = document.getElementById('calibModal')!;
  calibDrawnText = document.getElementById('calibDrawn')!;
  calibInput = document.getElementById('calibLength') as HTMLInputElement;
  calibUnitSel = document.getElementById('calibUnit') as HTMLSelectElement;
  calibPresetSel = document.getElementById('calibPreset') as HTMLSelectElement;
  calibParsed = document.getElementById('calibParsed');
  calibInput.addEventListener('input', syncCalibParsed);
  calibUnitSel.addEventListener('change', () => {
    syncCalibInputMode();
    syncCalibParsed();
  });
  // Depth uses the same ft-in parser, so it needs the full keyboard too.
  const depthInputEl = document.getElementById('depthInput') as HTMLInputElement | null;
  const depthUnitEl = document.getElementById('depthUnit') as HTMLSelectElement | null;
  depthUnitEl?.addEventListener('change', () => {
    if (!depthInputEl || !depthUnitEl) return;
    const isFt = depthUnitEl.value === 'ft';
    depthInputEl.inputMode = isFt ? 'text' : 'decimal';
    depthInputEl.placeholder = isFt ? `e.g. 1' 6"` : 'e.g. 0.2 or 200';
  });

  calibPresetSel.replaceChildren(new Option('Or pick a standard scale…', ''));
  for (const p of PRESET_SCALES) calibPresetSel.add(new Option(p.label, String(p.ratio)));

  svg.addEventListener('pointerdown', onPointerDown);
  svg.addEventListener('pointermove', onPointerMove);
  svg.addEventListener('pointerleave', () => {
    cursor = null;
    refreshPreview();
  });
  svg.addEventListener('dblclick', onDoubleClick);
  window.addEventListener('keydown', onKeyDown);

  document.getElementById('calibCancel')?.addEventListener('click', closeCalibModal);
  document.getElementById('calibApply')?.addEventListener('click', applyCalibration);
  // One tap for the sample plan: its scale is printed on the sheet
  // (1:100 on page 1, 1:50 on page 2, dimensions in metres), so no typing
  // is needed at all. Each page gets its own ratio — applying 1:100 to
  // page 2 would double every measurement there.
  document.getElementById('calibSampleBtn')?.addEventListener('click', () => {
    const pages = scalePages();
    let current = false;
    for (const p of pages) {
      const ratio = SAMPLE_SCALES[p] ?? 100;
      const metersPerPt = metersPerPtForRatioOn(p, ratio);
      if (metersPerPt === null) continue;
      state.calibrations.set(p, { metersPerPt, source: `sample 1:${ratio} @ A4 (12.00 m × 8.00 m)` });
      state.scaleChecks.delete(p);
      syncCalibration(p, { metersPerPt, source: `sample 1:${ratio} @ A4 (12.00 m × 8.00 m)` });
      if (p === state.pageNum) current = true;
    }
    if (!current) {
      hint(NO_PAPER_HINT);
      return;
    }
    const ratio = SAMPLE_SCALES[state.pageNum] ?? 100;
    closeCalibModal();
    renderMarkups();
    emit();
    hint(`Scale set: 1:${ratio} · sample plan 12.00 m × 8.00 m — press L for length, A for area`);
    void checkRatioAgainstDimensions(state.pageNum, ratio);
  });
  // Taps inside a modal card must never reach the backdrop's close handler:
  // on a phone a tap on the input used to dismiss the modal instead of typing.
  for (const card of document.querySelectorAll('.modal-card')) {
    card.addEventListener('pointerdown', (e) => e.stopPropagation());
  }
  document.getElementById('depthCancel')?.addEventListener('click', closeDepthModal);
  document.getElementById('vpCancel')?.addEventListener('click', closeVpModal);
  document.getElementById('vpApply')?.addEventListener('click', applyViewport);
  document.getElementById('vpModal')?.addEventListener('pointerdown', (e) => {
    if (e.target === document.getElementById('vpModal')) closeVpModal();
  });
  document.getElementById('depthApply')?.addEventListener('click', applyDepth);
  document.getElementById('depthModal')?.addEventListener('pointerdown', (e) => {
    if (e.target === document.getElementById('depthModal')) closeDepthModal();
  });
  document.getElementById('depthInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyDepth();
    if (e.key === 'Escape') closeDepthModal();
  });
  calibModal.addEventListener('pointerdown', (e) => {
    if (e.target === calibModal) closeCalibModal();
  });
  calibInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyCalibration();
  });
  document.getElementById('ocrReadBtn')?.addEventListener('click', () => void runOcrRead());
  // "Fechar área": the main way to close a manual shape — one big tap,
  // no double-click timing, no auto-close timer.
  document.getElementById('closeShapeBtn')?.addEventListener('click', () => {
    if (draft.length) finishDraft();
  });

  calibPresetSel.addEventListener('change', () => {
    const ratio = parseFloat(calibPresetSel.value);
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    const label = calibPresetSel.selectedOptions[0]?.label ?? `1:${ratio}`;
    if (!applyRatioToPages(ratio, `preset ${label}`)) {
      calibPresetSel.value = '';
      hint(NO_PAPER_HINT);
      return;
    }
    closeCalibModal();
    renderMarkups();
    emit();
    hint('Scale set · press L for length, A for area, N to count');
    void checkRatioAgainstDimensions(state.pageNum, ratio);
  });
}

/** Dedicated Pan mode (hand tool): dragging anywhere pans the sheet and
 *  ignores markups. Picking any other tool exits it. */
export function setPanMode(on: boolean): void {
  state.panMode = on;
  const btn = document.getElementById('panModeBtn');
  btn?.classList.toggle('active', on);
  btn?.setAttribute('aria-pressed', String(on));
  svg.style.cursor = on ? 'grab' : state.tool === 'pan' ? 'grab' : state.tool === 'count' ? 'copy' : state.tool === 'scan' ? 'zoom-in' : 'crosshair';
  hint(on ? 'Pan mode: drag anywhere to move the sheet — markups are ignored · H to exit' : HINTS[state.tool] ?? '');
  emit();
}

export function setTool(tool: typeof state.tool): void {
  // Pan toggles back: V (or the toolbar button) while already panning
  // returns to the tool that was active before Pan, with its draft intact.
  if (tool === 'pan' && state.tool === 'pan' && panReturn) {
    restorePanReturn();
    return;
  }
  if (tool === 'pan' && state.tool !== 'pan') {
    // stashing the in-progress shape: Pan must not wipe the draft
    panReturn = { tool: state.tool, draft: [...draft], draftRedo: [...draftRedo] };
  } else if (tool !== 'pan') {
    if (panReturn && tool === panReturn.tool) {
      // returning to the same tool after a Pan detour: restore the draft
      const ret = panReturn;
      panReturn = null;
      draft = ret.draft;
      draftRedo = ret.draftRedo;
    } else {
      // a genuinely different tool: the old draft is dropped, as before
      panReturn = null;
      draft = [];
      draftRedo = [];
    }
  }
  state.tool = tool;
  // switching tools exits Pan mode (the hand button is a separate mode)
  if (state.panMode) {
    state.panMode = false;
    document.getElementById('panModeBtn')?.classList.remove('active');
  }
  // manual tool switching drops an active preset unless the type still matches;
  // a count preset survives the scan tool so scan hits come out pre-labelled
  if (
    state.activePreset &&
    state.activePreset.type !== tool &&
    !(tool === 'scan' && state.activePreset.type === 'count')
  ) {
    state.activePreset = null;
  }
  calibFirst = null;
  pendingCalib = null;
  syncDraftButtons();
  syncCloseButton();
  svg.classList.toggle('drawing', tool !== 'pan');
  svg.style.cursor =
    tool === 'pan' ? 'grab' : tool === 'count' ? 'copy' : tool === 'scan' ? 'zoom-in' : tool === 'erase' ? 'pointer' : 'crosshair';
  renderPreview(null);
  if (tool === 'pan' && panReturn) hint('Panning · tap V again (or your tool) to go back — your shape is kept');
  else hint(HINTS[tool] ?? '');
  emit();
}

/**
 * Per-point Undo/Redo while a manual shape is being drawn. Undo removes
 * ONLY the last point (Redo restores it); once the shape is finished the
 * on-screen buttons fall back to the snapshot history in history.ts, which
 * then removes the whole object. The buttons and the Ctrl+Z / Ctrl+Shift+Z
 * shortcuts share these helpers, so both paths behave the same.
 */
function syncDraftButtons(): void {
  setDraftUndoState(draft.length > 0, draftRedo.length > 0);
  syncCloseButton();
}

/**
 * The "Fechar área" button: the main way to close a manual shape
 * (double-click stays as an extra, tapping the first point as a shortcut).
 * Big, bottom-centre, thumb-reachable; hidden until the shape has enough
 * points to close (3 for an area, 2 for a line) and gone again the moment
 * a point is removed and it drops below that — never a transparent
 * disabled button with a counter. No auto-close timer — pausing to think
 * must never lose work.
 */
const CLOSABLE: Record<string, { min: number; label: string }> = {
  length: { min: 2, label: '✓ Concluir linha' },
  area: { min: 3, label: '✓ Fechar área' },
  perimeter: { min: 3, label: '✓ Fechar área' },
  volume: { min: 3, label: '✓ Fechar área' },
  viewport: { min: 3, label: '✓ Fechar região' },
};

function syncCloseButton(): void {
  const btn = document.getElementById('closeShapeBtn') as HTMLButtonElement | null;
  if (!btn) return;
  const spec = CLOSABLE[state.tool];
  // hidden until the draft can actually close; removing a point drops it
  // back below the minimum and the button disappears again
  if (!spec || state.panMode || draft.length < spec.min) {
    btn.classList.add('hidden');
    return;
  }
  btn.classList.remove('hidden');
  btn.textContent = spec.label;
  btn.disabled = false;
}

/** Erase one vertex of a finished markup; the polygon reconnects across
 *  the gap (its points list just loses one entry — no hole, no break).
 *  A shape left with too few points to exist is deleted whole, and a
 *  one-point markup (count, note) is deleted by one tap on its dot. */
const MIN_POINTS: Partial<Record<Markup['type'], number>> = { length: 2, area: 3, perimeter: 3, volume: 3, angle: 3 };

function eraseMarkupPoint(m: Markup, idx: number): void {
  const min = MIN_POINTS[m.type] ?? 1;
  if (m.points.length <= min) {
    pushHistory('Delete markup');
    state.markups = state.markups.filter((x) => x.id !== m.id);
    if (state.selectedId === m.id) state.selectedId = null;
    syncDeleteMarkup(m.id);
    hint(`${m.label || m.type} apagado`);
  } else {
    pushHistory('Erase point');
    m.points.splice(idx, 1); // neighbours reconnect: the polygon closes the gap
    syncUpsertMarkup(m);
    hint(`Ponto apagado · a forma fechou ao redor (${m.points.length} pontos)`);
  }
  renderMarkups();
  emit();
}

function eraseAt(e: PointerEvent): void {
  const v = eventToView(e);
  if (!v) return;
  const tol = 16 / Math.max(state.zoom, 0.05); // ~16 screen px, in viewBox units
  const near = (p: Pt): boolean => {
    const pv = pdfToView(p);
    return Math.hypot(pv.x - v.x, pv.y - v.y) <= tol;
  };
  // a point of the shape still being drawn goes first (one tap, like Undo)
  for (let i = 0; i < draft.length; i++) {
    if (near(draft[i])) {
      draft.splice(i, 1);
      draftRedo = [];
      refreshPreview();
      syncDraftButtons();
      hint(draft.length ? `Ponto apagado · ${draft.length} restantes` : HINTS[state.tool] ?? '');
      return;
    }
  }
  // otherwise the nearest vertex of any finished markup on this page
  let best: { m: Markup; idx: number; d: number } | null = null;
  for (const m of state.markups) {
    if (m.page !== state.pageNum) continue;
    for (let idx = 0; idx < m.points.length; idx++) {
      const pv = pdfToView(m.points[idx]);
      const d = Math.hypot(pv.x - v.x, pv.y - v.y);
      if (d <= tol && (!best || d < best.d)) best = { m, idx, d };
    }
  }
  if (!best) {
    hint('Nenhum ponto por aqui — toque na bolinha de uma forma para apagar');
    return;
  }
  eraseMarkupPoint(best.m, best.idx);
}

export function undoDraftPoint(): boolean {
  if (!draft.length) return false;
  draftRedo.push(draft.pop()!);
  refreshPreview();
  hint(draft.length ? `Ponto ${draft.length} · Undo tira o último ponto` : HINTS[state.tool] ?? '');
  syncDraftButtons();
  return true;
}

export function redoDraftPoint(): boolean {
  if (!draftRedo.length) return false;
  draft.push(draftRedo.pop()!);
  refreshPreview();
  hint(`Ponto ${draft.length} · Undo tira o último ponto`);
  syncDraftButtons();
  return true;
}

function eventToPdf(e: PointerEvent | MouseEvent): Pt | null {
  const v = eventToView(e);
  if (!v) return null;
  return viewToPdf(v);
}

/**
 * Drag a vertex of the shape still being drawn: press on a placed dot and
 * move it — the preview follows live, the draft stays open, no point is
 * added. A press-and-release without moving on the FIRST dot closes the
 * shape (the tap-to-close shortcut); on any other dot it leaves it alone.
 */
function dragDraftVertex(idx: number, startEv: PointerEvent): void {
  const start = eventToPdf(startEv);
  if (!start) return;
  let moved = false;
  const move = (ev: PointerEvent) => {
    const cur = eventToPdf(ev);
    if (!cur) return;
    if (Math.hypot(cur.x - start.x, cur.y - start.y) > 2) moved = true;
    draft[idx] = cur;
    refreshPreview();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    if (!moved && idx === 0 && draft.length >= 3 && state.tool !== 'length') {
      finishDraft(); // tap on the first dot closes the shape
    } else if (moved) {
      hint(`Ponto movido · ${draft.length} pontos`);
      syncDraftButtons();
    }
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up, { once: true });
}

/** Index of the draft vertex under the pointer, if any (~18 screen px). */
function draftVertexAt(e: PointerEvent): number {
  const v = eventToView(e);
  if (!v) return -1;
  const tol = 18 / Math.max(state.zoom, 0.05);
  for (let i = 0; i < draft.length; i++) {
    const pv = pdfToView(draft[i]);
    if (Math.hypot(pv.x - v.x, pv.y - v.y) <= tol) return i;
  }
  return -1;
}

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0) return;
  // Pan mode: the viewer pans from anywhere — never select or drag a markup
  if (state.panMode) return;
  if (e.target instanceof Element && e.target.closest('[data-id]') && state.tool === 'pan') {
    const g = e.target.closest('[data-id]')!;
    const id = g.getAttribute('data-id')!;
    const m = state.markups.find((x) => x.id === id);
    if (m) {
      state.selectedId = id;
      renderMarkups();
      emit();
      if (m.page === state.pageNum) {
        const vtx = e.target.closest('.vtx');
        beginDrag(m, vtx ? Number(vtx.getAttribute('data-idx')) : null, e);
      }
    }
    return;
  }
  const p = eventToPdf(e);
  if (!p) return;

  switch (state.tool) {
    case 'calibrate': {
      if (!calibFirst) {
        calibFirst = p;
        hint('Now click the other end of the known dimension');
      } else {
        pendingCalib = { a: calibFirst, b: p };
        calibFirst = null;
        openCalibModal();
      }
      refreshPreview();
      break;
    }
    case 'length':
    case 'area':
    case 'perimeter':
    case 'volume':
    case 'viewport': {
      // pressing on a dot already placed drags it (live preview, draft
      // stays open); a tap on the first dot closes the shape instead
      const vtx = draftVertexAt(e);
      if (vtx >= 0) {
        dragDraftVertex(vtx, e);
        break;
      }
      draft.push(p);
      draftRedo = []; // a new point invalidates any undone points
      refreshPreview();
      hint(`Ponto ${draft.length} · Undo tira o último ponto · arraste um ponto para mover`);
      syncDraftButtons();
      break;
    }
    case 'erase':
      eraseAt(e);
      break;
    case 'angle':
      draft.push(p);
      draftRedo = [];
      if (draft.length === 3) finishDraft(); // vertex + two rays
      refreshPreview();
      syncDraftButtons();
      break;
    case 'count': {
      const m: Markup = {
        id: nextId('mk'),
        page: state.pageNum,
        type: 'count',
        layer: getActiveLayer() !== DEFAULT_LAYER ? getActiveLayer() : undefined,
        label: state.activePreset?.type === 'count' ? state.activePreset.label : defaultLabel('count'),
        points: [p],
        createdAt: Date.now(),
      };
      pushHistory('Add count');
      state.markups.push(m);
      state.lastAction = null;
      syncUpsertMarkup(m);
      renderMarkups();
      emit();
      break;
    }
    case 'note': {
      const note: Markup = {
        id: nextId('mk'),
        page: state.pageNum,
        type: 'note',
        layer: getActiveLayer() !== DEFAULT_LAYER ? getActiveLayer() : undefined,
        label: state.activePreset?.type === 'note' ? state.activePreset.label : 'Note',
        points: [p],
        createdAt: Date.now(),
      };
      pushHistory('Add note');
      state.markups.push(note);
      state.lastAction = null;
      syncUpsertMarkup(note);
      renderMarkups();
      emit();
      hint('Note placed · type its text in the Label column of the list');
      break;
    }
    case 'fill':
      void runFill(p);
      break;
    case 'scan':
      void runScan(p);
      break;
    case 'pan':
      state.selectedId = null;
      renderMarkups();
      emit();
      break;
  }
}

/** Drag a whole markup, or one vertex when vtxIdx is given. Live value updates. */
function beginDrag(m: import('./state').Markup, vtxIdx: number | null, e: PointerEvent): void {
  const start = eventToPdf(e);
  if (!start) return;
  const before = m.points.map((p) => ({ ...p }));
  state.lastAction = { kind: 'move', id: m.id, before };
  // one history entry per drag gesture, pushed on the first real move so a
  // plain click on a markup leaves the undo stack alone
  let pushed = false;
  const move = (ev: PointerEvent) => {
    const cur = eventToPdf(ev);
    if (!cur) return;
    if (!pushed) {
      pushHistory('Move markup');
      pushed = true;
    }
    if (vtxIdx != null && vtxIdx >= 0 && vtxIdx < m.points.length) {
      m.points[vtxIdx] = cur;
    } else {
      const dx = cur.x - start.x;
      const dy = cur.y - start.y;
      m.points = before.map((p) => ({ x: p.x + dx, y: p.y + dy }));
    }
    renderMarkups();
    syncUpsertMarkup(m);
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    renderMarkups();
    emit();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up, { once: true });
}

function onPointerMove(e: PointerEvent): void {
  if (state.tool === 'pan' || state.panMode) return;
  cursor = eventToPdf(e);
  refreshPreview();
}

function onDoubleClick(e: MouseEvent): void {
  const p = eventToPdf(e);
  if (!p) return;
  if (state.tool === 'length' || state.tool === 'area' || state.tool === 'perimeter' || state.tool === 'volume' || state.tool === 'viewport') {
    // the second click of a double-click registers as a duplicate vertex
    if (draft.length >= 2 && distPt(draft[draft.length - 1], draft[draft.length - 2]) < 1) {
      draft.pop();
    }
    finishDraft();
  }
}

// The last page raster the fill used. The fill caches its page-wide state on
// the raster (dynamicfill), so reusing it for the next fill on the same page
// skips that work too; a new document or page just misses the cache.
let fillRaster: { doc: unknown; page: number; clean: boolean; raster: RasterPage } | null = null;

/**
 * Drop the fill's cached raster, so the next fill renders the page and
 * rebuilds its page-wide state from zero. Called when a document opens
 * and from the ⋯ menu ("Recomeçar fill") — a reopened PDF must never
 * reuse a fill computed from an older render of the sheet.
 */
export function clearFillCache(): void {
  fillRaster = null;
}

/**
 * Text boxes for the fill (the call the headless/CLI path already made,
 * but the browser app never did): every text-layer word as a raster box,
 * padded 15% like headless wordBoxesToRaster. The engine erases the thin
 * curvy glyph ink inside them, so room names, dimensions and notes never
 * neck or notch the fill — only walls bound it.
 */
function textBoxesFor(raster: RasterPage, items: { str?: string; transform?: number[]; width?: number; height?: number }[]): { x0: number; y0: number; x1: number; y1: number }[] {
  const out: { x0: number; y0: number; x1: number; y1: number }[] = [];
  for (const wd of items.flatMap((it) => wordsFromTextItem(it.str ?? '', it.transform, it.width, it.height))) {
    const a = ((wd.angleDeg ?? 0) * Math.PI) / 180;
    const ux = Math.cos(a);
    const uy = Math.sin(a);
    const hw = wd.wPt / 2 + wd.hPt * 0.15;
    const hh = wd.hPt / 2 + wd.hPt * 0.15;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const [sa, sb] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      const pt = raster.toRaster(wd.xPt + ux * hw * sa - uy * hh * sb, wd.yPt + uy * hw * sa + ux * hh * sb);
      x0 = Math.min(x0, pt.x);
      y0 = Math.min(y0, pt.y);
      x1 = Math.max(x1, pt.x);
      y1 = Math.max(y1, pt.y);
    }
    if (x1 > x0 && y1 > y0) out.push({ x0, y0, x1, y1 });
  }
  return out;
}

/**
 * Tag-outline boxes for the fill: small stroked vector paths (door/window
 * tags A1/F1/M1, room-number hexagons B02/B07) that hold a text word
 * inside their outline. Their borders are straight thin ink, so the
 * text-box rule above would leave them behind to notch the fill; the
 * engine erases ALL ink inside these boxes instead. Walls never sit
 * inside a tag, and a wall crossing one is re-bridged by the gap ladder.
 */
function tagBoxesFor(
  raster: RasterPage,
  vec: {
    paths: { x0: number; y0: number; x1: number; y1: number; lineWidth: number; fill?: string }[];
    segs: { x1: number; y1: number; x2: number; y2: number; stroked: boolean; curve: boolean; dashed: boolean }[];
  } | null,
  items: { str?: string; transform?: number[]; width?: number; height?: number }[],
): { x0: number; y0: number; x1: number; y1: number }[] {
  if (!vec) return [];
  const words = items.flatMap((it) => wordsFromTextItem(it.str ?? '', it.transform, it.width, it.height));
  // filled walls are non-white filled paths (grey on JCC); white fills are
  // just tag/text backgrounds and never count as structure
  const isWallFill = (fill?: string): boolean => {
    const m = /^#([0-9a-f]{6})$/i.exec(fill ?? '');
    if (!m) return false;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
    return r < 240 || g < 240 || b < 240;
  };
  const wallFills = vec.paths.filter((p) => isWallFill(p.fill));
  // a stroked wall line runs THROUGH a tag box (it extends past it); a
  // tag's own outline segments are short and contained inside it
  const wallLineThrough = (x0: number, y0: number, x1: number, y1: number): boolean =>
    vec.segs.some((s) => {
      if (!s.stroked || s.curve || s.dashed) return false;
      if (Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 25) return false;
      const sx0 = Math.min(s.x1, s.x2);
      const sx1 = Math.max(s.x1, s.x2);
      const sy0 = Math.min(s.y1, s.y2);
      const sy1 = Math.max(s.y1, s.y2);
      if (sx1 < x0 || sx0 > x1 || sy1 < y0 || sy0 > y1) return false;
      return sx0 < x0 - 1 || sx1 > x1 + 1 || sy0 < y0 - 1 || sy1 > y1 + 1;
    });
  const out: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const seen = new Set<string>();
  for (const path of vec.paths) {
    const w = path.x1 - path.x0;
    const h = path.y1 - path.y0;
    if (w < 8 || w > 40 || h < 8 || h > 40 || path.fill || path.lineWidth > 1.2) continue;
    // a tag holds its label inside the outline; a bare small square does not
    const holdsWord = words.some((wd) => wd.xPt >= path.x0 - 2 && wd.xPt <= path.x1 + 2 && wd.yPt >= path.y0 - 2 && wd.yPt <= path.y1 + 2);
    if (!holdsWord) continue;
    // a tag sitting ON a wall (a door tag on its jamb, a window tag in
    // its wall) is left alone: erasing its box would cut the wall and
    // leak the fill into the next room. Only free-standing tags in open
    // floor are erased.
    const onWall =
      wallFills.some((p) => p.x0 <= path.x1 + 2 && p.x1 >= path.x0 - 2 && p.y0 <= path.y1 + 2 && p.y1 >= path.y0 - 2) ||
      wallLineThrough(path.x0 - 2, path.y0 - 2, path.x1 + 2, path.y1 + 2);
    if (onWall) continue;
    const a = raster.toRaster(path.x0 - 2, path.y0 - 2);
    const b = raster.toRaster(path.x1 + 2, path.y1 + 2);
    const box = { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) };
    const key = [box.x0, box.y0, box.x1, box.y1].map((v) => Math.round(v)).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(box);
  }
  return out;
}

/**
 * The room name for a filled area: the plan label whose word sits inside
 * the filled polygon, nearest the click — a room word (STORAGE, OFFICE,
 * CLASSROOM) or a room tag (B04) first, any other alphabetic label after.
 * Falls back to "Área N" for the page. That name is the area's label on
 * the plan and in the table, and the head of its hierarchy group.
 */
function roomNameForFill(
  points: Pt[],
  items: { str?: string; transform?: number[]; width?: number; height?: number }[],
  seed: Pt,
): string {
  const words = items.flatMap((it) => wordsFromTextItem(it.str ?? '', it.transform, it.width, it.height));
  let best: { text: string; score: number; d: number } | null = null;
  for (const wd of words) {
    const text = wd.text.trim();
    if ((text.match(/[A-Za-z]/g) ?? []).length < 2) continue;
    if (/\d\s*(mm|cm|m|m²|ft|in|")/i.test(text) || /scale|\d\s*:\s*\d/i.test(text)) continue;
    if (!pointInPolygon({ x: wd.xPt, y: wd.yPt }, points)) continue;
    const score = /^(storage|office|classroom|movement|tech|art|foyer|restroom|wc|bath|kitchen|lobby|hall|corridor|elevator|stair|closet|pantry|laundry)$/i.test(text) || /^B\d+(-\w+)?$/i.test(text) ? 2 : 1;
    const d = Math.hypot(wd.xPt - seed.x, wd.yPt - seed.y);
    if (!best || score > best.score || (score === best.score && d < best.d)) best = { text, score, d };
  }
  if (best) return best.text.toUpperCase();
  const n = state.markups.filter((m) => (m.type === 'area' || m.type === 'volume') && m.page === state.pageNum).length + 1;
  return `Área ${n}`;
}

async function runFill(p: Pt): Promise<void> {
  hint('Filling…');
  const t0 = performance.now();
  try {
    // room labels, the scale at the click and vector doorway bridges let the
    // fill stop at doorways; page text and geometry are cached per page
    const doc = getPdfDoc();
    const page = state.pageNum;
    const [items, fillLayers] = await Promise.all([getPageTextItems(page).catch(() => []), getFillLayers()]);
    const labels = roomLabelPoints(items);
    const clickCal = calibrationForMarkup({ id: '', page, type: 'area', label: '', points: [p], createdAt: 0 });
    // CAD layers drawn over the floor (furniture, finish hatching, notes,
    // services, structure above) are left out of the fill's own render, so
    // they cannot stop it short of the walls; what you see is unchanged.
    // The call also passes what it used to leave out: the text boxes
    // (glyphs never bound the fill) and the tag-outline boxes (a diamond
    // or hexagon tag is straight ink the text rule cannot erase) — the
    // fill then follows walls only.
    const fillOn = async (clean: boolean) => {
      const cached = fillRaster && fillRaster.doc === doc && fillRaster.page === page && fillRaster.clean === clean;
      const raster = cached ? fillRaster!.raster : await renderRaster(page, 3, clean ? fillLayers?.config : undefined);
      fillRaster = { doc, page, clean, raster };
      const vec = await getPageVector(page, clean).catch(() => null);
      const bridges = vec ? doorBridgesFor(vec, clickCal?.metersPerPt) : [];
      const textBoxes = textBoxesFor(raster, items);
      const eraseBoxes = tagBoxesFor(raster, vec, items);
      return {
        raster,
        result: dynamicFill(raster, p, undefined, { labels, bridges, textBoxes, eraseBoxes, ...(clickCal ? { metersPerPt: clickCal.metersPerPt } : {}) }),
      };
    };
    let { result, raster: fillRasterUsed } = await fillOn(!!fillLayers);
    // leaving those layers out can lose a door swing or jamb they carried:
    // when the fill then takes in two named rooms (or fails), fill on every layer
    if (fillLayers && ('error' in result || fillMergesRooms(result.points, roomLabelPoints(items, NOT_A_ROOM_NAME)))) {
      const full = await fillOn(false);
      if (!('error' in full.result) || 'error' in result) {
        result = full.result;
        fillRasterUsed = full.raster;
      }
    }
    if ('error' in result) {
      hint(result.error);
      return;
    }
    const m: Markup = {
      id: nextId('mk'),
      page: state.pageNum,
      type: 'area',
      layer: getActiveLayer() !== DEFAULT_LAYER ? getActiveLayer() : undefined,
      label: state.activePreset?.type === 'area' ? state.activePreset.label : roomNameForFill(result.points, items, p),
      points: result.points,
      createdAt: Date.now(),
      ...nextAreaFill(), // each new fill gets the next colour + texture + opacity
    };
    pushHistory('Add fill');
    state.markups.push(m);
    state.lastAction = null;
    syncUpsertMarkup(m);
    setTool('pan');
    renderMarkups();
    emit();
    const cal = state.calibrations.get(state.pageNum);
    // say why the fill stopped where it did, so the polygon can be trusted or overridden
    const why: string[] = [];
    if (result.gapPx) {
      const gapPt = result.gapPx / (fillRasterUsed.scale ?? 3); // rendered at fillRasterUsed.scale px/pt, not always 3
      why.push(`closed a ${cal ? `${(gapPt * cal.metersPerPt).toFixed(2)} m` : `${gapPt.toFixed(0)} pt`} gap`);
    }
    if (result.bridged) why.push('vector doorway bridged');
    if (result.doorSource === 'sheet') why.push('door width read from this sheet');
    const because = why.length ? ` · ${why.join(', ')}` : '';
    if (cal) {
      hint(`Fill area added (${Math.round(performance.now() - t0)} ms)${because} · drag vertices to adjust`);
    } else {
      hint(`Fill area added${because} · calibrate the scale to see its value`);
    }
  } catch (err) {
    hint(`Fill failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runScan(p: Pt): Promise<void> {
  const t0 = performance.now();
  const result = await scanForSimilar(state.pageNum, p, scanDeps);
  if ('error' in result) {
    hint(result.error);
    return;
  }
  const ms = Math.round(performance.now() - t0);
  const hits = result.hits;
  if (hits.length < 2) {
    hint(
      result.provider === 'detector'
        ? 'Detector found fewer than 2 symbols; click directly on a symbol type you want counted'
        : 'No repeats found; click a smaller, isolated symbol that repeats on the page',
    );
    return;
  }
  const fallbackLabel = state.activePreset?.type === 'count' ? state.activePreset.label : 'Scanned symbol';
  // review first: every hit is proposed as 'check' and the card asks a person
  // one history entry for the whole batch, pushed before the first hit lands
  pushHistory(`Add scan (${hits.length} hits)`);
  const added: Markup[] = [];
  const doubtful = new Set<string>();
  let example: string | null = null;
  let nearest = Infinity;
  for (const hit of hits) {
    const scanned: Markup = {
      id: nextId('mk'),
      page: state.pageNum,
      type: 'count',
      layer: getActiveLayer() !== DEFAULT_LAYER ? getActiveLayer() : undefined,
      label: hit.label ?? fallbackLabel,
      points: [{ x: hit.x, y: hit.y }],
      createdAt: Date.now(),
      status: 'check',
    };
    state.markups.push(scanned);
    syncUpsertMarkup(scanned);
    added.push(scanned);
    if (isDoubtful(hit, result.provider)) doubtful.add(scanned.id);
    const d = Math.hypot(hit.x - p.x, hit.y - p.y);
    if (d < nearest) {
      nearest = d;
      example = scanned.id; // the one that was clicked gets the halo
    }
  }
  state.lastAction = null;
  setTool('pan');
  openScanReview(added, doubtful, ms, example);
  renderMarkups();
  emit();
  if ((hits[0].label ?? fallbackLabel) === 'Scanned symbol') hint(`Scan found ${hits.length} matches in ${ms} ms; click "Scanned symbol" on the card to name them`);
}

function finishDraft(): void {
  const min =
    state.tool === 'area' || state.tool === 'perimeter' || state.tool === 'volume' || state.tool === 'viewport' ? 3 : 2;
  if (state.tool === 'angle') {
    if (draft.length === 3) pushDraftMarkup('angle');
  } else if (draft.length >= min) {
    if (state.tool === 'volume') {
      pendingVolume = [...draft];
      draft = [];
      openDepthModal();
    } else if (state.tool === 'viewport') {
      pendingViewport = [...draft];
      draft = [];
      openVpModal();
    } else {
      pushDraftMarkup(state.tool as 'length' | 'area' | 'perimeter');
    }
  }
  draft = [];
  draftRedo = [];
  renderPreview(null);
  renderMarkups();
  emit();
  syncDraftButtons();
}

function pushDraftMarkup(type: 'length' | 'area' | 'perimeter' | 'volume' | 'angle', depth?: number): void {
  pushHistory(`Add ${type}`);
  state.markups.push({
    id: nextId('mk'),
    page: state.pageNum,
    type,
    label: state.activePreset?.type === type ? state.activePreset.label : defaultLabel(type),
    points: [...draft],
    createdAt: Date.now(),
    // each new area gets the next colour + texture + opacity (render.ts)
    ...(type === 'area' || type === 'volume' ? nextAreaFill() : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(getActiveLayer() !== DEFAULT_LAYER ? { layer: getActiveLayer() } : {}),
  });
  state.lastAction = null;
  syncUpsertMarkup(state.markups[state.markups.length - 1]);
}

function refreshPreview(): void {
  let spec: PreviewSpec | null = null;
  if (state.tool === 'viewport') {
    if (draft.length > 0) spec = { kind: 'area', points: draft, cursor };
  } else if (state.tool === 'length' || state.tool === 'area' || state.tool === 'perimeter' || state.tool === 'volume' || state.tool === 'angle') {
    if (draft.length > 0) spec = { kind: state.tool, points: draft, cursor };
  } else if (state.tool === 'calibrate' && calibFirst) {
    spec = { kind: 'calibrate', points: [calibFirst], cursor };
  }
  renderPreview(spec);
}

// --- calibration modal ---

function openCalibModal(): void {
  if (!pendingCalib) return;
  const paperMm = distPt(pendingCalib.a, pendingCalib.b) * (25.4 / 72);
  calibDrawnText.textContent = `You drew ${paperMm.toFixed(1)} mm on paper.`;
  calibInput.value = '';
  calibPresetSel.value = '';
  // Show the scale already on this page, if any, so the user can see what
  // they are replacing instead of calibrating blind.
  const current = document.getElementById('calibCurrent');
  const cal = state.calibrations.get(state.pageNum);
  if (current) {
    if (cal) {
      const ratio = ratioOn(state.pageNum, cal.metersPerPt);
      current.textContent =
        ratio === null
          ? `Current scale: ${cal.metersPerPt.toFixed(4)} m per point · ${cal.source}`
          : `Current scale: 1:${Math.round(ratio)} · ${cal.source}`;
      current.hidden = false;
    } else {
      current.hidden = true;
    }
  }
  // The sample plan is drawn in metres: offer its printed scale as one tap,
  // no typing. The ratio depends on the page — 1:100 on page 1, 1:50 on page 2.
  const sampleBtn = document.getElementById('calibSampleBtn');
  if (sampleBtn) {
    sampleBtn.hidden = !state.fileName.startsWith('sample-floor-plan');
    if (!sampleBtn.hidden) {
      const ratio = SAMPLE_SCALES[state.pageNum] ?? 100;
      sampleBtn.textContent = `Use sample scale 1:${ratio} (page ${state.pageNum} · 12 m × 8 m plan)`;
      sampleBtn.title = `The sample plan is drawn 1:${ratio} in metres on this page`;
    }
  }
  calibModal.classList.remove('hidden');
  calibUnitSel.value = state.displayUnit === 'ft-in' ? 'ft' : (state.displayUnit as Unit);
  syncCalibInputMode();
  syncCalibParsed();
  // iOS only opens the keyboard for focus() inside the tap gesture, and the
  // modal opens from pointerdown on the canvas: focus now, and re-focus on
  // the next frame in case the first call was dropped.
  calibInput.focus({ preventScroll: true });
  requestAnimationFrame(() => {
    if (document.activeElement !== calibInput) calibInput.focus({ preventScroll: true });
  });
}

function closeCalibModal(): void {
  calibModal.classList.add('hidden');
  pendingCalib = null;
}

/** The pages a scale applies to: the current one, or every page when "all pages" is checked. */
function scalePages(): number[] {
  const all = (document.getElementById('calibAllPages') as HTMLInputElement | null)?.checked;
  return all ? Array.from({ length: state.pageCount }, (_, i) => i + 1) : [state.pageNum];
}

/** Set the scale on the current page, or every page when "all pages" is checked. */
function applyScaleToPages(metersPerPt: number, source: string): void {
  for (const p of scalePages()) {
    state.calibrations.set(p, { metersPerPt, source });
    state.scaleChecks.delete(p); // a new scale needs checking afresh
    syncCalibration(p, { metersPerPt, source });
  }
}

/** Printed scale of each page of the sample plan: 1:100 on page 1, 1:50 on page 2. */
const SAMPLE_SCALES: Record<number, number> = { 1: 100, 2: 50 };

const NO_PAPER_HINT =
  "This page is an image that doesn't say how big its paper was, so a ratio like 1:100 can't be used. Click both ends of a dimension you know and type its length.";

/**
 * Set a printed ratio (1:100) on the current page or every page. Each page
 * converts it through its own paper size; image pages without one are
 * skipped. False when the current page is one of those (nothing applied there).
 */
function applyRatioToPages(ratio: number, source: string): boolean {
  let current = false;
  for (const p of scalePages()) {
    const metersPerPt = metersPerPtForRatioOn(p, ratio);
    if (metersPerPt === null) continue;
    state.calibrations.set(p, { metersPerPt, source });
    state.scaleChecks.delete(p);
    syncCalibration(p, { metersPerPt, source });
    if (p === state.pageNum) current = true;
  }
  return current;
}

// --- volume depth modal ---

let pendingVolume: Pt[] | null = null;
let depthModal: HTMLElement;
let depthInput: HTMLInputElement;
let depthUnitSel: HTMLSelectElement;

function openDepthModal(): void {
  depthModal = document.getElementById('depthModal')!;
  depthInput = document.getElementById('depthInput') as HTMLInputElement;
  depthUnitSel = document.getElementById('depthUnit') as HTMLSelectElement;
  depthInput.value = '';
  depthUnitSel.value = state.displayUnit === 'ft-in' ? 'ft' : (state.displayUnit as Unit);
  const depthIsFt = depthUnitSel.value === 'ft';
  depthInput.inputMode = depthIsFt ? 'text' : 'decimal';
  depthInput.placeholder = depthIsFt ? `e.g. 1' 6"` : 'e.g. 0.2 or 200';
  depthModal.classList.remove('hidden');
  depthInput.focus({ preventScroll: true });
  requestAnimationFrame(() => {
    if (document.activeElement !== depthInput) depthInput.focus({ preventScroll: true });
  });
}

function closeDepthModal(): void {
  depthModal.classList.add('hidden');
  pendingVolume = null;
}

function applyDepth(): void {
  if (!pendingVolume) return closeDepthModal();
  const unit = depthUnitSel.value as Unit;
  const value = parseLength(depthInput.value, unit);
  if (value == null) {
    depthInput.classList.add('invalid');
    setTimeout(() => depthInput.classList.remove('invalid'), 600);
    return;
  }
  const depth = toMeters(value, unit);
  const points = pendingVolume;
  pendingVolume = null;
  depthModal.classList.add('hidden');
  draft = points; // reuse pushDraftMarkup against the stashed polygon
  pushDraftMarkup('volume', depth);
  draft = [];
  setTool('pan');
  hint('Volume added · switch units any time in the toolbar');
}

/** OCR the sheet and either apply a title-block ratio or pre-fill the clicked dimension's value. */
async function runOcrRead(): Promise<void> {
  const btn = document.getElementById('ocrReadBtn') as HTMLButtonElement;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Reading… (first run fetches the OCR pack)';
  try {
    // with a clicked dimension, a rotated corridor crop along it is the most
    // direct read: upright text, no line work, a fraction of the area to scan
    if (pendingCalib) {
      const corridor = await ocrCorridor(state.pageNum, pendingCalib.a, pendingCalib.b);
      const dim = nearestDimensionValue(corridor, pendingCalib.a, pendingCalib.b);
      if (dim) {
        calibInput.value = String(dim.value);
        calibUnitSel.value = dim.unit;
        calibInput.classList.remove('invalid');
        hint(`Read "${dim.text}" next to your dimension — check it, then Apply scale`);
        return;
      }
    }

    const words = await ocrPage(state.pageNum);
    const scaleHit = findScaleRatio(words);

    // with a clicked dimension, its printed label is the most direct answer
    if (pendingCalib) {
      const dim = nearestDimensionValue(words, pendingCalib.a, pendingCalib.b);
      if (dim) {
        calibInput.value = String(dim.value);
        calibUnitSel.value = dim.unit;
        calibInput.classList.remove('invalid');
        hint(`Read "${dim.text}" next to your dimension — check it, then Apply scale`);
        return;
      }
    }
    // the sheet's printed dimensions outvote a title block they clearly disagree with
    const witness = await dimensionWitness(state.pageNum);
    const titleWrong = scaleHit && witness ? checkAgainstDimensions(scaleHit.ratio, witness.dims, scaleHit.ratio).status === 'disagrees' : false;
    const drawn = witness?.dims.ratio;
    if (drawn !== undefined && (!scaleHit || titleWrong)) {
      if (applyRatioToPages(drawn, `printed dimensions 1:${drawn} (${witness!.dims.support} of ${witness!.dims.total} agree)`)) {
        const note = scaleHit ? `The title block says 1:${scaleHit.ratio}, but this sheet's printed dimensions are drawn at 1:${drawn}.` : undefined;
        state.scaleChecks.set(state.pageNum, { status: 'dims-ok', message: note });
        closeCalibModal();
        renderMarkups();
        emit();
        hint(`Scale 1:${drawn} read from the sheet's printed dimensions${note ? `. ${note}` : ''} · press L to measure`);
        return;
      }
    }
    if (scaleHit) {
      if (!applyRatioToPages(scaleHit.ratio, `${scaleHit.source} (sheet)`)) {
        hint(`The sheet says 1:${scaleHit.ratio}, but this page is an image without a paper size. Click both ends of a dimension you know and type its length.`);
        return;
      }
      closeCalibModal();
      renderMarkups();
      emit();
      hint(`Scale 1:${scaleHit.ratio} read from the sheet · press L to measure`);
      void checkRatioAgainstDimensions(state.pageNum, scaleHit.ratio);
      return;
    }
    hint('Could not read a scale or dimension from this sheet — type the length manually');
  } catch {
    hint('OCR failed — the first run needs internet to fetch the language pack');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

// --- viewport scale modal ---

let pendingViewport: Pt[] | null = null;
let vpModal: HTMLElement;
let vpPresetSel: HTMLSelectElement;

function openVpModal(): void {
  vpModal = document.getElementById('vpModal')!;
  vpPresetSel = document.getElementById('vpPreset') as HTMLSelectElement;
  vpPresetSel.replaceChildren(new Option('Pick the region\'s scale…', ''));
  for (const p of SCALES) vpPresetSel.add(new Option(p.label, String(p.ratio)));
  vpModal.classList.remove('hidden');
  vpPresetSel.focus();
}

function closeVpModal(): void {
  vpModal.classList.add('hidden');
  pendingViewport = null;
}

function applyViewport(): void {
  if (!pendingViewport) return closeVpModal();
  const ratio = parseFloat(vpPresetSel.value);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    vpPresetSel.classList.add('invalid');
    setTimeout(() => vpPresetSel.classList.remove('invalid'), 600);
    return;
  }
  const label = vpPresetSel.selectedOptions[0]?.label ?? `1:${Math.round(ratio)}`;
  const metersPerPt = metersPerPtForRatioOn(state.pageNum, ratio);
  if (metersPerPt === null) {
    hint(NO_PAPER_HINT);
    return;
  }
  state.viewports.push({
    id: nextId('vp'),
    page: state.pageNum,
    points: pendingViewport.map((p) => ({ ...p })),
    metersPerPt,
    source: `viewport ${label}`,
  });
  pendingViewport = null;
  vpModal.classList.add('hidden');
  setTool('pan');
  renderMarkups();
  emit();
  hint(`Viewport ${label} set · measurements inside it use this scale`);
}

function applyCalibration(): void {
  if (!pendingCalib) return closeCalibModal();
  const unit = calibUnitSel.value as Unit;
  const value = parseLength(calibInput.value, unit);
  if (value == null) {
    calibInput.classList.add('invalid');
    syncCalibParsed();
    setTimeout(() => calibInput.classList.remove('invalid'), 600);
    return;
  }
  const ptDist = distPt(pendingCalib.a, pendingCalib.b);
  const meters = toMeters(value, unit);
  const metersPerPt = meters / ptDist;
  const measured =
    unit === 'ft'
      ? `measured ${formatLength(meters, 'ft-in')} (${value.toFixed(2)} ft)`
      : `measured ${calibInput.value.trim()} ${unit}`;
  applyScaleToPages(metersPerPt, measured);
  closeCalibModal();
  renderMarkups();
  emit();
  hint('Scale set · press L for length, A for area, N to count');
  void warnIfSheetDisagrees(state.pageNum, metersPerPt);
}

/** The sheet's printed dimensions as a scale witness, with the words read (CAD sheets; null on images). */
async function dimensionWitness(page: number): Promise<{ dims: DimensionScale; printed?: number } | null> {
  try {
    const [items, annots, vec] = await Promise.all([getPageTextItems(page), getPageAnnotations(page), getPageVector(page)]);
    if (!vec || !vec.segs.length) return null;
    const words = [...items.flatMap((it) => wordsFromTextItem(it.str ?? '', it.transform, it.width, it.height)), ...shxWords(annots as never)];
    return { dims: dimensionScale(words, vec), printed: findScaleRatio(words)?.ratio };
  } catch {
    return null;
  }
}

/** After a printed ratio is set (a preset, the title block): do the sheet's own dimensions agree? */
async function checkRatioAgainstDimensions(page: number, ratio: number): Promise<void> {
  const metersPerPt = state.calibrations.get(page)?.metersPerPt;
  const witness = await dimensionWitness(page);
  if (!witness || state.calibrations.get(page)?.metersPerPt !== metersPerPt) return;
  const d = checkAgainstDimensions(ratio, witness.dims, witness.printed);
  if (d.status === 'unknown') return;
  state.scaleChecks.set(page, d.status === 'agrees' ? { status: 'dims-ok' } : { status: 'disagrees', message: d.message });
  emit();
  if (d.status === 'disagrees') hint(d.message!);
}

/**
 * Compare a measured scale with the sheet's printed dimensions, its printed
 * scale, and its own doorways (which should measure like doors); hint on a
 * mismatch.
 */
async function warnIfSheetDisagrees(page: number, metersPerPt: number): Promise<void> {
  const items = await getPageTextItems(page).catch(() => []);
  const words = items.flatMap((it) => wordsFromTextItem(it.str ?? '', it.transform, it.width, it.height));
  const { votes, nts } = scaleVotesFromWords(words, 'text layer');
  // the printed ratio needs the paper size; an image page without one skips
  // straight to the doorway check, which only needs pixels and metres
  const paperRatio = ratioOn(page, metersPerPt);
  const measured = paperRatio ?? metersPerPt / METERS_PER_PT;
  const c: ReturnType<typeof checkAgainstSheet> = paperRatio === null ? { status: 'none' } : checkAgainstSheet(measured, votes, nts);
  // what the check found also drives the scale chip (unless the scale changed meanwhile)
  const record = (check: ScaleCheck | null) => {
    if (state.calibrations.get(page)?.metersPerPt !== metersPerPt) return;
    if (check) state.scaleChecks.set(page, check);
    else state.scaleChecks.delete(page);
    emit();
  };
  // the sheet's printed dimensions are the strongest witness on a CAD sheet:
  // they can show the title block, not the clicked dimension, is wrong
  const witness = paperRatio === null ? null : await dimensionWitness(page);
  if (witness) {
    const d = checkAgainstDimensions(measured, witness.dims, c.sheetRatio);
    if (d.status === 'agrees') {
      const note = c.status === 'disagrees' && c.sheetRatio !== undefined ? `Your scale matches this sheet's printed dimensions (1:${d.drawnRatio}). The title block's 1:${Math.round(c.sheetRatio)} is wrong for this sheet.` : undefined;
      record({ status: 'dims-ok', message: note });
      if (note) hint(note);
      return;
    }
    if (d.status === 'disagrees') {
      record({ status: 'disagrees', message: d.message });
      hint(d.message!);
      return;
    }
  }
  if (c.status === 'disagrees' && c.sheetRatio !== undefined) {
    const why = c.likely ? `, likely ${c.likely}` : '';
    const message = `Scale set to about 1:${Math.round(measured)}, but the sheet says 1:${Math.round(c.sheetRatio)}${why}. Check the dimension you used.`;
    record({ status: 'disagrees', message });
    hint(message);
    return;
  }
  if (c.status === 'agrees') {
    record({ status: 'agrees' }); // the printed scale is the stronger witness
    return;
  }
  // no printed scale to lean on (scans): do the doors come out door-sized?
  // (sheets larger than A1 are not checked: the pass would take seconds, so
  // the size is read from the page before anything is rendered)
  const doc = getPdfDoc();
  if (!doc) return;
  const vp = (await doc.getPage(page)).getViewport({ scale: 3 });
  if (vp.width * vp.height > DOOR_CHECK_MAX_PX) return;
  const raster = await renderRaster(page, 3).catch(() => null);
  if (!raster) return;
  const doors = doorWidthCheck(metersPerPt, sheetDoorWidthPx(raster), raster.scale ?? 3);
  if (!doors) return;
  if (doors.status === 'plausible') {
    record({ status: 'doors-ok' });
    return;
  }
  const why = doors.likely ? `, likely ${doors.likely}` : '';
  const message = `Scale set to about 1:${Math.round(measured)}, which makes this sheet's doorways ${doors.impliedDoorM.toFixed(2)} m wide${why}. Check the dimension you used.`;
  record({ status: 'doors-bad', message });
  hint(message);
}

// --- keyboard ---

function onKeyDown(e: KeyboardEvent): void {
  if (isTypingTarget(e.target)) return;
  const depthM = document.getElementById('depthModal');
  const vpM = document.getElementById('vpModal');
  if (!calibModal.classList.contains('hidden') || !depthM?.classList.contains('hidden') || !vpM?.classList.contains('hidden')) {
    if (e.key === 'Escape') {
      closeCalibModal();
      closeDepthModal();
    }
    return;
  }

  const toolKeys: Record<string, typeof state.tool> = {
    v: 'pan',
    c: 'calibrate',
    l: 'length',
    a: 'area',
    n: 'count',
    p: 'perimeter',
    o: 'volume',
    g: 'angle',
    t: 'note',
    d: 'fill',
    e: 'erase',
    w: 'viewport',
    s: 'scan',
  };
  const k = e.key.toLowerCase();

  if (k === 'escape') {
    if (state.panMode) {
      setPanMode(false);
      return;
    }
    // Esc while panning goes back to the tool that was active before Pan,
    // with its in-progress shape — it must not wipe the stashed draft
    if (state.tool === 'pan' && restorePanReturn()) return;
    if (draft.length || calibFirst) {
      draft = [];
      draftRedo = [];
      calibFirst = null;
      renderPreview(null);
      hint(HINTS[state.tool]);
      syncDraftButtons();
    } else if (state.selectedId) {
      state.selectedId = null;
      renderMarkups();
      emit();
    }
    return;
  }
  if (k === 'enter') {
    if (draft.length) finishDraft();
    return;
  }
  if (k === 'backspace') {
    if (draft.length) {
      undoDraftPoint();
      return; // don't delete a selected markup while drawing
    }
  }
  if ((k === 'delete' || k === 'backspace') && state.selectedId) {
    const deleted = state.selectedId;
    pushHistory('Delete markup');
    state.markups = state.markups.filter((m) => m.id !== state.selectedId);
    state.selectedId = null;
    if (deleted) syncDeleteMarkup(deleted);
    renderMarkups();
    emit();
    return;
  }
  // Global Undo/Redo (history.ts): a snapshot per action, so Ctrl+Z restores
  // the takeoff as it was before the last add, delete, drag, rename or
  // status change — not just the newest markup. A draft in progress still
  // pops its last vertex first; the scan card keeps its own Undo.
  if ((e.metaKey || e.ctrlKey) && k === 'z' && !e.shiftKey) {
    e.preventDefault();
    if (!undoDraftPoint()) undoHistory();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && (k === 'y' || (k === 'z' && e.shiftKey))) {
    e.preventDefault();
    if (!redoDraftPoint()) redoHistory();
    return;
  }
  // H toggles the dedicated Pan mode (hand tool); it is a mode, not a tool
  if (k === 'h' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (!compareState.active) setPanMode(!state.panMode);
    return;
  }
  if (toolKeys[k] && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (compareState.active && k !== 'v') return; // measuring is paused during compare
    setTool(toolKeys[k]);
  }
}
