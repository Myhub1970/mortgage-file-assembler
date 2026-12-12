// Plain-text application summary to copy into lender software.

import { DOC_TYPES } from './doctypes.js';
import { money, INCOME_TYPES, text } from './calc.js';

const ref = (s) => (s ? `${s.file} p.${s.page}` : '');
const refs = (list) => [...new Set((list || []).filter(Boolean).map(ref))].join('; ');
const STATUS = { ok: 'OK', missing: 'MISSING', stale: 'OUT OF DATE', warn: 'CHECK', manual: 'REVIEW' };

export function buildSummary({ docs, incomes, dp, deposits, checklist, today, threshold }) {
  const L = [];
  L.push(`MORTGAGE FILE SUMMARY - prepared ${today}`);
  L.push('AI-assisted. Verify every figure against the source page before submitting.');
  L.push('');

  incomes.forEach((inc, i) => {
    L.push(`APPLICANT ${i + 1}: ${inc.name}`);
    if (inc.employer) L.push(`  Employer:            ${inc.employer}`);
    if (inc.position) L.push(`  Position:            ${inc.position}`);
    if (inc.status) L.push(`  Employment status:   ${inc.status.replace(/_/g, ' ')}`);
    if (inc.startDate) L.push(`  Start date:          ${inc.startDate}`);
    L.push(`  Income type:         ${inc.type ? INCOME_TYPES[inc.type] : 'Not determined'}`);
    if (inc.employment) {
      L.push(`  Qualifying income:   ${money(inc.employment.annual)} / year`);
      L.push(`    Basis: ${inc.employment.formula}`);
      L.push(`    Source: ${refs(inc.employment.sources)}`);
      if (inc.employment.note) L.push(`    Note: ${inc.employment.note}`);
    }
    if (inc.rental) {
      L.push(`  Rental income:       ${money(inc.rental.annual)} / year`);
      L.push(`    Basis: ${inc.rental.formula}`);
      L.push(`    Source: ${refs(inc.rental.sources)}`);
    }
    const hist = inc.methods.history;
    if (hist?.years?.length) {
      L.push(`  Income history:      ${hist.years.map((y) => `${y.year}: ${money(y.amount)} (${y.from})`).join('  |  ')}`);
    }
    L.push(`  TOTAL QUALIFYING:    ${money(inc.total)} / year`);
    L.push('');
  });
  if (incomes.length > 1) {
    L.push(`COMBINED QUALIFYING INCOME: ${money(incomes.reduce((s, i) => s + i.total, 0))} / year`);
    L.push('');
  }

  L.push('DOWN PAYMENT / ASSETS');
  if (!dp.accounts.length) L.push('  No statements on file.');
  for (const a of dp.accounts) {
    const name = [a.institution, a.type, a.last4 && `****${a.last4}`].filter(Boolean).join(' ');
    L.push(`  ${name}: ${money(a.balance)} as of ${a.asOf || '?'} (${a.days} days history) [${ref(a.source)}]`);
  }
  L.push(`  Total available:     ${money(dp.total)}`);
  if (dp.price) {
    L.push(`  Purchase price:      ${money(dp.price)}`);
    L.push(`  Minimum down pmt:    ${money(dp.minimum)}`);
    L.push(`  Closing costs (1.5%):${money(dp.closingCosts)}`);
    L.push(`  ${dp.surplus >= 0 ? 'Surplus' : 'SHORTFALL'} vs minimum: ${money(Math.abs(dp.surplus))}`);
  }
  L.push('');

  L.push(`DEPOSITS NEEDING EXPLANATION (${money(threshold)} or more, not payroll or government)`);
  if (!deposits.length) L.push('  None found.');
  for (const d of deposits) {
    L.push(`  ${d.date}  ${money(d.amount)}  ${d.description}  [${d.account}; ${ref(d.source)}]`);
  }
  L.push('');

  const open = checklist.filter((c) => c.status !== 'ok');
  L.push('OUTSTANDING ITEMS');
  if (!open.length) L.push('  None.');
  for (const c of open) {
    L.push(`  [${STATUS[c.status]}] ${c.label}${c.applicant ? ` (${c.applicant})` : ''}: ${c.detail}`);
  }
  L.push('');

  L.push('DOCUMENTS ON FILE');
  docs.forEach((d, i) => {
    const t = DOC_TYPES[d.doc_type]?.label || 'Unknown';
    const when = d.tax_year || d.period_end || d.document_date || '';
    const issuer = d.issuer || text(d, 'employer_name') || text(d, 'institution') || '';
    L.push(`  ${i + 1}. ${d.newName || d.fileName}: ${t}${when ? `, ${when}` : ''}${issuer ? `, ${issuer}` : ''}`);
  });
  return L.join('\n');
}
