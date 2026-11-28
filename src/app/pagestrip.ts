// Page filmstrip: thumbnails along the bottom of the workspace with per-page
// calibration status. Thumbs render lazily in a background queue so a 100-page
// set doesn't stall the viewer.
//
// The strip used to rebuild every button on every state change (each emit):
// 28 data-URL images re-decoded on every zoom tick, and a render that was
// mid-flight kept losing its <img> to the next rebuild — on a phone the
// thumbnails never settled into view. Now the buttons are built once per
// document and later emits only flip the active/calibrated marks in place.

import { state, subscribe, emit, calibrationFor } from './state';
import { getPdfDoc } from './viewer';

let strip: HTMLElement;
let lastFileKey = '';
let builtKey = '';
const thumbs = new Map<number, string>(); // page -> dataURL
const failures = new Map<number, number>(); // page -> failed attempts this doc
let queue: number[] = [];
let running = false;

export function initPageStrip(el: HTMLElement): void {
  strip = el;
  strip.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-page]');
    if (!btn) return;
    const p = Number(btn.dataset.page);
    if (p >= 1 && p <= state.pageCount && p !== state.pageNum) {
      state.pageNum = p;
      emit(); // main's subscription re-renders the page
    }
  });
  subscribe(render);
  render();
}

function render(): void {
  if (!strip) return;
  const fileKey = `${state.fileName}:${state.pageCount}`;
  const newDoc = fileKey !== lastFileKey;
  if (newDoc) {
    lastFileKey = fileKey;
    builtKey = '';
    thumbs.clear();
    failures.clear();
    queue = [];
  }
  strip.classList.toggle('hidden', state.pageCount === 0);
  if (state.pageCount === 0) {
    strip.replaceChildren();
    return;
  }
  if (builtKey !== fileKey) {
    builtKey = fileKey;
    strip.replaceChildren();
    for (let p = 1; p <= state.pageCount; p++) {
      const btn = document.createElement('button');
      btn.className = 'page-thumb' + (p === state.pageNum ? ' active' : '');
      btn.dataset.page = String(p);
      const img = document.createElement('img');
      img.alt = `Page ${p}`;
      const existing = thumbs.get(p);
      if (existing) img.src = existing;
      else img.className = 'pending';
      const num = document.createElement('span');
      num.className = 'page-thumb-num';
      num.textContent = String(p);
      btn.appendChild(img);
      btn.appendChild(num);
      if (calibrationFor(p)) {
        const dot = document.createElement('i');
        dot.className = 'calib-dot';
        dot.title = 'Calibrated';
        btn.appendChild(dot);
      }
      strip.appendChild(btn);
    }
    // the page on screen first, so its preview appears at once; the rest
    // follow in order instead of making the user wait through pages 1..8
    queue = [state.pageNum, ...Array.from({ length: state.pageCount }, (_, i) => i + 1).filter((p) => p !== state.pageNum)];
  } else {
    // in place: which page is current, and which pages gained a calibration
    for (const btn of strip.querySelectorAll<HTMLElement>('.page-thumb')) {
      const p = Number(btn.dataset.page);
      btn.classList.toggle('active', p === state.pageNum);
      const hasDot = !!btn.querySelector('.calib-dot');
      if (!!calibrationFor(p) !== hasDot) {
        if (calibrationFor(p)) {
          const dot = document.createElement('i');
          dot.className = 'calib-dot';
          dot.title = 'Calibrated';
          btn.appendChild(dot);
        } else {
          btn.querySelector('.calib-dot')?.remove();
        }
      }
      const img = btn.querySelector<HTMLImageElement>('img');
      const existing = thumbs.get(p);
      if (img && existing && img.src !== existing) {
        img.src = existing;
        img.className = '';
      }
      if (img && !existing && !queue.includes(p) && (failures.get(p) ?? 0) < 2 && !img.src) queue.push(p);
    }
  }
  void drain();
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const doc = getPdfDoc();
    while (queue.length && doc) {
      const p = queue.shift()!;
      if (thumbs.has(p)) continue;
      try {
        const page = await doc.getPage(p);
        const vp1 = page.getViewport({ scale: 1 });
        const scale = 104 / vp1.width;
        const vp = page.getViewport({ scale });
        const cnv = document.createElement('canvas');
        cnv.width = Math.max(1, Math.round(vp.width));
        cnv.height = Math.max(1, Math.round(vp.height));
        const ctx = cnv.getContext('2d')!;
        await page.render({ canvas: cnv, canvasContext: ctx, viewport: vp }).promise;
        const url = cnv.toDataURL('image/jpeg', 0.72);
        thumbs.set(p, url);
        const img = strip.querySelector<HTMLImageElement>(`[data-page="${p}"] img`);
        if (img) {
          img.src = url;
          img.className = '';
        }
      } catch (err) {
        // one bad page used to kill the whole queue silently (and the page
        // never retried, because drain only runs on an emit): log it and
        // re-queue it for a later pass instead
        console.warn(`[pagestrip] thumbnail for page ${p} failed:`, err);
        const n = (failures.get(p) ?? 0) + 1;
        failures.set(p, n);
        if (n < 2) queue.push(p);
      }
    }
  } finally {
    running = false;
  }
}
