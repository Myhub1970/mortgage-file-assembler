// Income, down payment and large-deposit calculations.
//
// These are deterministic: no AI involved. They take the data Claude pulled
// from the documents and apply standard Canadian lending conventions. Every
// result carries the file and page it came from, so you can check it.
// Lender guidelines vary, so treat the results as a starting point to verify.

import { applicantKey } from './doctypes.js';

export const PERIODS_PER_YEAR = { weekly: 52, biweekly: 26, semi_monthly: 24, monthly: 12 };

export const INCOME_TYPES = {
  auto: 'Auto-detect',
  salaried: 'Salaried',
  hourly: 'Hourly',
  history: 'Variable (2-yr T4/NOA average)',
  self_employed: 'Self-employed (2-yr T1 average)',
};

/** Read a numeric field; falls back to parsing the printed value. */
export function amount(doc, name) {
  const f = doc?.field?.[name];
  if (!f) return null;
  if (typeof f.amount === 'number' && Number.isFinite(f.amount)) return f.amount;
  const m = String(f.value ?? '').replace(/[,\s$]/g, '').match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
}

export function text(doc, name) {
  const v = doc?.field?.[name]?.value;
  return v == null || v === '' ? null : String(v);
}

function src(doc, name) {
  const f = doc?.field?.[name];
  return { docId: doc.id, file: doc.newName || doc.fileName, page: f?.page ?? 1, field: name };
}

const byDateDesc = (getDate) => (a, b) => (getDate(b) || '').localeCompare(getDate(a) || '');
const docDate = (d) => d.period_end || d.document_date || '';

function normFreq(v) {
  if (!v) return null;
  const s = String(v).toLowerCase().replace(/[\s-]+/g, '_');
  if (s.includes('semi')) return 'semi_monthly';
  if (s.includes('bi')) return 'biweekly';
  if (s.includes('week')) return 'weekly';
  if (s.includes('month')) return 'monthly';
  return PERIODS_PER_YEAR[s] ? s : null;
}

/** Latest document per tax year, newest year first. */
function latestPerYear(docs) {
  const map = new Map();
  for (const d of docs) {
    if (!d.tax_year) continue;
    const prev = map.get(d.tax_year);
    if (!prev || docDate(d) > docDate(prev)) map.set(d.tax_year, d);
  }
  return [...map.entries()].sort((a, b) => b[0] - a[0]).map(([, d]) => d);
}

const money = (n) =>
  n == null ? '—' : n.toLocaleString('en-CA', { style: 'currency', currency: 'CAD', minimumFractionDigits: 2 });
export { money };

// ---------- Employment income methods ----------

function salaried(letters, stubs) {
  for (const l of letters) {
    const a = amount(l, 'annual_salary');
    if (a) return { annual: a, formula: 'Annual salary stated in employment letter', sources: [src(l, 'annual_salary')] };
  }
  for (const s of stubs) {
    const a = amount(s, 'annual_salary');
    if (a) return { annual: a, formula: 'Annual salary printed on pay stub', sources: [src(s, 'annual_salary')] };
  }
  for (const s of stubs) {
    const freq = normFreq(text(s, 'pay_frequency'));
    const base = amount(s, 'base_pay_this_period');
    const gross = amount(s, 'gross_pay_this_period');
    const per = base ?? gross;
    if (freq && per) {
      const n = PERIODS_PER_YEAR[freq];
      return {
        annual: per * n,
        formula: `${money(per)} ${base != null ? 'base' : 'gross'} pay × ${n} (${freq.replace('_', '-')})`,
        sources: [src(s, base != null ? 'base_pay_this_period' : 'gross_pay_this_period'), src(s, 'pay_frequency')],
        note: base == null ? 'Gross pay can include overtime or bonus; confirm base pay.' : undefined,
      };
    }
  }
  return null;
}

function hourly(letters, stubs) {
  let rate = null;
  let rateSrc = null;
  for (const d of [...letters, ...stubs]) {
    const r = amount(d, 'hourly_rate');
    if (r) {
      rate = r;
      rateSrc = src(d, 'hourly_rate');
      break;
    }
  }
  if (!rate) return null;
  for (const l of letters) {
    const h = amount(l, 'guaranteed_hours_per_week');
    if (h) {
      return {
        annual: rate * h * 52,
        formula: `${money(rate)}/hr × ${h} guaranteed hrs/wk × 52`,
        sources: [rateSrc, src(l, 'guaranteed_hours_per_week')],
      };
    }
  }
  for (const s of stubs) {
    const freq = normFreq(text(s, 'pay_frequency'));
    const hrs = amount(s, 'hours_this_period');
    if (freq && hrs) {
      const weeks = 52 / PERIODS_PER_YEAR[freq];
      const perWeek = hrs / weeks;
      return {
        annual: rate * perWeek * 52,
        formula: `${money(rate)}/hr × ${perWeek.toFixed(1)} hrs/wk (from ${hrs} hrs ${freq.replace('_', '-')}) × 52`,
        sources: [rateSrc, src(s, 'hours_this_period'), src(s, 'pay_frequency')],
        note: 'Hours are not guaranteed by a letter; most lenders also want a 2-year average.',
      };
    }
  }
  return null;
}

/** 2-year average of line 15000 (NOA) or T4 box 14. */
function history(noas, t4s) {
  const years = [];
  for (const n of latestPerYear(noas)) {
    const a = amount(n, 'line_15000_total_income');
    if (a != null) years.push({ year: n.tax_year, amount: a, source: src(n, 'line_15000_total_income'), from: 'NOA line 15000' });
  }
  if (years.length < 2) {
    // Group T4s by year (a person can have several employers).
    const byYear = new Map();
    for (const t of t4s) {
      const a = amount(t, 'box_14_employment_income');
      if (!t.tax_year || a == null) continue;
      const e = byYear.get(t.tax_year) || { year: t.tax_year, amount: 0, sources: [], from: 'T4 box 14' };
      e.amount += a;
      e.sources.push(src(t, 'box_14_employment_income'));
      byYear.set(t.tax_year, e);
    }
    for (const e of [...byYear.values()].sort((a, b) => b.year - a.year)) {
      if (!years.some((y) => y.year === e.year)) years.push({ ...e, source: e.sources[0] });
    }
    years.sort((a, b) => b.year - a.year);
  }
  if (!years.length) return null;
  const use = years.slice(0, 2);
  const avg = use.reduce((s, y) => s + y.amount, 0) / use.length;
  return {
    annual: avg,
    years: use,
    formula:
      use.length === 2
        ? `(${use.map((y) => `${y.year} ${y.from}: ${money(y.amount)}`).join(' + ')}) ÷ 2`
        : `${use[0].year} ${use[0].from}: ${money(use[0].amount)} (only one year on file)`,
    sources: use.flatMap((y) => y.sources || [y.source]),
    note: use.length < 2 ? 'Only one year available; a 2-year average needs both years.' : undefined,
  };
}

/** Self-employed: 2-year T1 average of line 15000 plus add-backs. */
function selfEmployed(t1s, noas, addBacks) {
  const years = [];
  for (const t of latestPerYear(t1s)) {
    const base = amount(t, 'line_15000_total_income');
    if (base == null) continue;
    const items = [];
    if (addBacks.cca) {
      const v = amount(t, 't2125_line_9936_cca');
      if (v) items.push({ label: 'CCA (T2125 9936)', amount: v, source: src(t, 't2125_line_9936_cca') });
    }
    if (addBacks.homeOffice) {
      const v = amount(t, 't2125_line_9945_business_use_of_home');
      if (v) items.push({ label: 'Business-use-of-home (T2125 9945)', amount: v, source: src(t, 't2125_line_9945_business_use_of_home') });
    }
    if (addBacks.rentalCca) {
      const v = amount(t, 't776_line_9936_cca');
      if (v) items.push({ label: 'Rental CCA (T776 9936)', amount: v, source: src(t, 't776_line_9936_cca') });
    }
    const total = base + items.reduce((s, i) => s + i.amount, 0);
    years.push({ year: t.tax_year, base, items, total, source: src(t, 'line_15000_total_income'), from: 'T1' });
  }
  // Fill a missing year from an NOA (no add-backs available there).
  for (const n of latestPerYear(noas)) {
    if (years.some((y) => y.year === n.tax_year)) continue;
    const base = amount(n, 'line_15000_total_income');
    if (base == null) continue;
    years.push({ year: n.tax_year, base, items: [], total: base, source: src(n, 'line_15000_total_income'), from: 'NOA' });
  }
  years.sort((a, b) => b.year - a.year);
  if (!years.length) return null;
  const use = years.slice(0, 2);
  const avg = use.reduce((s, y) => s + y.total, 0) / use.length;
  const declining = use.length === 2 && use[0].total < use[1].total;
  const qualifying = declining ? use[0].total : avg;
  const yearText = (y) =>
    `${y.year} ${y.from} line 15000 ${money(y.base)}` + y.items.map((i) => ` + ${i.label} ${money(i.amount)}`).join('');
  return {
    annual: qualifying,
    average: avg,
    declining,
    years: use,
    formula:
      use.length === 2
        ? declining
          ? `Income fell: most recent year used. ${yearText(use[0])} = ${money(use[0].total)} (2-yr avg would be ${money(avg)})`
          : `(${use.map((y) => `${yearText(y)} = ${money(y.total)}`).join('; ')}) ÷ 2`
        : `${yearText(use[0])} (only one year on file)`,
    sources: use.flatMap((y) => [y.source, ...y.items.map((i) => i.source)]),
    note: use.length < 2 ? 'Self-employed files normally need 2 years of T1s and NOAs.' : undefined,
  };
}

/** Rental: gross rents from the latest T1, times the add-back percentage. */
function rental(t1s, pct) {
  for (const t of latestPerYear(t1s)) {
    const gross = amount(t, 'line_12599_gross_rental_income');
    if (gross) {
      return {
        annual: gross * (pct / 100),
        formula: `${t.tax_year} T1 gross rents (line 12599) ${money(gross)} × ${pct}% add-back`,
        sources: [src(t, 'line_12599_gross_rental_income')],
        note: 'Some lenders use rental offset instead of add-back; check the lender policy.',
      };
    }
  }
  return null;
}

function detectType(m, docs) {
  const t1Business = docs.some((d) => d.doc_type === 'T1' && (amount(d, 'line_13500_net_business_income') || 0) > 0);
  if (t1Business && m.self_employed) return 'self_employed';
  const hasEmploymentDocs = docs.some((d) => d.doc_type === 'PAY_STUB' || d.doc_type === 'EMPLOYMENT_LETTER');
  if (hasEmploymentDocs) {
    if (m.salaried && /salary/i.test(m.salaried.formula)) return 'salaried';
    if (m.hourly) return 'hourly';
    if (m.salaried) return 'salaried';
  }
  if (m.self_employed && docs.some((d) => d.doc_type === 'T1')) return 'self_employed';
  if (m.history) return 'history';
  return null;
}

/**
 * Income for every applicant found in the documents.
 * @param {object[]} docs  analysed documents
 * @param {object} opts    { overrides: {applicantKey: type}, rentalPct, addBacks }
 */
export function computeIncome(docs, opts = {}) {
  const { overrides = {}, rentalPct = 50, addBacks = { cca: true, homeOffice: true, rentalCca: false } } = opts;
  const groups = new Map();
  for (const d of docs) {
    if (!d.doc_type || d.doc_type === 'BANK_STATEMENT' || d.doc_type === 'OTHER') continue;
    const key = applicantKey(d.applicant_name);
    if (!groups.has(key)) groups.set(key, { key, name: d.applicant_name || 'Unknown applicant', docs: [] });
    groups.get(key).docs.push(d);
  }
  const results = [];
  for (const g of groups.values()) {
    const of = (t) => g.docs.filter((d) => d.doc_type === t);
    const letters = of('EMPLOYMENT_LETTER').sort(byDateDesc(docDate));
    const stubs = of('PAY_STUB').sort(byDateDesc(docDate));
    const methods = {
      salaried: salaried(letters, stubs),
      hourly: hourly(letters, stubs),
      history: history(of('NOA'), of('T4')),
      self_employed: selfEmployed(of('T1'), of('NOA'), addBacks),
    };
    const detected = detectType(methods, g.docs);
    const chosenType = overrides[g.key] && overrides[g.key] !== 'auto' ? overrides[g.key] : detected;
    const employment = chosenType ? methods[chosenType] : null;
    const rent = rental(of('T1'), rentalPct);
    const employer =
      text(letters[0], 'employer_name') || text(stubs[0], 'employer_name') || text(of('T4')[0], 'employer_name') || null;
    results.push({
      key: g.key,
      name: g.name,
      employer,
      position: text(letters[0], 'position'),
      status: text(letters[0], 'employment_status'),
      startDate: text(letters[0], 'start_date'),
      detectedType: detected,
      type: chosenType,
      methods,
      employment,
      rental: rent,
      total: (employment?.annual || 0) + (rent?.annual || 0),
      docs: g.docs,
    });
  }
  return results.sort((a, b) => b.total - a.total);
}

// ---------- Down payment ----------

/**
 * Minimum down payment in Canada (insured mortgages, rules from Dec 15, 2024):
 * 5% of the first $500,000, 10% of the portion from $500,000 to $1.5M,
 * and 20% of the full price at $1.5M or more.
 */
export function minimumDownPayment(price) {
  if (!price || price <= 0) return null;
  if (price >= 1_500_000) return price * 0.2;
  if (price <= 500_000) return price * 0.05;
  return 25_000 + (price - 500_000) * 0.1;
}

const DAY = 86_400_000;
const toTime = (s) => (s ? Date.parse(`${s.slice(0, 10)}T00:00:00Z`) : NaN);

/** Days of unbroken history ending at the latest statement date (gaps of up to 5 days are allowed). */
export function coverageDays(periods) {
  const iv = periods
    .map((p) => [toTime(p.start), toTime(p.end)])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e >= s)
    .sort((a, b) => b[1] - a[1]);
  if (!iv.length) return 0;
  let [start, end] = iv[0];
  for (const [s, e] of iv.slice(1)) {
    if (e >= start - 5 * DAY) start = Math.min(start, s);
  }
  return Math.round((end - start) / DAY) + 1;
}

export function computeDownPayment(docs, price) {
  const statements = docs.filter((d) => d.doc_type === 'BANK_STATEMENT');
  const accounts = new Map();
  for (const s of statements) {
    const inst = text(s, 'institution') || s.issuer || 'Unknown institution';
    const last4 = (text(s, 'account_last4') || '').replace(/\D/g, '').slice(-4);
    const key = `${inst.toLowerCase()}|${last4 || s.id}`;
    if (!accounts.has(key)) accounts.set(key, { key, institution: inst, last4, type: text(s, 'account_type'), statements: [] });
    accounts.get(key).statements.push(s);
  }
  const rows = [];
  for (const a of accounts.values()) {
    a.statements.sort(byDateDesc(docDate));
    const latest = a.statements[0];
    const balance = amount(latest, 'closing_balance');
    rows.push({
      ...a,
      holders: text(latest, 'account_holders'),
      balance,
      asOf: latest.period_end || latest.document_date,
      source: balance != null ? src(latest, 'closing_balance') : null,
      days: coverageDays(a.statements.map((s) => ({ start: s.period_start, end: s.period_end }))),
    });
  }
  const total = rows.reduce((s, r) => s + (r.balance || 0), 0);
  const minimum = minimumDownPayment(price);
  return {
    accounts: rows,
    total,
    price: price || null,
    minimum,
    closingCosts: price ? price * 0.015 : null,
    surplus: minimum != null ? total - minimum : null,
  };
}

// ---------- Large deposits ----------

const DEPOSIT_REASONS = {
  e_transfer: 'e-Transfer: identify the sender and the source of funds',
  cash: 'Cash deposit: written explanation and source needed',
  own_account_transfer: 'Transfer between own accounts: provide the source account statement',
  other: 'Unidentified deposit: explanation and supporting document needed',
  payroll: 'Payroll deposit larger than usual',
  government: 'Government deposit',
};

/** Deposits at or above the threshold that are not payroll or government payments. */
export function flagDeposits(docs, threshold = 1000) {
  const out = [];
  const seen = new Set();
  for (const d of docs) {
    if (d.doc_type !== 'BANK_STATEMENT') continue;
    const inst = text(d, 'institution') || d.issuer || '';
    const last4 = (text(d, 'account_last4') || '').replace(/\D/g, '').slice(-4);
    for (const dep of d.deposits || []) {
      if (!(dep.amount >= threshold)) continue;
      if (dep.category === 'payroll' || dep.category === 'government') continue;
      const key = `${inst}|${last4}|${dep.date}|${dep.amount}|${dep.description}`;
      if (seen.has(key)) continue; // overlapping statements
      seen.add(key);
      out.push({
        ...dep,
        account: [inst, last4 && `****${last4}`].filter(Boolean).join(' '),
        reason: DEPOSIT_REASONS[dep.category] || DEPOSIT_REASONS.other,
        source: { docId: d.id, file: d.newName || d.fileName, page: dep.page || 1 },
      });
    }
  }
  return out.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
}
