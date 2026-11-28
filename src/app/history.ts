// Global Undo/Redo for markups: snapshot history over state.markups.
//
// Every user mutation of the takeoff pushes a snapshot of the markups as
// they were BEFORE the change; Undo restores the previous snapshot, Redo
// restores the next. Snapshots are deep copies, so later drags and renames
// cannot rewrite history. The stacks hold at most 100 entries; any new
// action clears the redo stack.
//
// Scope (v1): markups only. Scale/calibration, viewports, tool and page are
// NOT snapshotted, so undoing a measurement never moves the scale. Restoring
// a snapshot re-renders the overlay and the quantities table and goes through
// the normal emit() path, so debounced persistence (scheduleSave) picks it up.
//
// The scan-review card keeps its own Undo (scanreview.ts): while a scan
// session is open the global buttons and shortcuts refuse, so the two undos
// can never fight over the same batch. Loads, imports, restores and the demo
// call resetHistory() instead of pushing, so undo never resurrects a
// previous file's takeoff.

import { state, emit, type Markup } from './state';
import { renderMarkups } from './render';
import { syncDeleteMarkup, syncUpsertMarkup } from './session';
import { isScanReviewOpen } from './scanreview';

const MAX_HISTORY = 100;

interface HistoryEntry {
  /** Human-readable label for the button title, e.g. "Add Length". */
  label: string;
  markups: Markup[];
}

const undoStack: HistoryEntry[] = [];
const redoStack: HistoryEntry[] = [];

/**
 * Per-point undo while a manual shape is being drawn. The draft lives in
 * tools.ts (the snapshot stacks here only cover finished markups), so the
 * tools module reports whether a point can be undone/redone; the buttons
 * stay enabled for that even when the snapshot stacks are empty.
 */
let draftUndoAvailable = false;
let draftRedoAvailable = false;

export function setDraftUndoState(canUndoPoint: boolean, canRedoPoint: boolean): void {
  draftUndoAvailable = canUndoPoint;
  draftRedoAvailable = canRedoPoint;
  updateHistoryButtons();
}

function cloneMarkups(list: Markup[]): Markup[] {
  if (typeof structuredClone === 'function') return structuredClone(list);
  return JSON.parse(JSON.stringify(list)) as Markup[];
}

export function canUndo(): boolean {
  return undoStack.length > 0;
}

export function canRedo(): boolean {
  return redoStack.length > 0;
}

export function undoLabel(): string {
  return undoStack.length ? undoStack[undoStack.length - 1].label : '';
}

export function redoLabel(): string {
  return redoStack.length ? redoStack[redoStack.length - 1].label : '';
}

/**
 * Snapshot the current markups BEFORE a mutation. Callers push once per
 * user action (one drag gesture = one entry, one scan = one entry), never
 * per pointermove or per scanned hit.
 */
export function pushHistory(label: string): void {
  if (isScanReviewOpen()) return;
  undoStack.push({ label, markups: cloneMarkups(state.markups) });
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack.length = 0;
  updateHistoryButtons();
}

/** A new document, import, restore or demo starts with empty stacks. */
export function resetHistory(): void {
  undoStack.length = 0;
  redoStack.length = 0;
  updateHistoryButtons();
}

function restore(entry: HistoryEntry): void {
  const beforeIds = new Set(state.markups.map((m) => m.id));
  state.markups = cloneMarkups(entry.markups);
  const afterIds = new Set(state.markups.map((m) => m.id));
  // keep a live session in sync with the restored list: delete what vanished,
  // upsert everything that is (back) there
  for (const id of beforeIds) if (!afterIds.has(id)) syncDeleteMarkup(id);
  for (const m of state.markups) syncUpsertMarkup(m);
  if (state.selectedId && !afterIds.has(state.selectedId)) state.selectedId = null;
  renderMarkups();
  emit(); // re-renders the table and debounced-persists the restored list
}

export function undoHistory(): boolean {
  if (isScanReviewOpen() || !undoStack.length) return false;
  const entry = undoStack.pop()!;
  redoStack.push({ label: entry.label, markups: cloneMarkups(state.markups) });
  restore(entry);
  updateHistoryButtons();
  return true;
}

export function redoHistory(): boolean {
  if (isScanReviewOpen() || !redoStack.length) return false;
  const entry = redoStack.pop()!;
  undoStack.push({ label: entry.label, markups: cloneMarkups(state.markups) });
  restore(entry);
  updateHistoryButtons();
  return true;
}

/** Disabled state + titles for the bottom-left Undo/Redo buttons. */
export function updateHistoryButtons(): void {
  if (typeof document === 'undefined') return;
  const blocked = isScanReviewOpen();
  const undoBtn = document.getElementById('undoBtn') as HTMLButtonElement | null;
  if (undoBtn) {
    undoBtn.disabled = blocked || (!undoStack.length && !draftUndoAvailable);
    undoBtn.title = blocked
      ? 'Undo is paused while the scan card is open'
      : draftUndoAvailable
        ? 'Undo last point (Ctrl+Z)'
        : undoStack.length
          ? `Undo ${undoLabel()} (Ctrl+Z)`
          : 'Nothing to undo';
  }
  const redoBtn = document.getElementById('redoBtn') as HTMLButtonElement | null;
  if (redoBtn) {
    redoBtn.disabled = blocked || (!redoStack.length && !draftRedoAvailable);
    redoBtn.title = blocked
      ? 'Redo is paused while the scan card is open'
      : draftRedoAvailable
        ? 'Redo last point (Ctrl+Shift+Z)'
        : redoStack.length
          ? `Redo ${redoLabel()} (Ctrl+Shift+Z)`
          : 'Nothing to redo';
  }
}
