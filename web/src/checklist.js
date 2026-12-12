// Missing-documents checklist, built from what is on file.
// Status values: ok | missing | stale | warn | manual

import { amount, text, money } from './calc.js';

const DAY = 86_400_000;
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/**
 * The two tax years a lender expects to see. Returns are due April 30 and most
 * NOAs have arrived by June, so from June 1 the latest year is last year.
 */
export function expectedTaxYears(today) {
  const d = new Date(`${today}T00:00:00Z`);
  const y = d.getUTCFullYear();
  const latest = d.getUTCMonth() >= 5 ? y - 1 : y - 2;
  return [latest, latest - 1];
}

function item(category, label, status, detail, who) {
  return { category, label, status, detail, applicant: who };
}

function newest(docs, dateField) {
  return [...docs].sort((a, b) => (text(b, dateField) || b.document_date || '').localeCompare(text(a, dateField) || a.document_date || ''))[0];
}

/**
 * @param {object[]} docs      analysed documents
 * @param {object[]} incomes   output of computeIncome
 * @param {object} dp          output of computeDownPayment
 * @param {object[]} deposits  output of flagDeposits
 * @param {string} today       YYYY-MM-DD
 */
export function buildChecklist(docs, incomes, dp, deposits, today) {
  const out = [];
  const years = expectedTaxYears(today);

  for (const inc of incomes) {
    const who = inc.name;
    const mine = inc.docs;
    const of = (t) => mine.filter((d) => d.doc_type === t);

    if (inc.type === 'salaried' || inc.type === 'hourly') {
      const stub = newest(of('PAY_STUB'), 'pay_date');
      if (!stub) out.push(item('Income', 'Recent pay stub', 'missing', 'No pay stub on file.', who));
      else {
        const date = text(stub, 'pay_date') || stub.document_date;
        const age = date ? daysBetween(date, today) : null;
        out.push(
          item(
            'Income',
            'Recent pay stub (within 30 days)',
            age == null ? 'warn' : age <= 30 ? 'ok' : 'stale',
            age == null ? 'Pay date not found on the stub.' : `Latest stub dated ${date} (${age} days old).`,
            who,
          ),
        );
      }
      const letter = newest(of('EMPLOYMENT_LETTER'), 'letter_date');
      if (!letter) out.push(item('Income', 'Employment letter', 'missing', 'No employment letter on file.', who));
      else {
        const date = text(letter, 'letter_date') || letter.document_date;
        const age = date ? daysBetween(date, today) : null;
        out.push(
          item(
            'Income',
            'Employment letter (within 30–60 days, per lender)',
            age == null ? 'warn' : age <= 60 ? 'ok' : 'stale',
            age == null ? 'Letter date not found.' : `Dated ${date} (${age} days old).`,
            who,
          ),
        );
        const status = text(letter, 'employment_status');
        if (status && /probation|contract|seasonal/i.test(status)) {
          out.push(item('Income', 'Employment status', 'warn', `Letter shows ${status.replace(/_/g, ' ')}; check lender policy.`, who));
        }
      }
      if (inc.type === 'hourly' && !of('EMPLOYMENT_LETTER').some((l) => amount(l, 'guaranteed_hours_per_week'))) {
        const have = years.filter((y) => mine.some((d) => (d.doc_type === 'T4' || d.doc_type === 'NOA') && d.tax_year === y));
        out.push(
          item(
            'Income',
            `T4s or NOAs for ${years.join(' and ')} (hours not guaranteed)`,
            have.length === 2 ? 'ok' : 'missing',
            have.length === 2 ? 'Both years on file.' : `On file: ${have.join(', ') || 'none'}.`,
            who,
          ),
        );
      }
    }

    if (inc.type === 'history') {
      for (const y of years) {
        const has = mine.some((d) => (d.doc_type === 'NOA' || d.doc_type === 'T4') && d.tax_year === y);
        out.push(item('Income', `${y} NOA or T4`, has ? 'ok' : 'missing', has ? 'On file.' : 'Not on file.', who));
      }
    }

    if (inc.type === 'self_employed') {
      for (const y of years) {
        const t1 = of('T1').some((d) => d.tax_year === y);
        out.push(item('Income', `${y} T1 General (with T2125)`, t1 ? 'ok' : 'missing', t1 ? 'On file.' : 'Not on file.', who));
        const noa = of('NOA').some((d) => d.tax_year === y);
        out.push(item('Income', `${y} Notice of Assessment`, noa ? 'ok' : 'missing', noa ? 'On file.' : 'Not on file.', who));
      }
      if (inc.employment?.declining) {
        out.push(item('Income', 'Declining income', 'warn', 'Business income fell year over year; explanation may be needed.', who));
      }
    }

    // Taxes owing: NOA balance or CRA statement of account.
    const owing = [];
    for (const d of [...of('NOA'), ...of('CRA_RECORD')]) {
      const b = amount(d, 'balance_owing');
      if (b && b > 0) owing.push(`${d.doc_type === 'NOA' ? `${d.tax_year} NOA` : 'CRA record'}: ${money(b)}`);
    }
    const hasSoa = of('CRA_RECORD').some((d) => /statement/i.test(text(d, 'record_kind') || ''));
    if (owing.length) {
      out.push(item('Income', 'Taxes owing to CRA', 'warn', `${owing.join('; ')}. Proof of payment needed.`, who));
    } else if (inc.type === 'self_employed') {
      out.push(
        item(
          'Income',
          'CRA Statement of Account (no taxes owing)',
          hasSoa ? 'ok' : 'missing',
          hasSoa ? 'On file, no balance owing found.' : 'Not on file.',
          who,
        ),
      );
    }

    for (const roe of of('ROE')) {
      out.push(
        item(
          'Income',
          'Record of Employment on file',
          'warn',
          `${text(roe, 'employer_name') || 'Employer'}: last day paid ${text(roe, 'last_day_paid') || '?'}, reason ${text(roe, 'reason_code') || '?'}. Explain the employment gap.`,
          who,
        ),
      );
    }

    if (inc.rental) {
      out.push(item('Income', 'Leases and mortgage statements for rental properties', 'manual', 'Rental income found on T1; confirm current leases.', who));
    }

    if (!inc.type) {
      out.push(item('Income', 'Income documents', 'missing', 'Could not work out an income type from the documents on file.', who));
    }
  }

  if (!incomes.length) {
    out.push(item('Income', 'Income documents', 'missing', 'No income documents found.', null));
  }

  // Down payment
  if (!dp.accounts.length) {
    out.push(item('Down payment', '90 days of statements for down payment funds', 'missing', 'No bank or investment statements on file.', null));
  } else {
    for (const a of dp.accounts) {
      const name = [a.institution, a.last4 && `****${a.last4}`].filter(Boolean).join(' ');
      out.push(
        item(
          'Down payment',
          `90-day history: ${name}`,
          a.days >= 89 ? 'ok' : 'stale',
          `${a.days} days of unbroken history on file${a.asOf ? `, ending ${a.asOf}` : ''}.`,
          a.holders || null,
        ),
      );
      if (a.asOf && daysBetween(a.asOf, today) > 30) {
        out.push(item('Down payment', `Up-to-date balance: ${name}`, 'stale', `Latest statement ends ${a.asOf}; lenders usually want one within 30 days.`, null));
      }
    }
  }
  if (dp.minimum != null && dp.surplus < 0) {
    out.push(item('Down payment', 'Sufficient down payment', 'warn', `Short by ${money(-dp.surplus)} for the minimum down payment (before closing costs).`, null));
  }
  if (deposits.length) {
    out.push(
      item('Down payment', 'Large deposits explained', 'warn', `${deposits.length} deposit(s) need a source explanation. See the Deposits tab.`, null),
    );
  }

  // Document quality
  const unknown = docs.filter((d) => d.doc_type === 'OTHER' || (d.confidence ?? 1) < 0.7);
  if (unknown.length) {
    out.push(item('Review', 'Unclassified or low-confidence documents', 'manual', unknown.map((d) => d.fileName).join(', '), null));
  }
  const scannedSin = docs.filter((d) => (d.sin_visible_on_pages || []).some((p) => d.pages?.[p - 1]?.scanned));
  if (scannedSin.length) {
    out.push(
      item(
        'Review',
        'SIN visible on scanned pages',
        'manual',
        `${scannedSin.map((d) => `${d.fileName} (p. ${d.sin_visible_on_pages.join(', ')})`).join('; ')}: black it out by hand before sending.`,
        null,
      ),
    );
  }
  return out;
}
