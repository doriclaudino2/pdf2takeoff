// The app: wires DOM, viewer, tools and table together. Loaded on demand by
// boot.ts (the page's entry), which also owns the landing buttons, drag and
// drop and paste, and calls openFiles / openSample / startDemo here.

import { state, subscribe, emit } from './state';
import { initViewer, loadPdf, renderPage, fitWidth, setZoom, hasDoc, eventToView, viewToPdf, MIN_ZOOM, MAX_ZOOM } from './viewer';
import { initTools, setTool, setPanMode, setStatusHint, undoDraftPoint, redoDraftPoint, clearFillCache } from './tools';
import { initTable, renderTable } from './table';
import { renderMarkups } from './render';
import { saveAnnotatedPdf, importMarkups } from './pdfio';
import { playDemo, stopDemo } from './demo';
import { exportXlsx } from './table';
import { initPageStrip } from './pagestrip';
import { initLibrary, renderLibrary } from './library';
import { startSession, stopSession, sessionActive, getPeers } from './session';
import { loadPresets, loadColumns } from './persistence';
import { initColumns, renderColumns } from './columns';
import { initLayers, renderLayers } from './layers';
import { scheduleSave, restoreSession } from './persistence';
import {
  compareState,
  initCompare,
  enterCompare,
  exitCompare,
  loadRevision,
  renderCompare,
  setCompareZoom,
  setFit,
  setFade,
  swap as swapRevisions,
  nudge,
} from './compare';
import { calibrationFor, type Pt } from './state';
import { initChrome, renderScaleChip } from './chrome';
import { undoHistory, redoHistory, updateHistoryButtons, resetHistory } from './history';
import { initCmdk } from './cmdk';
import { initScanReview } from './scanreview';
import { initNudges } from './nudge';
import { initWonder } from './fx/wonder';
import { prepareFiles, ACCEPT } from './inputs';
import { formatLength, DISPLAY_UNITS, unitLabel, metersPerPtForRatio } from '../engine/units';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const scrollEl = $('scrollContainer');
const pageEl = $('pageWrap');
const canvas = $('pdfCanvas') as HTMLCanvasElement;
const overlay = $('overlay') as unknown as SVGSVGElement;
const previewLayer = $('previewLayer') as unknown as SVGGElement;
const markupsLayer = $('markupsLayer') as unknown as SVGGElement;
const dropzone = $('dropzone');
const fileInput = $('fileInput') as HTMLInputElement;

initViewer(scrollEl, pageEl, canvas, overlay, markupsLayer, previewLayer);
initTools(overlay);
initTable();
initCompare(canvas, pageEl);
initPageStrip(document.getElementById('pageStrip')!);
initLibrary();
initColumns();
initLayers();
void loadPresets().then((presets) => {
  state.presets = presets;
  renderLibrary();
});
void loadColumns().then((columns) => {
  state.columns = columns;
  renderColumns();
  emit();
});

// the workspace fills the viewport; keep reloads from restoring a mid-page offset
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

// --- status hint ---

setStatusHint((text) => {
  $('toolHint').textContent = text;
});

// --- file opening ---

async function openBytes(bytes: Uint8Array, name: string, notes: string[] = []): Promise<void> {
  exitCompare();
  stopSession(); // a new drawing starts a fresh channel
  $('loading').classList.remove('hidden');
  try {
    await loadPdf(bytes, name);
    clearFillCache(); // every open starts the fill from zero, never from a stale raster
    window.scrollTo(0, 0);
    dropzone.classList.add('hidden');
    let restored = await importMarkups();
    let restoreKind = 'pdf';
    if (!restored) {
      restored = await restoreSession(bytes);
      restoreKind = 'session';
    }
    // a new document starts with empty undo/redo: undo must never resurrect
    // the previous file's takeoff (importMarkups/restoreSession replace the list above)
    resetHistory();
    await renderPage();
    renderMarkups();
    // Pan first, always: the scale is only needed for measurements, never
    // for panning/viewing — opening straight into Calibrate made Pan feel
    // unavailable until a scale was set. Set the scale (C) when measuring.
    setTool('pan');
    $('toolHint').textContent = [
      restored
        ? restoreKind === 'pdf'
          ? `Restored ${restored} markups from this PDF; press C to set the scale for values`
          : `Restored your last session: ${restored} measurements, scale included`
        : 'Pan to look around · press C to set the scale when you need measurements',
      ...notes,
    ].join(' ');
  } catch (err) {
    $('toolHint').textContent = `Could not open this file: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    $('loading').classList.add('hidden');
    emit();
  }
}

/** Open one or more files: a PDF as it is, images and mixed sets as one document. */
export async function openFiles(files: File[]): Promise<void> {
  if (!files.length) return;
  $('loading').classList.remove('hidden');
  try {
    const prepared = await prepareFiles(files);
    if (!prepared.ok) {
      $('toolHint').textContent = prepared.message;
      showMessage(prepared.message);
      return;
    }
    await openBytes(prepared.bytes, prepared.name, prepared.notes);
  } catch (err) {
    const message = `Could not open this file: ${err instanceof Error ? err.message : String(err)}`;
    $('toolHint').textContent = message;
    showMessage(message);
  } finally {
    $('loading').classList.add('hidden');
  }
}

/** On the landing page the status bar is hidden, so say it where the person is looking. */
function showMessage(text: string): void {
  if (!document.body.classList.contains('landing')) return;
  const note = document.getElementById('openNote');
  if (!note) return;
  note.textContent = text;
  note.hidden = false;
}

fileInput.accept = ACCEPT;
fileInput.multiple = true;

export async function openSample(): Promise<void> {
  const resp = await fetch('examples/sample-floor-plan.pdf');
  const buf = await resp.arrayBuffer();
  await openBytes(new Uint8Array(buf), 'sample-floor-plan.pdf');
  // The sample is a 1:100 A4 plan (12.00 m x 8.00 m, dimensions in metres):
  // its scale is printed on the sheet, so it arrives calibrated instead of
  // asking the user to set it from scratch. The regenerated sample also
  // carries this scale in its PDF metadata (see scripts/make-sample.mjs),
  // which loadPdf reads; this covers copies made before that change.
  // Page 1 is 1:100, page 2 is 1:50 — both need their own scale, otherwise
  // opening the modal on page 2 asks the user to type a scale that is
  // already printed on the sheet.
  const sampleScales: Array<[number, number]> = [[1, 100], [2, 50]];
  let setAny = false;
  for (const [page, ratio] of sampleScales) {
    if (state.calibrations.get(page)) continue;
    state.calibrations.set(page, {
      metersPerPt: metersPerPtForRatio(ratio),
      source: `sample 1:${ratio} @ A4 (12.00 m × 8.00 m)`,
    });
    setAny = true;
  }
  if (setAny) {
    setTool('pan');
    $('toolHint').textContent = 'Sample scale set: 1:100 (p.1) · 1:50 (p.2) · 12.00 m × 8.00 m — measure straight away (L for length, A for area)';
    emit();
  }
}

// ?file=/path.pdf — open a same-origin drawing on load (deep links, tests).
// Cross-origin URLs are refused on purpose: the privacy promise is that no
// drawing is ever fetched from somewhere else silently.
void (async () => {
  const file = new URLSearchParams(location.search).get('file');
  if (!file) return;
  if (!/^\/[^/]/.test(file) || file.includes('..')) {
    $('toolHint').textContent = '?file= only accepts same-origin paths like /examples/sample.pdf';
    return;
  }
  try {
    const resp = await fetch(file);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const buf = await resp.arrayBuffer();
    await openBytes(new Uint8Array(buf), file.split('/').pop() || 'drawing.pdf');
  } catch (err) {
    $('toolHint').textContent = `Could not load ${file}: ${err instanceof Error ? err.message : String(err)}`;
  }
})();

// --- demo mode ---

export function startDemo(): void {
  updateLanding(); // the demo opens a document: leave landing mode now
  resetHistory(); // the demo scripts its own takeoff; it is not one undo step
  void playDemo();
}
document.getElementById('demoXlsx')?.addEventListener('click', () => exportXlsx());
document.getElementById('demoTry')?.addEventListener('click', () => {
  stopDemo();
  updateLanding();
});
document.getElementById('demoReplay')?.addEventListener('click', () => {
  stopDemo();
  updateLanding();
  void playDemo();
});

// --- landing mode ---

// Landing is the marketing page state: no document open, no compare, no demo.
// Toggled in the same places #dropzone/#seo are (the subscribe callback below)
// plus around demo start/stop, which does not always pass through emit().
function updateLanding(): void {
  const landing = !hasDoc() && !compareState.active && !document.body.classList.contains('demo');
  document.body.classList.toggle('landing', landing);
}

// --- toolbar ---

document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
  btn.addEventListener('click', () => setTool(btn.dataset.tool as typeof state.tool));
});

// Pan mode (hand tool): a separate toggle, not a measuring tool — dragging
// anywhere pans the sheet and ignores markups; picking any tool exits it.
$('panModeBtn').addEventListener('click', () => setPanMode(!state.panMode));

const unitSel = $('unitSelect') as HTMLSelectElement;
unitSel.replaceChildren(...DISPLAY_UNITS.map((u) => new Option(unitLabel(u), u)));
unitSel.value = state.displayUnit;
unitSel.addEventListener('change', () => {
  state.displayUnit = unitSel.value as typeof state.displayUnit;
  emit();
});

$('zoomIn').addEventListener('click', () => setZoom(state.zoom * 1.25));
$('zoomOut').addEventListener('click', () => setZoom(state.zoom / 1.25));
function fitZoom(): void {
  if (compareState.active && compareState.a) {
    setZoom((scrollEl.clientWidth - 64) / compareState.a.pageW);
  } else {
    fitWidth();
  }
}
$('zoomFit').addEventListener('click', fitZoom);

// --- global Undo/Redo: bottom-left pill in the PDF viewer ---
// While a manual shape is being drawn the buttons remove/restore the last
// point; once the shape is finished they fall back to the snapshot history.

$('undoBtn').addEventListener('click', () => {
  if (!undoDraftPoint()) undoHistory();
});
$('redoBtn').addEventListener('click', () => {
  if (!redoDraftPoint()) redoHistory();
});

// --- zoom slider: vertical rail on the left edge (Instagram font-size style) ---
// Log scale over the same MIN/MAX_ZOOM as pinch/wheel, so the thumb covers
// the full range and the % readout always matches the bottom pill.

function zoomToFraction(t: number): void {
  const clamped = Math.min(1, Math.max(0, t));
  setZoom(Math.exp(Math.log(MIN_ZOOM) + clamped * (Math.log(MAX_ZOOM) - Math.log(MIN_ZOOM))));
}

function syncZoomRail(): void {
  const track = $('zoomTrack');
  const pct = Math.round(state.zoom * 100);
  const t = (Math.log(state.zoom) - Math.log(MIN_ZOOM)) / (Math.log(MAX_ZOOM) - Math.log(MIN_ZOOM));
  const clamped = Math.min(1, Math.max(0, t));
  ($('zoomFill') as HTMLElement).style.height = `${clamped * 100}%`;
  ($('zoomThumb') as HTMLElement).style.bottom = `${clamped * 100}%`;
  ($('zoomRailPct') as HTMLElement).textContent = `${pct}%`;
  track.setAttribute('aria-valuenow', String(pct));
  track.setAttribute('aria-valuetext', `${pct}%`);
}

$('zoomRailPlus').addEventListener('click', () => setZoom(state.zoom * 1.25));
$('zoomRailMinus').addEventListener('click', () => setZoom(state.zoom / 1.25));
$('zoomRailFit').addEventListener('click', fitZoom);
{
  // Drag the WHOLE rail, not just the 4px track: a finger lands on the pill
  // padding/buttons far more often than on the thin track, and those touches
  // used to fall through to the page and scroll it instead of zooming.
  // touch-action: none (CSS) + preventDefault + pointer capture keep the
  // gesture on the slider so the page never slides while zooming.
  const rail = $('zoomRail') as HTMLElement;
  const track = $('zoomTrack') as HTMLElement;
  let railDragging = false;
  const zoomFromEvent = (e: PointerEvent): void => {
    const r = track.getBoundingClientRect();
    zoomToFraction(1 - (e.clientY - r.top) / r.height); // top of the rail = max zoom
  };
  rail.addEventListener('pointerdown', (e) => {
    // taps on the + / − / Fit buttons are theirs, not a slider drag
    if (e.target instanceof Element && e.target.closest('button')) return;
    e.preventDefault();
    railDragging = true;
    rail.setPointerCapture(e.pointerId);
    zoomFromEvent(e);
  });
  rail.addEventListener('pointermove', (e) => {
    if (!railDragging) return;
    e.preventDefault();
    zoomFromEvent(e);
  });
  const endRailDrag = (): void => {
    railDragging = false;
  };
  rail.addEventListener('pointerup', endRailDrag);
  rail.addEventListener('pointercancel', endRailDrag);
  track.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === '+') setZoom(state.zoom * 1.25);
    else if (e.key === 'ArrowDown' || e.key === '-') setZoom(state.zoom / 1.25);
    else if (e.key === 'Home') setZoom(MIN_ZOOM);
    else if (e.key === 'End') setZoom(MAX_ZOOM);
    else return;
    e.preventDefault();
  });
}
$('prevPage').addEventListener('click', () => {
  if (state.pageNum > 1) {
    state.pageNum--;
    emit();
  }
});
$('nextPage').addEventListener('click', () => {
  if (state.pageNum < state.pageCount) {
    state.pageNum++;
    emit();
  }
});
$('savePdfBtn').addEventListener('click', () => void saveAnnotatedPdf());

$('scaleBadge').addEventListener('click', () => {
  if (!hasDoc()) return;
  // a scale that disagrees with the sheet explains itself; otherwise set it (again)
  const check = state.scaleChecks.get(state.pageNum);
  if (check?.message && (check.status === 'disagrees' || check.status === 'doors-bad')) $('toolHint').textContent = check.message;
  else setTool('calibrate');
});

// --- overlay compare ---

$('labelsBtn').addEventListener('click', () => {
  state.labelsVisible = !state.labelsVisible;
  emit();
});

$('refillBtn').addEventListener('click', () => {
  clearFillCache();
  $('toolHint').textContent = 'Fill recomeçado do zero · toque num cômodo para preencher';
});

$('sessionBtn').addEventListener('click', () => {
  if (sessionActive()) stopSession();
  else startSession();
});

$('compareBtn').addEventListener('click', async () => {
  if (compareState.active) {
    exitCompare();
    scheduleRender(0);
    return;
  }
  await enterCompare(state.fileBytes ? { bytes: state.fileBytes, name: state.fileName } : null);
  if (!compareState.a) $('cmpPickA').click();
});

function bindCmpPicker(id: 'cmpPickA' | 'cmpPickB', inputId: 'cmpFileA' | 'cmpFileB', slot: 'a' | 'b'): void {
  $(id).addEventListener('click', () => $(inputId).click());
  $(inputId).addEventListener('change', async () => {
    const input = $(inputId) as HTMLInputElement;
    const f = input.files?.[0];
    if (!f) return;
    input.value = '';
    $('loading').classList.remove('hidden');
    try {
      const prepared = await prepareFiles([f]);
      if (!prepared.ok) throw new Error(prepared.message);
      await loadRevision(slot, prepared.bytes, prepared.name);
    } catch (err) {
      $('toolHint').textContent = `Could not open ${f.name}: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      $('loading').classList.add('hidden');
    }
  });
}
bindCmpPicker('cmpPickA', 'cmpFileA', 'a');
bindCmpPicker('cmpPickB', 'cmpFileB', 'b');

$('cmpSwap').addEventListener('click', () => void swapRevisions());
($('cmpFit') as HTMLInputElement).addEventListener('change', (e) => setFit((e.target as HTMLInputElement).checked));
($('cmpFade') as HTMLInputElement).addEventListener('change', (e) => setFade((e.target as HTMLInputElement).checked));
document.querySelectorAll<HTMLButtonElement>('[data-nudge]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const [dx, dy] = btn.dataset.nudge!.split(',').map(Number);
    nudge(dx, dy);
  });
});
$('cmpClose').addEventListener('click', () => {
  exitCompare();
  scheduleRender(0);
});

// --- live cursor readout in real units ---

overlay.addEventListener('pointermove', (e) => {
  if (!hasDoc()) return;
  const v = eventToView(e);
  if (!v) return;
  const p: Pt = viewToPdf(v);
  const cal = calibrationFor(state.pageNum);
  $('cursorPos').textContent = cal
    ? `${formatLength(p.x * cal.metersPerPt, state.displayUnit)} →, ${formatLength(p.y * cal.metersPerPt, state.displayUnit)} ↑`
    : `${p.x.toFixed(0)}, ${p.y.toFixed(0)} pt`;
});

// --- react to state changes ---

let lastPage = 0;
let lastZoom = 0;
let lastFile = '';
let renderTimer: number | undefined;

subscribe(() => {
  // toolbar active state
  document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === state.tool);
    btn.disabled = (btn.dataset.tool !== 'pan' && !hasDoc()) || compareState.active;
  });
  // Pan-mode button: same availability as the other tools, and never left
  // active when its mode was exited elsewhere (Escape, tool switch)
  const panModeBtn = $('panModeBtn') as HTMLButtonElement;
  panModeBtn.disabled = !hasDoc() || compareState.active;
  panModeBtn.classList.toggle('active', state.panMode);
  panModeBtn.setAttribute('aria-pressed', String(state.panMode));

  // live session UI
  $('sessionBtn').classList.toggle('active', sessionActive());
  $('sessionBtn').textContent = sessionActive() ? 'Live ✓' : 'Live';
  $('labelsBtn').textContent = state.labelsVisible ? 'Labels ✓' : 'Labels';
  const peersEl = $('sessionPeers');
  const live = getPeers();
  peersEl.classList.toggle('hidden', !sessionActive() || live.length === 0);
  peersEl.replaceChildren(
    ...live.map((p) => {
      const chip = document.createElement('span');
      chip.className = 'peer-chip';
      chip.textContent = '';
      chip.append(p.name + ' ');
      const pg = document.createElement('span');
      pg.className = 'pg';
      pg.textContent = 'p' + p.page;
      chip.append(pg);
      return chip;
    }),
  );

  // compare mode UI
  $('compareBar').classList.toggle('hidden', !compareState.active);
  $('compareBtn').classList.toggle('active', compareState.active);
  overlay.style.display = compareState.active ? 'none' : '';
  dropzone.classList.toggle('hidden', compareState.active || hasDoc());
  // the AEO content is for the landing state; once a drawing is open the
  // tool is the whole page (scrollers were running into marketing below)
  $('seo')?.classList.toggle('hidden', hasDoc() || compareState.active);
  updateLanding();
  // viewer chrome (zoom rail, undo/redo pill) only exists once a drawing is
  // open — on the home screen they floated over the landing hero. The CSS
  // body.landing rule is the first line of defence; this keeps them hidden
  // whenever the landing class lags (deep link, demo start) and shows them
  // the moment openPdf/openSample succeeds.
  const docOpen = hasDoc() || compareState.active || document.body.classList.contains('demo');
  $('zoomRail').classList.toggle('hidden', !docOpen);
  $('historyPill').classList.toggle('hidden', !docOpen);
  if (compareState.active) {
    $('cmpAName').textContent = compareState.a?.name ?? '-';
    $('cmpBName').textContent = compareState.b?.name ?? '-';
    $('cmpOffset').textContent = `B offset ${compareState.offsetX}, ${compareState.offsetY} pt`;
    $('toolHint').textContent = compareState.b
      ? 'Overlay compare: red was removed, blue was added; nudge B to align the sheets'
      : 'Choose revision A and revision B to compare';
  }

  // viewer reaction
  if (state.fileName !== lastFile) {
    lastFile = state.fileName;
    lastPage = state.pageNum;
    lastZoom = state.zoom;
    scheduleRender(0);
  } else if (state.pageNum !== lastPage) {
    lastPage = state.pageNum;
    scheduleRender(0);
  } else if (state.zoom !== lastZoom) {
    lastZoom = state.zoom;
    scheduleRender(160);
  }

  // nav / zoom readouts
  const nav = $('pageIndicator');
  nav.textContent = hasDoc() ? `Page ${state.pageNum} of ${state.pageCount}` : '';
  ($('prevPage') as HTMLButtonElement).disabled = !hasDoc() || state.pageNum <= 1;
  ($('nextPage') as HTMLButtonElement).disabled = !hasDoc() || state.pageNum >= state.pageCount;
  $('zoomIndicator').textContent = `${Math.round(state.zoom * 100)}%`;
  syncZoomRail();

  renderScaleChip(hasDoc());
  $('fileIndicator').textContent = state.fileName;
  $('markupCount').textContent = state.markups.length ? String(state.markups.length) : '';

  renderMarkups();
  renderTable();
  updateHistoryButtons(); // Undo/Redo disabled state follows the stacks
  renderLayers(); // counts + active layer follow the takeoff
  renderLibrary(); // active-chip highlight follows tool/preset changes
  scheduleSave(); // debounced persistence of markups + calibrations
});

function scheduleRender(delayMs: number): void {
  if (renderTimer) window.clearTimeout(renderTimer);
  renderTimer = window.setTimeout(() => {
    // keep the workspace anchored while the tool is in use; on the landing page
    // the app may arrive after someone has started scrolling, so leave them be
    if (hasDoc() || compareState.active) window.scrollTo(0, 0);
    if (compareState.active) {
      setCompareZoom(state.zoom);
      void renderCompare(state.zoom);
    } else {
      void renderPage();
    }
  }, delayMs);
}

// --- misc keyboard: zoom, page nav, fit ---

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLElement && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
  if (!hasDoc()) return;
  switch (e.key) {
    case 'Escape':
      // let go of a selected quantity row: every markup back to full strength
      if (state.focusLabel !== null) {
        state.focusLabel = null;
        emit();
      }
      break;
    case '+':
    case '=':
      setZoom(state.zoom * 1.25);
      break;
    case '-':
      setZoom(state.zoom / 1.25);
      break;
    case 'f':
      fitWidth();
      break;
    case 'ArrowLeft':
    case 'PageUp':
      if (state.pageNum > 1) {
        state.pageNum--;
        emit();
      }
      break;
    case 'ArrowRight':
    case 'PageDown':
      if (state.pageNum < state.pageCount) {
        state.pageNum++;
        emit();
      }
      break;
  }
});

initChrome();
initCmdk();
initScanReview();
initNudges();
initWonder();
setTool('pan');
$('toolHint').textContent = 'Open a PDF drawing to begin, or drop one anywhere in this window';
emit();
