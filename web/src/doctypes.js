// Document types, the fields extracted from each, file naming and package order.

export const DOC_TYPES = {
  NOA: { label: 'Notice of Assessment', short: 'NOA', section: 'income', order: 40 },
  T4: { label: 'T4 slip', short: 'T4', section: 'income', order: 30 },
  T1: { label: 'T1 General', short: 'T1', section: 'income', order: 50 },
  PAY_STUB: { label: 'Pay stub', short: 'PAY-STUB', section: 'income', order: 20 },
  EMPLOYMENT_LETTER: { label: 'Employment letter', short: 'EMPLOYMENT-LETTER', section: 'income', order: 10 },
  ROE: { label: 'Record of Employment', short: 'ROE', section: 'income', order: 70 },
  CRA_RECORD: { label: 'CRA record', short: 'CRA', section: 'income', order: 60 },
  BANK_STATEMENT: { label: 'Bank / investment statement', short: 'BANK-STATEMENT', section: 'down_payment', order: 80 },
  OTHER: { label: 'Other / unknown', short: 'OTHER', section: 'other', order: 99 },
};

export const DOC_TYPE_KEYS = Object.keys(DOC_TYPES);

export const SECTIONS = [
  { key: 'income', label: 'Income documents' },
  { key: 'down_payment', label: 'Down payment documents' },
  { key: 'other', label: 'Other documents' },
];

// The field names Claude should use for each type. Calculations read these names.
export const FIELD_GUIDE = {
  NOA: [
    'line_15000_total_income',
    'line_23600_net_income',
    'line_26000_taxable_income',
    'balance_owing (amount owing after this assessment; 0 if none)',
    'refund_amount',
    'assessment_date (YYYY-MM-DD)',
  ],
  T4: [
    'employer_name',
    'box_14_employment_income',
    'box_22_income_tax_deducted',
    'box_10_province',
  ],
  T1: [
    'line_10100_employment_income',
    'line_12599_gross_rental_income',
    'line_12600_net_rental_income',
    'line_13499_gross_business_income',
    'line_13500_net_business_income',
    'line_15000_total_income',
    'line_23600_net_income',
    't2125_line_9936_cca (business capital cost allowance)',
    't2125_line_9945_business_use_of_home',
    't776_line_9936_cca (rental capital cost allowance)',
    'business_name',
  ],
  PAY_STUB: [
    'employer_name',
    'pay_date (YYYY-MM-DD)',
    'pay_frequency (one of: weekly, biweekly, semi_monthly, monthly)',
    'hourly_rate',
    'hours_this_period',
    'base_pay_this_period (regular earnings only, no overtime or bonus)',
    'gross_pay_this_period',
    'ytd_gross',
    'annual_salary (only if printed on the stub)',
  ],
  EMPLOYMENT_LETTER: [
    'employer_name',
    'letter_date (YYYY-MM-DD)',
    'position',
    'start_date (YYYY-MM-DD)',
    'employment_status (one of: permanent_full_time, permanent_part_time, contract, probation, seasonal)',
    'annual_salary',
    'hourly_rate',
    'guaranteed_hours_per_week',
    'bonus_or_commission (annual amount if stated)',
  ],
  ROE: [
    'employer_name',
    'first_day_worked (YYYY-MM-DD)',
    'last_day_paid (YYYY-MM-DD)',
    'reason_code (block 16 code and meaning)',
    'total_insurable_earnings',
    'total_insurable_hours',
  ],
  CRA_RECORD: [
    'record_kind (statement_of_account, income_tax_summary, t1_option_c, instalment_reminder, other)',
    'balance_owing',
    'line_15000_total_income',
    'as_of_date (YYYY-MM-DD)',
  ],
  BANK_STATEMENT: [
    'institution',
    'account_type (chequing, savings, tfsa, rrsp, fhsa, non_registered, other)',
    'account_last4 (LAST FOUR DIGITS ONLY)',
    'account_holders',
    'opening_balance',
    'closing_balance',
  ],
  OTHER: ['any key figures, named in snake_case'],
};

/** "Smith, John A." / "John Smith" -> "SMITH-J" for file names. */
export function nameTag(applicant) {
  if (!applicant) return 'UNKNOWN';
  let last;
  let first;
  if (applicant.includes(',')) {
    [last, first] = applicant.split(',').map((s) => s.trim());
  } else {
    const parts = applicant.trim().split(/\s+/);
    last = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    first = parts.length > 1 ? parts[0] : '';
  }
  const clean = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z]/g, '').toUpperCase();
  const l = clean(last) || 'UNKNOWN';
  const f = clean(first).slice(0, 1);
  return f ? `${l}-${f}` : l;
}

/** Canonical key used to group documents by person. */
export function applicantKey(applicant) {
  return nameTag(applicant);
}

function slug(s, max = 24) {
  return (s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, 'AND')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toUpperCase()
    .slice(0, max)
    .replace(/-+$/g, '');
}

/** Pick the date-ish prefix that makes a file sort sensibly. */
export function datePrefix(doc) {
  const d = doc.period_end || doc.document_date;
  if (['NOA', 'T4', 'T1'].includes(doc.doc_type) && doc.tax_year) return String(doc.tax_year);
  if (doc.doc_type === 'BANK_STATEMENT' && d) return d.slice(0, 7);
  if (d) return d.slice(0, 10);
  if (doc.tax_year) return String(doc.tax_year);
  return 'UNDATED';
}

/**
 * Build a new file name such as 2025_NOA_SMITH-J.pdf or
 * 2026-11_BANK-STATEMENT_SMITH-J_TD-1234.pdf.
 */
export function suggestFileName(doc, ext = 'pdf') {
  const t = DOC_TYPES[doc.doc_type] || DOC_TYPES.OTHER;
  const parts = [datePrefix(doc), t.short, nameTag(doc.applicant_name)];
  if (doc.doc_type === 'BANK_STATEMENT') {
    const inst = slug(doc.field?.institution?.value || doc.issuer, 12);
    const last4 = (doc.field?.account_last4?.value || '').replace(/\D/g, '').slice(-4);
    const tag = [inst, last4].filter(Boolean).join('-');
    if (tag) parts.push(tag);
  } else if (['PAY_STUB', 'T4', 'EMPLOYMENT_LETTER', 'ROE'].includes(doc.doc_type)) {
    const emp = slug(doc.field?.employer_name?.value || doc.issuer, 16);
    if (emp) parts.push(emp);
  } else if (doc.doc_type === 'OTHER' && doc.short_description) {
    parts.push(slug(doc.short_description, 24));
  }
  return `${parts.join('_')}.${ext}`;
}

/** Give every document a unique name: add -2, -3 ... to repeats. */
export function dedupeNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const key = n.toLowerCase();
    const c = (seen.get(key) || 0) + 1;
    seen.set(key, c);
    if (c === 1) return n;
    const dot = n.lastIndexOf('.');
    return `${n.slice(0, dot)}-${c}${n.slice(dot)}`;
  });
}

/** Sort documents into compliance-package order. */
export function packageOrder(docs) {
  const sectionIdx = Object.fromEntries(SECTIONS.map((s, i) => [s.key, i]));
  const sortDate = (d) => d.period_end || d.document_date || (d.tax_year ? `${d.tax_year}-12-31` : '');
  return [...docs].sort((a, b) => {
    const ta = DOC_TYPES[a.doc_type] || DOC_TYPES.OTHER;
    const tb = DOC_TYPES[b.doc_type] || DOC_TYPES.OTHER;
    return (
      sectionIdx[ta.section] - sectionIdx[tb.section] ||
      nameTag(a.applicant_name).localeCompare(nameTag(b.applicant_name)) ||
      ta.order - tb.order ||
      sortDate(b).localeCompare(sortDate(a)) // newest first
    );
  });
}
