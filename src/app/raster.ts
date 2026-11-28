// Browser raster adapter: renders a page off-screen at an integer scale via
// pdf.js and returns it as the engine's RasterPage (pixels + coordinate
// transforms). Shared by both scan tiers so they always see identical pixels.

import type { PDFPageProxy } from 'pdfjs-dist';
import { getPdfDoc, type LayerConfig } from './viewer';
import type { RasterPage } from '../engine/ports';

/**
 * Largest canvas iOS Safari reliably hands a 2d context for: 4096 px on a
 * side, ~12 Mpx total. Above it getContext('2d') returns null and every
 * caller that renders at a fixed 3 px/pt (Magic Fill, Scan, OCR) dies with
 * a bare TypeError — on JCC A1.00 (2448×1584 pt) scale 3 is a 7344×4752,
 * 34.9 Mpx canvas, and the fill never runs at all. The engine reads its
 * px/pt from the raster itself, so a lower integer scale only costs
 * precision, never correctness.
 */
export const MAX_RASTER_SIDE = 4096;
export const MAX_RASTER_PX = 12_000_000;

/** Integer scale that fits the sheet in the safe canvas budget (≥ 1). */
export function safeRasterScale(wPt: number, hPt: number, wanted: number): number {
  const bySide = Math.floor(MAX_RASTER_SIDE / Math.max(1, wPt, hPt));
  const byArea = Math.floor(Math.sqrt(MAX_RASTER_PX / Math.max(1, wPt * hPt)));
  return Math.max(1, Math.min(wanted, bySide, byArea));
}

export async function renderRaster(pageNum: number, scale: number, layers?: LayerConfig): Promise<RasterPage> {
  const doc = getPdfDoc();
  if (!doc) throw new Error('open a drawing first');
  const page: PDFPageProxy = await doc.getPage(pageNum);
  const vp1 = page.getViewport({ scale: 1 });
  const eff = safeRasterScale(vp1.width, vp1.height, scale);
  const vp = page.getViewport({ scale: eff });
  const w = Math.max(1, Math.floor(vp.width));
  const h = Math.max(1, Math.floor(vp.height));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('this sheet is too large to render on this device');
  await page.render({ canvas, canvasContext: ctx, viewport: vp, ...(layers ? { optionalContentConfigPromise: Promise.resolve(layers) } : {}) }).promise;
  const img = ctx.getImageData(0, 0, w, h);
  return {
    width: w,
    height: h,
    scale: eff,
    data: img.data,
    toPdf: (x, y) => {
      const [px, py] = vp.convertToPdfPoint(x, y);
      return { x: px, y: py };
    },
    toRaster: (x, y) => {
      const [vx, vy] = vp.convertToViewportPoint(x, y);
      return { x: vx, y: vy };
    },
  };
}
