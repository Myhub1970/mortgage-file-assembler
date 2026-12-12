// Build the ordered compliance PDF and the zip of renamed files, all in the browser.

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { zipSync, strToU8 } from 'fflate';
import { openPdf, closePdf, renderPage } from './ingest.js';
import { DOC_TYPES, SECTIONS, packageOrder } from './doctypes.js';

const LETTER = [612, 792];

// pdf-lib's standard fonts only cover WinAnsi characters.
function ascii(s) {
  return String(s ?? '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/×/g, 'x')
    .replace(/÷/g, '/')
    .replace(/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff]/g, '?');
}

function canvasToJpegBytes(canvas) {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      async (b) => (b ? resolve(new Uint8Array(await b.arrayBuffer())) : reject(new Error('encode failed'))),
      'image/jpeg',
      0.9,
    ),
  );
}

/**
 * Add one document's pages to `out`. Pages holding a SIN are rebuilt as an
 * image with the SIN blacked out (true redaction: no hidden text is left).
 * Returns the number of pages added.
 */
async function appendDoc(out, doc, { redact }) {
  if (doc.kind === 'image') {
    const img = await out.embedJpg(doc.jpegBytes);
    const [pw, ph] = img.width > img.height ? [LETTER[1], LETTER[0]] : LETTER;
    const s = Math.min((pw - 36) / img.width, (ph - 36) / img.height);
    const page = out.addPage([pw, ph]);
    page.drawImage(img, { x: (pw - img.width * s) / 2, y: (ph - img.height * s) / 2, width: img.width * s, height: img.height * s });
    return 1;
  }

  const needsRaster = (p) => redact && p.sinBoxes.length > 0;
  let src = null;
  try {
    src = await PDFDocument.load(doc.bytes, { updateMetadata: false });
  } catch {
    src = null; // encrypted or damaged: rasterize every page instead
  }
  const pdf = src && !doc.pages.some(needsRaster) ? null : await openPdf(doc.bytes, () => doc.password ?? null);
  try {
    for (const p of doc.pages) {
      if (src && !needsRaster(p)) {
        const [copied] = await out.copyPages(src, [p.num - 1]);
        out.addPage(copied);
      } else {
        const page = await pdf.getPage(p.num);
        const { canvas, width, height } = await renderPage(page, { scale: 2, boxes: redact ? p.sinBoxes : [] });
        const img = await out.embedJpg(await canvasToJpegBytes(canvas));
        out.addPage([width, height]).drawImage(img, { x: 0, y: 0, width, height });
        page.cleanup();
      }
    }
  } finally {
    await closePdf(pdf);
  }
  return doc.pages.length;
}

/** Bytes of a single document as its own PDF (used for the renamed-files zip). */
export async function docAsPdf(doc, { redact }) {
  const out = await PDFDocument.create();
  await appendDoc(out, doc, { redact });
  return out.save();
}

// ---------- Cover pages ----------

function wrap(font, text, size, width) {
  const lines = [];
  for (const raw of ascii(text).split('\n')) {
    if (!raw.trim()) {
      lines.push('');
      continue;
    }
    if (font.widthOfTextAtSize(raw, size) <= width) {
      lines.push(raw); // fits: keep the original spacing
      continue;
    }
    const indent = raw.match(/^\s*/)[0];
    let line = '';
    for (const word of raw.trim().split(/\s+/)) {
      const test = line ? `${line} ${word}` : indent + word;
      if (font.widthOfTextAtSize(test, size) > width && line) {
        lines.push(line);
        line = `${indent}    ${word}`;
      } else line = test;
    }
    lines.push(line);
  }
  return lines;
}

/** Lay out the cover; with draw=false it only counts pages. */
function layoutCover(out, fonts, blocks, draw) {
  const [W, H] = LETTER;
  const M = 48;
  let page = null;
  let y = 0;
  let count = 0;
  const newPage = () => {
    count++;
    y = H - M;
    if (draw) page = out.insertPage(count - 1, LETTER);
  };
  newPage();
  for (const b of blocks) {
    const font = b.bold ? fonts.bold : b.mono ? fonts.mono : fonts.regular;
    const size = b.size || 9;
    const lh = size * 1.35;
    for (const line of wrap(font, b.text, size, W - 2 * M - (b.right ? 40 : 0))) {
      if (y - lh < M) newPage();
      y -= lh;
      if (draw) {
        page.drawText(line, { x: M, y, size, font, color: b.color || rgb(0.07, 0.09, 0.15) });
      }
    }
    if (b.right && draw) {
      const t = ascii(b.right);
      page.drawText(t, { x: W - M - fonts.regular.widthOfTextAtSize(t, size), y, size, font: fonts.regular });
    }
    y -= b.after ?? 0;
  }
  return count;
}

function coverBlocks(summaryText, contents) {
  const blocks = [
    { text: 'Mortgage File - Compliance Package', size: 18, bold: true, after: 4 },
    { text: 'Prepared with AI assistance. Every figure must be checked against its source page.', size: 9, color: rgb(0.42, 0.45, 0.5), after: 10 },
    { text: 'CONTENTS', size: 11, bold: true, after: 2 },
  ];
  for (const c of contents) {
    if (c.section) blocks.push({ text: c.section, size: 9.5, bold: true, after: 1 });
    else blocks.push({ text: `   ${c.title}`, size: 9, right: c.page != null ? `p. ${c.page}` : '', after: 0 });
  }
  blocks.push({ text: ' ', after: 6 });
  blocks.push({ text: summaryText, size: 8, mono: true });
  return blocks;
}

/**
 * Build the full compliance PDF: cover with contents and summary, then every
 * document in package order with a small reference stamp on each page.
 */
export async function buildCompliancePdf(docs, summaryText, { redact = true, onProgress } = {}) {
  const ordered = packageOrder(docs.filter((d) => d.status === 'done'));
  const out = await PDFDocument.create();
  out.setTitle('Mortgage file - compliance package');
  out.setProducer('Mortgage File Assembler');
  out.setCreator('Mortgage File Assembler');
  const fonts = {
    regular: await out.embedFont(StandardFonts.Helvetica),
    bold: await out.embedFont(StandardFonts.HelveticaBold),
    mono: await out.embedFont(StandardFonts.Courier),
  };

  // 1. Document pages.
  const starts = [];
  for (let i = 0; i < ordered.length; i++) {
    onProgress?.(i + 1, ordered.length);
    starts.push(out.getPageCount());
    await appendDoc(out, ordered[i], { redact });
  }

  // 2. Contents.
  const contents = [];
  let lastSection = null;
  ordered.forEach((d, i) => {
    const section = (DOC_TYPES[d.doc_type] || DOC_TYPES.OTHER).section;
    if (section !== lastSection) {
      contents.push({ section: SECTIONS.find((s) => s.key === section).label });
      lastSection = section;
    }
    contents.push({ title: `${d.newName}  (${DOC_TYPES[d.doc_type]?.label || 'Other'})`, i });
  });

  // 3. Measure the cover, then draw it with the real page numbers.
  const measure = layoutCover(out, fonts, coverBlocks(summaryText, contents.map((c) => ({ ...c, page: 0 }))), false);
  const withPages = contents.map((c) => (c.section ? c : { ...c, page: starts[c.i] + measure + 1 }));
  layoutCover(out, fonts, coverBlocks(summaryText, withPages), true);

  // 4. Stamp each document page: "File name - page x of y | package page n".
  const total = out.getPageCount();
  ordered.forEach((d, i) => {
    for (let k = 0; k < d.pages.length; k++) {
      const pageIdx = measure + starts[i] + k;
      const page = out.getPage(pageIdx);
      const label = ascii(`${d.newName}  p.${k + 1}/${d.pages.length}   |   package p.${pageIdx + 1}/${total}`);
      const { width } = page.getSize();
      const size = 6.5;
      const w = fonts.regular.widthOfTextAtSize(label, size);
      page.drawRectangle({ x: width - w - 14, y: 4, width: w + 8, height: 11, color: rgb(1, 1, 1), opacity: 0.85 });
      page.drawText(label, { x: width - w - 10, y: 7, size, font: fonts.regular, color: rgb(0.3, 0.3, 0.3) });
    }
  });
  return out.save();
}

/** Zip of renamed files + extraction.json + summary.txt. */
export async function buildZip(docs, { summaryText, json, redact, onProgress }) {
  const files = {};
  const done = docs.filter((d) => d.status === 'done');
  for (let i = 0; i < done.length; i++) {
    const d = done[i];
    onProgress?.(i + 1, done.length);
    let bytes;
    if (d.kind === 'image') bytes = d.bytes;
    else if (redact && d.pages.some((p) => p.sinBoxes.length)) bytes = await docAsPdf(d, { redact: true });
    else bytes = d.bytes;
    files[`renamed/${d.newName}`] = [bytes, { level: 0 }];
  }
  files['extraction.json'] = strToU8(JSON.stringify(json, null, 2));
  files['summary.txt'] = strToU8(summaryText);
  return zipSync(files);
}
