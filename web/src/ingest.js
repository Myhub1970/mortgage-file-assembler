// Read PDFs and images in the browser: page text, SIN positions, scanned-page images.
// Nothing here touches the network; pdf.js and its assets are served from this site.

import * as pdfjsLib from 'pdfjs-dist';
import { redactSins } from './redact.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;

const ASSETS = {
  cMapUrl: new URL('./cmaps/', import.meta.url).href,
  standardFontDataUrl: new URL('./standard_fonts/', import.meta.url).href,
  wasmUrl: new URL('./wasm/', import.meta.url).href,
};

const SCANNED_MIN_CHARS = 25; // fewer non-space characters than this = treat as a scanned page
const MAX_IMAGE_DIM = 1600;
export const MAX_SCANNED_PAGES = 40;

export class IngestError extends Error {}

const openTasks = new WeakMap();

/** Close a PDF opened with openPdf and free its worker. */
export async function closePdf(pdf) {
  if (!pdf) return;
  const task = openTasks.get(pdf);
  openTasks.delete(pdf);
  await task?.destroy();
}

/** Open a PDF with pdf.js. `askPassword(reason)` returns a password or null. */
export async function openPdf(bytes, askPassword) {
  const task = pdfjsLib.getDocument({ data: bytes.slice(), ...ASSETS });
  task.onPassword = (update, reason) => {
    const pw = askPassword ? askPassword(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD) : null;
    if (pw == null) task.destroy();
    else update(pw);
  };
  try {
    const pdf = await task.promise;
    openTasks.set(pdf, task);
    return pdf;
  } catch (err) {
    if (err?.name === 'PasswordException') throw new IngestError('Password-protected PDF: no password given.');
    throw new IngestError(`Could not read this PDF (${err?.message || err}).`);
  }
}

/**
 * Join pdf.js text items into page text, and remember which item each
 * character came from so SINs can be blacked out at the right spot.
 */
function pageText(items) {
  let text = '';
  const map = []; // [start, end, itemIndex]
  items.forEach((it, i) => {
    if (!('str' in it)) return;
    const start = text.length;
    text += it.str;
    map.push([start, text.length, i]);
    text += it.hasEOL ? '\n' : ' ';
  });
  return { text, map };
}

function canvasToJpeg(canvas, quality = 0.85) {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), 'image/jpeg', quality),
  );
}

async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Render a PDF page to a canvas. `boxes` (PDF user-space rectangles) are
 * painted solid black, which is how SINs are redacted in output files.
 */
export async function renderPage(page, { scale, maxDim, boxes = [] } = {}) {
  const base = page.getViewport({ scale: 1 });
  const s = scale ?? Math.min(2.5, (maxDim || MAX_IMAGE_DIM) / Math.max(base.width, base.height));
  const vp = page.getViewport({ scale: s });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
  ctx.fillStyle = '#000';
  for (const b of boxes) {
    const [x1, y1] = vp.convertToViewportPoint(b.x, b.y);
    const [x2, y2] = vp.convertToViewportPoint(b.x + b.w, b.y + b.h);
    const pad = 2 * s;
    ctx.fillRect(Math.min(x1, x2) - pad, Math.min(y1, y2) - pad, Math.abs(x2 - x1) + 2 * pad, Math.abs(y2 - y1) + 2 * pad);
  }
  return { canvas, width: base.width, height: base.height };
}

/** Bounding boxes (PDF user space) of the text items that hold a SIN. */
function sinBoxes(items, map, spans) {
  const boxes = [];
  for (const sp of spans) {
    for (const [start, end, idx] of map) {
      if (end <= sp.start || start >= sp.end) continue;
      const it = items[idx];
      const [a, b, , d, e, f] = it.transform;
      const h = it.height || Math.hypot(b, d) || 10;
      // Cover only the part of the item that holds the SIN when we can tell.
      const len = Math.max(1, it.str.length);
      const from = Math.max(0, sp.start - start) / len;
      const to = Math.min(len, sp.end - start) / len;
      const w = it.width || Math.abs(a) * len * 0.5;
      boxes.push({ x: e + w * from, y: f - h * 0.25, w: w * (to - from), h: h * 1.3 });
    }
  }
  return boxes;
}

/**
 * Ingest one File. Returns a doc object:
 * { kind, bytes, pageCount, pages: [{num, text, redactedText, sinCount, sinBoxes, scanned, imageB64}], sinCount, scannedCount }
 */
export async function ingestFile(file, { askPassword, onProgress } = {}) {
  const name = file.name.toLowerCase();
  const isPdf = file.type === 'application/pdf' || name.endsWith('.pdf');
  const isImage = /^image\/(jpeg|png|webp|gif)$/.test(file.type) || /\.(jpe?g|png|webp|gif)$/.test(name);
  if (/\.(heic|heif)$/.test(name)) throw new IngestError('HEIC photos are not supported. Export as JPG first.');
  if (!isPdf && !isImage) throw new IngestError('Unsupported file type. Use PDF, JPG or PNG.');

  const bytes = new Uint8Array(await file.arrayBuffer());

  if (isImage) {
    const bmp = await createImageBitmap(new Blob([bytes], { type: file.type || 'image/jpeg' }));
    const s = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * s);
    canvas.height = Math.round(bmp.height * s);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    // Re-encoding also drops photo metadata (EXIF, GPS location).
    const jpeg = await canvasToJpeg(canvas);
    return {
      kind: 'image',
      bytes,
      jpegBytes: new Uint8Array(await jpeg.arrayBuffer()),
      imageSize: { width: canvas.width, height: canvas.height },
      pageCount: 1,
      pages: [{ num: 1, text: '', redactedText: '', sinCount: 0, sinBoxes: [], scanned: true, imageB64: await blobToBase64(jpeg) }],
      sinCount: 0,
      scannedCount: 1,
    };
  }

  const pdf = await openPdf(bytes, askPassword);
  const pages = [];
  let sinCount = 0;
  let scannedCount = 0;
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      onProgress?.(n, pdf.numPages);
      const page = await pdf.getPage(n);
      const tc = await page.getTextContent();
      const { text, map } = pageText(tc.items);
      const r = redactSins(text);
      const scanned = text.replace(/\s/g, '').length < SCANNED_MIN_CHARS;
      const p = {
        num: n,
        text: r.text, // keep only the redacted text in memory
        redactedText: r.text,
        sinCount: r.count,
        sinBoxes: r.count ? sinBoxes(tc.items, map, r.spans) : [],
        scanned,
        imageB64: null,
      };
      if (scanned) {
        scannedCount++;
        if (scannedCount <= MAX_SCANNED_PAGES) {
          const { canvas } = await renderPage(page, { maxDim: MAX_IMAGE_DIM });
          p.imageB64 = await blobToBase64(await canvasToJpeg(canvas));
        }
      }
      sinCount += r.count;
      pages.push(p);
      page.cleanup();
    }
  } finally {
    await closePdf(pdf);
  }
  if (scannedCount > MAX_SCANNED_PAGES) {
    throw new IngestError(`More than ${MAX_SCANNED_PAGES} scanned pages. Split this file into smaller files.`);
  }
  return { kind: 'pdf', bytes, pageCount: pages.length, pages, sinCount, scannedCount };
}

export { pdfjsLib };
