import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeIncome, computeDownPayment, flagDeposits, minimumDownPayment, coverageDays } from '../src/calc.js';
import { buildChecklist, expectedTaxYears } from '../src/checklist.js';
import { suggestFileName, dedupeNames, nameTag, packageOrder } from '../src/doctypes.js';
import { buildSummary } from '../src/summary.js';

let id = 1;
function doc(doc_type, fields, extra = {}) {
  const field = {};
  for (const [name, amount] of Object.entries(fields)) {
    field[name] = { name, label: name, value: String(amount), amount: typeof amount === 'number' ? amount : null, page: 1 };
  }
  return { id: id++, fileName: `${doc_type}.pdf`, newName: `${doc_type}.pdf`, status: 'done', doc_type, field, fields: Object.values(field), pages: [{}], deposits: [], ...extra };
}

test('minimum down payment (Dec 2024 rules)', () => {
  assert.equal(minimumDownPayment(400_000), 20_000);
  assert.equal(minimumDownPayment(500_000), 25_000);
  assert.equal(minimumDownPayment(800_000), 55_000);
  assert.equal(minimumDownPayment(1_499_999), 25_000 + 999_999 * 0.1);
  assert.equal(minimumDownPayment(1_500_000), 300_000);
  assert.equal(minimumDownPayment(0), null);
});

test('salaried from employment letter beats pay stub', () => {
  const docs = [
    doc('EMPLOYMENT_LETTER', { annual_salary: 85000, employer_name: 'Acme' }, { applicant_name: 'SMITH, John', document_date: '2026-11-20' }),
    doc('PAY_STUB', { base_pay_this_period: 3000, pay_frequency: 'biweekly' }, { applicant_name: 'SMITH, John', document_date: '2026-11-28' }),
  ];
  const [inc] = computeIncome(docs);
  assert.equal(inc.type, 'salaried');
  assert.equal(inc.total, 85000);
  assert.equal(inc.methods.salaried.formula, 'Annual salary stated in employment letter');
});

test('salaried from pay stub base pay x periods', () => {
  const docs = [doc('PAY_STUB', { base_pay_this_period: 3000, pay_frequency: 'Bi-Weekly' }, { applicant_name: 'SMITH, John' })];
  assert.equal(computeIncome(docs)[0].total, 78000);
});

test('hourly uses guaranteed hours', () => {
  const docs = [
    doc('EMPLOYMENT_LETTER', { hourly_rate: 25, guaranteed_hours_per_week: 37.5 }, { applicant_name: 'LEE, Ann' }),
    doc('PAY_STUB', { hourly_rate: 25, hours_this_period: 75, pay_frequency: 'biweekly', base_pay_this_period: 1875 }, { applicant_name: 'LEE, Ann' }),
  ];
  const [inc] = computeIncome(docs);
  assert.equal(inc.type, 'hourly');
  assert.equal(inc.total, 25 * 37.5 * 52);
});

test('self-employed: 2-yr avg with add-backs, and declining uses latest', () => {
  const up = [
    doc('T1', { line_15000_total_income: 60000, line_13500_net_business_income: 55000, t2125_line_9936_cca: 4000 }, { applicant_name: 'DOE, Jane', tax_year: 2024 }),
    doc('T1', { line_15000_total_income: 70000, line_13500_net_business_income: 65000, t2125_line_9945_business_use_of_home: 2000 }, { applicant_name: 'DOE, Jane', tax_year: 2025 }),
  ];
  const [inc] = computeIncome(up);
  assert.equal(inc.type, 'self_employed');
  assert.equal(inc.total, (64000 + 72000) / 2);
  assert.equal(inc.employment.declining, false);

  const down = [
    doc('T1', { line_15000_total_income: 90000, line_13500_net_business_income: 80000 }, { applicant_name: 'DOE, Jane', tax_year: 2024 }),
    doc('T1', { line_15000_total_income: 70000, line_13500_net_business_income: 60000 }, { applicant_name: 'DOE, Jane', tax_year: 2025 }),
  ];
  const [d] = computeIncome(down);
  assert.equal(d.employment.declining, true);
  assert.equal(d.total, 70000);
});

test('rental add-back and history average', () => {
  const docs = [
    doc('NOA', { line_15000_total_income: 50000 }, { applicant_name: 'KIM, Bo', tax_year: 2025 }),
    doc('NOA', { line_15000_total_income: 40000 }, { applicant_name: 'KIM, Bo', tax_year: 2024 }),
    doc('T1', { line_15000_total_income: 50000, line_12599_gross_rental_income: 24000 }, { applicant_name: 'KIM, Bo', tax_year: 2025 }),
  ];
  const [inc] = computeIncome(docs, { rentalPct: 50 });
  assert.equal(inc.methods.history.annual, 45000);
  assert.equal(inc.rental.annual, 12000);
});

test('down payment: latest balance per account and 90-day coverage', () => {
  const mk = (start, end, bal) =>
    doc('BANK_STATEMENT', { institution: 'TD', account_last4: '1234', closing_balance: bal }, { period_start: start, period_end: end });
  const docs = [mk('2026-09-01', '2026-09-30', 10000), mk('2026-10-01', '2026-10-31', 15000), mk('2026-11-01', '2026-11-30', 20000)];
  const dp = computeDownPayment(docs, 400000);
  assert.equal(dp.accounts.length, 1);
  assert.equal(dp.total, 20000);
  assert.equal(dp.accounts[0].days, 91);
  assert.equal(dp.surplus, 0);
  assert.equal(coverageDays([{ start: '2026-01-01', end: '2026-01-31' }, { start: '2026-03-01', end: '2026-03-31' }]), 31);
});

test('deposit flags skip payroll and duplicates', () => {
  const deps = [
    { date: '2026-11-03', description: 'ACME PAYROLL', amount: 3000, category: 'payroll', page: 1 },
    { date: '2026-11-05', description: 'E-TRANSFER FROM MOM', amount: 5000, category: 'e_transfer', page: 2 },
    { date: '2026-11-07', description: 'CASH DEP', amount: 500, category: 'cash', page: 2 },
  ];
  const a = doc('BANK_STATEMENT', { institution: 'TD', account_last4: '1234' }, { deposits: deps });
  const b = doc('BANK_STATEMENT', { institution: 'TD', account_last4: '1234' }, { deposits: deps });
  const flagged = flagDeposits([a, b], 1000);
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].amount, 5000);
  assert.match(flagged[0].reason, /e-Transfer/);
});

test('expected tax years', () => {
  assert.deepEqual(expectedTaxYears('2026-12-12'), [2025, 2024]);
  assert.deepEqual(expectedTaxYears('2026-03-01'), [2024, 2023]);
});

test('checklist flags missing self-employed documents and taxes owing', () => {
  const docs = [
    doc('T1', { line_15000_total_income: 70000, line_13500_net_business_income: 60000 }, { applicant_name: 'DOE, Jane', tax_year: 2025 }),
    doc('NOA', { line_15000_total_income: 70000, balance_owing: 1200 }, { applicant_name: 'DOE, Jane', tax_year: 2025 }),
  ];
  const incomes = computeIncome(docs);
  const dp = computeDownPayment(docs, 0);
  const list = buildChecklist(docs, incomes, dp, [], '2026-12-12');
  const find = (label) => list.find((c) => c.label.includes(label));
  assert.equal(find('2024 T1').status, 'missing');
  assert.equal(find('2025 T1').status, 'ok');
  assert.equal(find('Taxes owing').status, 'warn');
  assert.equal(find('90 days').status, 'missing');
  const summary = buildSummary({ docs, incomes, dp, deposits: [], checklist: list, today: '2026-12-12', threshold: 1000 });
  assert.match(summary, /APPLICANT 1: DOE, Jane/);
  assert.match(summary, /\[MISSING\] 2024 T1/);
});

test('file naming', () => {
  assert.equal(nameTag('SMITH, John A.'), 'SMITH-J');
  assert.equal(nameTag('Marie-Ève Côté'), 'COTE-M');
  const noa = { doc_type: 'NOA', tax_year: 2025, applicant_name: 'SMITH, John', field: {} };
  assert.equal(suggestFileName(noa), '2025_NOA_SMITH-J.pdf');
  const bank = { doc_type: 'BANK_STATEMENT', period_end: '2026-11-30', applicant_name: 'SMITH, John', field: { institution: { value: 'TD Canada Trust' }, account_last4: { value: '****1234' } } };
  assert.equal(suggestFileName(bank), '2026-11_BANK-STATEMENT_SMITH-J_TD-CANADA-TR-1234.pdf');
  assert.deepEqual(dedupeNames(['a.pdf', 'A.pdf', 'b.pdf']), ['a.pdf', 'A-2.pdf', 'b.pdf']);
});

test('package order: income before down payment, newest first', () => {
  const docs = [
    { doc_type: 'BANK_STATEMENT', applicant_name: 'A, B', period_end: '2026-11-30' },
    { doc_type: 'NOA', applicant_name: 'A, B', tax_year: 2024 },
    { doc_type: 'NOA', applicant_name: 'A, B', tax_year: 2025 },
    { doc_type: 'EMPLOYMENT_LETTER', applicant_name: 'A, B' },
  ];
  assert.deepEqual(packageOrder(docs).map((d) => `${d.doc_type}${d.tax_year || ''}`), ['EMPLOYMENT_LETTER', 'NOA2025', 'NOA2024', 'BANK_STATEMENT']);
});
