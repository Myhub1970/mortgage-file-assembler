// User interface. All client data stays in this tab's memory and is gone
// when the tab is closed or "Clear all documents" is pressed.

import { ingestFile, openPdf, closePdf, renderPage, IngestError } from './ingest.js';
import { makeClient, analyzeDocument, estimateCost, MODELS, DEFAULT_MODEL, ExtractionError } from './claude.js';
import { DOC_TYPES, DOC_TYPE_KEYS, suggestFileName, dedupeNames, packageOrder } from './doctypes.js';
import { computeIncome, computeDownPayment, flagDeposits, money, INCOME_TYPES } from './calc.js';
import { buildChecklist } from './checklist.js';
import { buildSummary } from './summary.js';
import { buildCompliancePdf, buildZip } from './assemble.js';
import { redactSins, scrubDeep } from './redact.js';

const $ = (id) => document.getElementById(id);
const CONCURRENCY = 3;

const state = { docs: [], overrides: {}, cost: 0, busy: false, tab: 'docs', derived: null };
let nextId = 1;

// ---------- tiny DOM helper (text is always set as text, never as HTML) ----------
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return e;
}
const pill = (cls, text) => el('span', { class: `pill ${cls}` }, text);

// ---------- settings ----------
const SETTINGS_KEY = 'mfa.settings';
const KEY_KEY = 'mfa.apiKey';

function loadSettings() {
  const sel = $('model');
  for (const [id, m] of Object.entries(MODELS)) sel.append(el('option', { value: id }, m.label));
  let s = {};
  try {
    s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
  } catch {}
  sel.value = MODELS[s.model] ? s.model : DEFAULT_MODEL;
  if (s.threshold != null) $('threshold').value = s.threshold;
  if (s.rentalPct != null) $('rentalPct').value = s.rentalPct;
  for (const id of ['abCca', 'abHome', 'abRentalCca', 'sendImages', 'redactOut']) if (s[id] != null) $(id).checked = s[id];
  const remembered = localStorage.getItem(KEY_KEY);
  $('apiKey').value = remembered || sessionStorage.getItem(KEY_KEY) || '';
  $('rememberKey').checked = !!remembered;
}

function saveSettings() {
  const s = settings();
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      model: s.model, threshold: s.threshold, rentalPct: s.rentalPct,
      abCca: s.addBacks.cca, abHome: s.addBacks.homeOffice, abRentalCca: s.addBacks.rentalCca,
      sendImages: s.sendImages, redactOut: s.redact,
    }),
  );
  const key = $('apiKey').value.trim();
  sessionStorage.setItem(KEY_KEY, key);
  if ($('rememberKey').checked && key) localStorage.setItem(KEY_KEY, key);
  else localStorage.removeItem(KEY_KEY);
}

function settings() {
  const num = (id, d) => {
    const v = parseFloat($(id).value);
    return Number.isFinite(v) ? v : d;
  };
  return {
    apiKey: $('apiKey').value.trim(),
    model: $('model').value,
    price: num('price', 0),
    threshold: num('threshold', 1000),
    rentalPct: num('rentalPct', 50),
    addBacks: { cca: $('abCca').checked, homeOffice: $('abHome').checked, rentalCca: $('abRentalCca').checked },
    sendImages: $('sendImages').checked,
    redact: $('redactOut').checked,
  };
}

// ---------- adding files ----------
const ACCEPT = /\.(pdf|jpe?g|png|webp|gif|heic|heif)$/i;

function addFiles(files) {
  let added = 0;
  for (const f of files) {
    if (f.name.startsWith('.') || !ACCEPT.test(f.name)) continue;
    if (state.docs.some((d) => d.fileName === f.name && d.file.size === f.size)) continue;
    const ext = (f.name.match(/\.([a-z0-9]+)$/i)?.[1] || 'pdf').toLowerCase();
    state.docs.push({
      id: nextId++,
      file: f,
      fileName: f.name,
      safeFileName: redactSins(f.name).text,
      ext: ext === 'jpeg' ? 'jpg' : ext,
      status: 'queued',
    });
    added++;
  }
  if (!added && files.length) notify('No new PDF or image files found.', true);
  refresh();
}

async function readEntries(entry, out) {
  if (entry.isFile) {
    out.push(await new Promise((res, rej) => entry.file(res, rej)));
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    let batch;
    do {
      batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      for (const e of batch) await readEntries(e, out);
    } while (batch.length);
  }
}

function setupDrop() {
  const zone = $('dropZone');
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    const items = [...(e.dataTransfer.items || [])];
    const entries = items.map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
    if (entries.length) {
      const files = [];
      for (const en of entries) await readEntries(en, files);
      addFiles(files);
    } else addFiles([...e.dataTransfer.files]);
  });
  $('fileInput').addEventListener('change', (e) => {
    addFiles([...e.target.files]);
    e.target.value = '';
  });
  $('folderInput').addEventListener('change', (e) => {
    addFiles([...e.target.files]);
    e.target.value = '';
  });
}

// ---------- processing ----------
function notify(msg, isError = false) {
  const n = $('notice');
  n.hidden = !msg;
  n.textContent = msg || '';
  n.classList.toggle('error', isError);
}

function applyExtraction(doc, data) {
  const clampPage = (p) => Math.min(Math.max(1, Number(p) || 1), doc.pages.length);
  Object.assign(doc, {
    doc_type: DOC_TYPE_KEYS.includes(data.doc_type) ? data.doc_type : 'OTHER',
    confidence: data.confidence,
    applicant_name: data.applicant_name,
    other_names: data.other_names,
    tax_year: data.tax_year,
    document_date: data.document_date,
    period_start: data.period_start,
    period_end: data.period_end,
    issuer: data.issuer,
    short_description: data.short_description,
    fields: data.fields.map((f) => ({ ...f, page: clampPage(f.page) })),
    deposits: data.deposits.map((d) => ({ ...d, page: clampPage(d.page) })),
    sin_visible_on_pages: data.sin_visible_on_pages.filter((p) => p >= 1 && p <= doc.pages.length),
    concerns: data.concerns,
  });
  doc.field = {};
  for (const f of doc.fields) if (!doc.field[f.name]) doc.field[f.name] = f;
}

async function processOne(doc, client, s) {
  try {
    if (!doc.pages) {
      doc.status = 'reading';
      refresh();
      const ing = await ingestFile(doc.file, {
        askPassword: (wrong) => {
          const pw = window.prompt(`${wrong ? 'Wrong password. ' : ''}"${doc.fileName}" is password-protected. Enter its password:`);
          if (pw != null) doc.password = pw;
          return pw;
        },
      });
      Object.assign(doc, ing);
    }
    if (doc.scannedCount && !s.sendImages && doc.scannedCount === doc.pages.length) {
      throw new ExtractionError('Every page is a scanned image and sending images is turned off in Privacy settings.');
    }
    doc.status = 'analyzing';
    refresh();
    const { data, usage, model, sinsInOutput } = await analyzeDocument(client, doc, { model: s.model, sendImages: s.sendImages });
    applyExtraction(doc, data);
    doc.sinsInOutput = sinsInOutput;
    doc.usage = usage;
    doc.servedBy = model;
    state.cost += estimateCost(usage, s.model);
    doc.status = 'done';
    doc.error = null;
  } catch (err) {
    doc.status = 'error';
    doc.error = err instanceof IngestError || err instanceof ExtractionError ? err.message : `Unexpected error: ${err?.message || err}`;
    console.error(err);
  }
  refresh();
}

async function processAll() {
  const s = settings();
  if (!s.apiKey) {
    notify('Enter your Claude API key in Settings first.', true);
    $('apiKey').focus();
    return;
  }
  saveSettings();
  const queue = state.docs.filter((d) => d.status === 'queued' || d.status === 'error');
  if (!queue.length) return;
  state.busy = true;
  notify(`Processing ${queue.length} file(s)…`);
  refresh();
  const client = makeClient(s.apiKey);
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) await processOne(queue.shift(), client, s);
  });
  await Promise.all(workers);
  state.busy = false;
  const errors = state.docs.filter((d) => d.status === 'error').length;
  notify(errors ? `${errors} file(s) could not be processed. See the Documents tab.` : 'Done. Review each document, then download the package.', errors > 0);
  refresh();
}

// ---------- derived data ----------
function derive() {
  const s = settings();
  const done = state.docs.filter((d) => d.status === 'done');
  const names = dedupeNames(done.map((d) => d.customName || suggestFileName(d, d.kind === 'image' ? d.ext : 'pdf')));
  done.forEach((d, i) => (d.newName = names[i]));
  const ordered = packageOrder(done);
  const incomes = computeIncome(ordered, { overrides: state.overrides, rentalPct: s.rentalPct, addBacks: s.addBacks });
  const dp = computeDownPayment(ordered, s.price);
  const deposits = flagDeposits(ordered, s.threshold);
  const today = new Date().toLocaleDateString('en-CA');
  const checklist = buildChecklist(ordered, incomes, dp, deposits, today);
  const summary = buildSummary({ docs: ordered, incomes, dp, deposits, checklist, today, threshold: s.threshold });
  state.derived = { ordered, incomes, dp, deposits, checklist, summary, today };
  return state.derived;
}

// ---------- rendering ----------
const STATUS_LABEL = { queued: 'Queued', reading: 'Reading…', analyzing: 'Analyzing…', done: 'Done', error: 'Error' };
const STATUS_CLASS = { queued: 'idle', reading: 'info', analyzing: 'info', done: 'ok', error: 'error' };

function srcLink(source) {
  if (!source) return '';
  return el('button', { class: 'linkish', type: 'button', title: 'Show this page', onclick: () => preview(source.docId, source.page) }, `p.${source.page}`);
}
function srcLinks(sources) {
  const seen = new Set();
  const out = [];
  for (const s of sources || []) {
    if (!s) continue;
    const k = `${s.docId}:${s.page}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(el('span', {}, `${s.file} `, srcLink(s), ' '));
  }
  return out;
}

function renderDocs() {
  const p = $('panel-docs');
  p.replaceChildren();
  if (!state.docs.length) return;
  const tbody = el('tbody');
  for (const d of state.docs) {
    const done = d.status === 'done';
    const typeSel = el(
      'select',
      { disabled: !done, onchange: (e) => { d.doc_type = e.target.value; d.customName = null; refresh(); } },
      DOC_TYPE_KEYS.map((k) => el('option', { value: k, selected: d.doc_type === k }, DOC_TYPES[k].label)),
    );
    const nameIn = el('input', {
      type: 'text', class: 'name', value: d.newName || '', disabled: !done, 'aria-label': 'New file name',
      onchange: (e) => { d.customName = e.target.value.trim() || null; refresh(); },
    });
    const applicantIn = el('input', {
      type: 'text', value: d.applicant_name || '', disabled: !done, 'aria-label': 'Applicant',
      onchange: (e) => { d.applicant_name = scrubDeep(e.target.value).value; d.customName = null; refresh(); },
    });
    const flags = [];
    if (d.sinCount) flags.push(pill('ok', `${d.sinCount} SIN redacted`));
    if (d.sin_visible_on_pages?.length) flags.push(pill('warn', `SIN on scan p.${d.sin_visible_on_pages.join(',')}`));
    if (d.scannedCount) flags.push(pill('info', `${d.scannedCount} scanned pg`));
    if (done && (d.confidence ?? 1) < 0.7) flags.push(pill('warn', 'Low confidence'));
    if (d.concerns?.length) flags.push(pill('warn', `${d.concerns.length} concern(s)`));

    tbody.append(
      el('tr', {},
        el('td', {}, pill(STATUS_CLASS[d.status], STATUS_LABEL[d.status]), d.error ? el('div', { class: 'note' }, d.error) : null),
        el('td', {}, done ? nameIn : el('span', { class: 'muted' }, '—'), el('div', { class: 'orig' }, `from ${d.fileName}`)),
        el('td', {}, done ? typeSel : '—'),
        el('td', {}, done ? applicantIn : '—'),
        el('td', {}, d.tax_year || d.period_end || d.document_date || ''),
        el('td', {}, flags),
        el('td', {}, el('button', { class: 'btn btn-ghost btn-small', type: 'button', onclick: () => removeDoc(d.id) }, 'Remove')),
      ),
    );
    if (done) {
      tbody.append(
        el('tr', { class: 'details' },
          el('td', { colspan: 7 },
            el('details', {},
              el('summary', {}, `${d.short_description || 'Details'} · ${d.fields.length} fields · ${d.pages.length} page(s)`),
              d.concerns?.length ? el('ul', {}, d.concerns.map((c) => el('li', { class: 'note' }, c))) : null,
              el('table', { class: 'fields' },
                el('thead', {}, el('tr', {}, el('th', {}, 'Field'), el('th', {}, 'Value'), el('th', {}, 'Source'))),
                el('tbody', {}, d.fields.map((f) =>
                  el('tr', {}, el('td', {}, f.label || f.name), el('td', {}, f.value), el('td', {}, srcLink({ docId: d.id, page: f.page }))),
                )),
              ),
              d.deposits?.length ? el('p', { class: 'muted' }, `${d.deposits.length} deposits listed (see Deposits tab for flagged ones).`) : null,
            ),
          ),
        ),
      );
    }
  }
  p.append(
    el('table', { class: 'docs-table' },
      el('thead', {}, el('tr', {}, ['Status', 'New name', 'Type', 'Applicant', 'Year / date', 'Flags', ''].map((h) => el('th', {}, h)))),
      tbody,
    ),
  );
}

function renderIncome({ incomes }) {
  const p = $('panel-income');
  p.replaceChildren();
  if (!incomes.length) {
    p.append(el('p', { class: 'empty' }, 'No income documents processed yet.'));
    return;
  }
  const LABEL = { salaried: 'Salaried', hourly: 'Hourly', history: '2-yr T4/NOA average', self_employed: 'Self-employed (T1)' };
  for (const inc of incomes) {
    const sel = el(
      'select',
      { onchange: (e) => { state.overrides[inc.key] = e.target.value; refresh(); } },
      Object.entries(INCOME_TYPES).map(([k, v]) =>
        el('option', { value: k, selected: (state.overrides[inc.key] || 'auto') === k }, k === 'auto' ? `Auto (${inc.detectedType ? LABEL[inc.detectedType] : 'none'})` : v),
      ),
    );
    const rows = Object.entries(inc.methods).map(([k, m]) =>
      el('tr', { class: `method ${inc.type === k ? 'chosen' : ''}` },
        el('td', {}, LABEL[k], inc.type === k ? ' ✓' : ''),
        el('td', { class: 'num' }, m ? money(m.annual) : '—'),
        el('td', {}, m ? [el('div', { class: 'formula' }, m.formula), m.note ? el('div', { class: 'note' }, m.note) : null] : el('span', { class: 'muted' }, 'Not enough data')),
        el('td', {}, m ? srcLinks(m.sources) : ''),
      ),
    );
    if (inc.rental) {
      rows.push(
        el('tr', { class: 'method chosen' },
          el('td', {}, 'Rental ✓'),
          el('td', { class: 'num' }, money(inc.rental.annual)),
          el('td', {}, el('div', { class: 'formula' }, inc.rental.formula), el('div', { class: 'note' }, inc.rental.note)),
          el('td', {}, srcLinks(inc.rental.sources)),
        ),
      );
    }
    p.append(
      el('div', { class: 'card' },
        el('h3', {}, inc.name, sel),
        el('div', { class: 'sub' }, [inc.employer, inc.position, inc.status?.replace(/_/g, ' '), inc.startDate && `since ${inc.startDate}`].filter(Boolean).join(' · ') || ' '),
        el('table', {},
          el('thead', {}, el('tr', {}, el('th', {}, 'Method'), el('th', { class: 'num' }, 'Annual'), el('th', {}, 'How'), el('th', {}, 'Source'))),
          el('tbody', {}, rows),
        ),
        el('div', { class: 'total' }, `Qualifying income: ${money(inc.total)} / year`),
      ),
    );
  }
  if (incomes.length > 1) {
    p.append(el('div', { class: 'total' }, `Combined: ${money(incomes.reduce((s, i) => s + i.total, 0))} / year`));
  }
  p.append(el('p', { class: 'muted' }, 'Rules: salaried uses the stated salary, or base pay × pay periods; hourly uses rate × hours × 52; self-employed uses the 2-year average of line 15000 plus add-backs, or the latest year if income fell. Lender policies differ. Check before submitting.'));
}

function renderDp({ dp }) {
  const p = $('panel-dp');
  p.replaceChildren();
  const stat = (label, value, cls = '') => el('div', { class: `stat ${cls}` }, el('div', { class: 'label' }, label), el('div', { class: 'big' }, value));
  p.append(
    el('div', { class: 'grid' },
      stat('Total available', money(dp.total)),
      stat('Purchase price', dp.price ? money(dp.price) : 'Enter in Settings'),
      stat('Minimum down payment', dp.minimum != null ? money(dp.minimum) : '—'),
      stat(dp.surplus == null ? 'Surplus / shortfall' : dp.surplus >= 0 ? 'Surplus' : 'Shortfall', dp.surplus == null ? '—' : money(Math.abs(dp.surplus)), dp.surplus == null ? '' : dp.surplus >= 0 ? 'good' : 'bad'),
      stat('Closing costs (1.5%)', dp.closingCosts != null ? money(dp.closingCosts) : '—'),
    ),
  );
  if (!dp.accounts.length) {
    p.append(el('p', { class: 'empty' }, 'No bank or investment statements processed yet.'));
    return;
  }
  p.append(
    el('table', {},
      el('thead', {}, el('tr', {}, ['Account', 'Holders', 'Balance', 'As of', 'History', 'Source'].map((h, i) => el('th', { class: i === 2 ? 'num' : '' }, h)))),
      el('tbody', {}, dp.accounts.map((a) =>
        el('tr', {},
          el('td', {}, [a.institution, a.type, a.last4 && `****${a.last4}`].filter(Boolean).join(' · ')),
          el('td', {}, a.holders || ''),
          el('td', { class: 'num' }, money(a.balance)),
          el('td', {}, a.asOf || ''),
          el('td', {}, pill(a.days >= 89 ? 'ok' : 'stale', `${a.days} days`)),
          el('td', {}, a.source ? srcLinks([a.source]) : ''),
        ),
      )),
    ),
  );
  p.append(el('p', { class: 'muted' }, 'Minimum down payment for insured mortgages: 5% of the first $500,000, 10% of the part from $500,000 to $1.5M, and 20% at $1.5M or more. Balances are the latest closing balance on each account.'));
}

function renderDeposits({ deposits }) {
  const p = $('panel-deposits');
  p.replaceChildren();
  const s = settings();
  p.append(el('p', { class: 'muted' }, `Deposits of ${money(s.threshold)} or more that are not payroll or government payments. Change the amount in Settings.`));
  if (!deposits.length) {
    p.append(el('p', { class: 'empty' }, 'No deposits flagged.'));
    return;
  }
  p.append(
    el('table', {},
      el('thead', {}, el('tr', {}, ['Date', 'Amount', 'Description', 'Account', 'Why', 'Source'].map((h, i) => el('th', { class: i === 1 ? 'num' : '' }, h)))),
      el('tbody', {}, deposits.map((d) =>
        el('tr', {},
          el('td', {}, d.date),
          el('td', { class: 'num' }, money(d.amount)),
          el('td', {}, d.description),
          el('td', {}, d.account),
          el('td', {}, d.reason),
          el('td', {}, srcLinks([d.source])),
        ),
      )),
    ),
  );
}

function renderChecklist({ checklist }) {
  const p = $('panel-checklist');
  p.replaceChildren();
  const LABEL = { ok: 'OK', missing: 'Missing', stale: 'Out of date', warn: 'Check', manual: 'Review' };
  if (!checklist.length) {
    p.append(el('p', { class: 'empty' }, 'Nothing to check yet.'));
    return;
  }
  const order = { missing: 0, stale: 1, warn: 2, manual: 3, ok: 4 };
  const sorted = [...checklist].sort((a, b) => order[a.status] - order[b.status]);
  p.append(
    el('table', {},
      el('thead', {}, el('tr', {}, ['Status', 'Item', 'Applicant', 'Detail'].map((h) => el('th', {}, h)))),
      el('tbody', {}, sorted.map((c) =>
        el('tr', {}, el('td', {}, pill(c.status, LABEL[c.status])), el('td', {}, `${c.category}: ${c.label}`), el('td', {}, c.applicant || ''), el('td', {}, c.detail)),
      )),
    ),
  );
}

function renderSummary({ summary }) {
  const p = $('panel-summary');
  p.replaceChildren();
  const btn = el('button', {
    class: 'btn', type: 'button',
    onclick: async () => {
      await navigator.clipboard.writeText(summary);
      btn.textContent = 'Copied ✓';
      setTimeout(() => (btn.textContent = 'Copy summary'), 1500);
    },
  }, 'Copy summary');
  p.append(el('div', { class: 'row-actions' }, btn, el('span', { class: 'muted' }, 'Paste into Filogix Expert, Velocity or your notes.')), el('pre', { class: 'summary' }, summary));
}

function refresh() {
  const has = state.docs.length > 0;
  const done = state.docs.filter((d) => d.status === 'done').length;
  $('toolbar').hidden = !has;
  $('tabs').hidden = !has;
  $('downloads').hidden = !done;
  const pending = state.docs.filter((d) => d.status === 'queued' || d.status === 'error').length;
  $('fileCount').textContent = `${state.docs.length} file(s) · ${done} processed`;
  $('costInfo').textContent = state.cost ? `API cost so far ≈ US$${state.cost.toFixed(2)}` : '';
  $('processBtn').disabled = state.busy || !pending;
  $('processBtn').textContent = state.busy ? 'Processing…' : pending ? `Process ${pending} file(s)` : 'All processed';
  const d = derive();
  renderDocs();
  renderIncome(d);
  renderDp(d);
  renderDeposits(d);
  renderChecklist(d);
  renderSummary(d);
  for (const b of $('tabs').querySelectorAll('button')) b.setAttribute('aria-selected', String(b.dataset.tab === state.tab));
  for (const t of ['docs', 'income', 'dp', 'deposits', 'checklist', 'summary']) $(`panel-${t}`).hidden = !has || t !== state.tab;
}

function removeDoc(id) {
  state.docs = state.docs.filter((d) => d.id !== id);
  refresh();
}

// ---------- page preview (shows the redacted page) ----------
function preview(docId, pageNum) {
  showPreview(docId, pageNum).catch((err) => {
    console.error(err);
    notify(`Could not show the page: ${err?.message || err}`, true);
  });
}

async function showPreview(docId, pageNum) {
  const doc = state.docs.find((d) => d.id === docId);
  if (!doc) return;
  const dlg = $('preview');
  $('previewTitle').textContent = `${doc.newName || doc.fileName}, page ${pageNum}`;
  const canvas = $('previewCanvas');
  const img = $('previewImg');
  if (doc.kind === 'image') {
    canvas.hidden = true;
    img.hidden = false;
    if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
    const url = URL.createObjectURL(new Blob([doc.jpegBytes], { type: 'image/jpeg' }));
    img.dataset.url = url;
    img.src = url;
  } else {
    img.hidden = true;
    canvas.hidden = false;
    const pdf = await openPdf(doc.bytes, () => doc.password ?? null);
    try {
      const page = await pdf.getPage(pageNum);
      const { canvas: c } = await renderPage(page, { scale: 1.6, boxes: doc.pages[pageNum - 1]?.sinBoxes || [] });
      canvas.width = c.width;
      canvas.height = c.height;
      canvas.getContext('2d').drawImage(c, 0, 0);
    } finally {
      await closePdf(pdf);
    }
  }
  if (!dlg.open) dlg.showModal();
}

// ---------- downloads ----------
function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function fileTag() {
  const first = state.derived?.incomes?.[0]?.key || 'CLIENT';
  return `${first}_${state.derived?.today || ''}`;
}

function jsonExport() {
  const d = state.derived;
  const docs = d.ordered.map((x) => ({
    file: x.newName,
    original_file: x.fileName,
    doc_type: x.doc_type,
    confidence: x.confidence,
    applicant_name: x.applicant_name,
    other_names: x.other_names,
    tax_year: x.tax_year,
    document_date: x.document_date,
    period_start: x.period_start,
    period_end: x.period_end,
    issuer: x.issuer,
    short_description: x.short_description,
    pages: x.pages.length,
    sins_redacted: x.sinCount,
    fields: x.fields,
    deposits: x.deposits,
    concerns: x.concerns,
  }));
  const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k === 'docs' || k === 'docId' ? undefined : v)));
  return scrubDeep({
    prepared: d.today,
    note: 'AI-assisted extraction. Verify against source pages.',
    documents: docs,
    income: strip(d.incomes),
    down_payment: strip(d.dp),
    flagged_deposits: strip(d.deposits),
    checklist: d.checklist,
  }).value;
}

async function withBusy(btn, label, fn) {
  const old = btn.textContent;
  btn.disabled = true;
  try {
    await fn((i, n) => (btn.textContent = `${label} ${i}/${n}…`));
  } catch (err) {
    console.error(err);
    notify(`Could not build the file: ${err?.message || err}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

// ---------- wire up ----------
function init() {
  loadSettings();
  setupDrop();
  for (const id of ['model', 'threshold', 'rentalPct', 'abCca', 'abHome', 'abRentalCca', 'sendImages', 'redactOut', 'rememberKey', 'apiKey']) {
    $(id).addEventListener('change', () => {
      saveSettings();
      refresh();
    });
  }
  $('price').addEventListener('input', refresh);
  $('processBtn').addEventListener('click', processAll);
  $('clearAll').addEventListener('click', () => {
    if (state.docs.length && !confirm('Remove all documents and results from this page?')) return;
    state.docs = [];
    state.overrides = {};
    state.cost = 0;
    $('price').value = '';
    notify('');
    refresh();
  });
  $('tabs').addEventListener('click', (e) => {
    const t = e.target.closest('button')?.dataset.tab;
    if (!t) return;
    state.tab = t;
    refresh();
  });
  $('previewClose').addEventListener('click', () => $('preview').close());
  $('dlPdf').addEventListener('click', (e) =>
    withBusy(e.currentTarget, 'Building', async (prog) => {
      const bytes = await buildCompliancePdf(state.docs, state.derived.summary, { redact: settings().redact, onProgress: prog });
      download(bytes, `${fileTag()}_compliance-package.pdf`, 'application/pdf');
    }),
  );
  $('dlZip').addEventListener('click', (e) =>
    withBusy(e.currentTarget, 'Zipping', async (prog) => {
      const bytes = await buildZip(packageOrder(state.docs.filter((d) => d.status === 'done')), {
        summaryText: state.derived.summary, json: jsonExport(), redact: settings().redact, onProgress: prog,
      });
      download(bytes, `${fileTag()}_renamed-files.zip`, 'application/zip');
    }),
  );
  $('dlJson').addEventListener('click', () => download(JSON.stringify(jsonExport(), null, 2), `${fileTag()}_data.json`, 'application/json'));
  window.addEventListener('beforeunload', (e) => {
    if (state.docs.length) e.preventDefault();
  });
  refresh();
}

init();

// Exposed for automated tests only.
window.__mfa = { state, derive, preview: showPreview };
