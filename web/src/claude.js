// Claude API: classify one document and extract its data.
// Called straight from the browser with the user's own API key. Only
// SIN-redacted page text (and, if allowed, scanned page images) is sent.

import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import * as z from 'zod/v4';
import { DOC_TYPE_KEYS, DOC_TYPES, FIELD_GUIDE } from './doctypes.js';
import { scrubDeep } from './redact.js';

export const MODELS = {
  'claude-opus-5-5': { label: 'Claude Opus 5.5 (most accurate)', input: 4, output: 20 },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5 (faster, cheaper)', input: 2, output: 10 },
  'claude-haiku-5-5': { label: 'Claude Haiku 5.5 (cheapest)', input: 0.1, output: 0.5 },
};
export const DEFAULT_MODEL = 'claude-opus-5-5';

const Field = z.object({
  name: z.string().describe('snake_case field name from the list for this document type'),
  label: z.string().describe('Short human label, e.g. "Line 15000 total income"'),
  value: z.string().describe('Value exactly as printed'),
  amount: z.number().nullable().describe('Numeric value for money/hours/rates, no $ or commas; null if not a number'),
  page: z.number().int().describe('Page number from the "=== PAGE n" marker where the value appears'),
});

const Deposit = z.object({
  date: z.string().describe('YYYY-MM-DD'),
  description: z.string(),
  amount: z.number(),
  category: z.enum(['payroll', 'government', 'own_account_transfer', 'e_transfer', 'cash', 'other']),
  page: z.number().int(),
});

export const Extraction = z.object({
  doc_type: z.enum(DOC_TYPE_KEYS),
  confidence: z.number().describe('0 to 1'),
  applicant_name: z.string().describe('Main person the document is about, as "LAST, First Middle"; empty if none'),
  other_names: z.array(z.string()).describe('Other people named (co-holders, spouse), as "LAST, First"'),
  tax_year: z.number().int().nullable(),
  document_date: z.string().nullable().describe('YYYY-MM-DD: date issued, pay date or letter date'),
  period_start: z.string().nullable().describe('YYYY-MM-DD, for statements and pay stubs'),
  period_end: z.string().nullable().describe('YYYY-MM-DD, for statements and pay stubs'),
  issuer: z.string().describe('Employer, bank, or "CRA"'),
  short_description: z.string().describe('One line, e.g. "2025 NOA, line 15000 $84,210"'),
  fields: z.array(Field),
  deposits: z.array(Deposit).describe('Bank statements only: every credit/deposit. Empty for other types.'),
  sin_visible_on_pages: z.array(z.number().int()).describe('Page numbers where an unredacted SIN is visible. Never write the SIN itself.'),
  concerns: z.array(z.string()).describe('Underwriting or document-quality concerns'),
});

const fieldGuide = Object.entries(FIELD_GUIDE)
  .map(([t, f]) => `${t} (${DOC_TYPES[t].label}):\n${f.map((x) => `  - ${x}`).join('\n')}`)
  .join('\n');

export const SYSTEM_PROMPT = `You prepare Canadian residential mortgage files for a licensed mortgage broker in Alberta and Ontario. You receive one client document at a time: its pages as text (from the PDF text layer) or as scanned images. Each page starts with a "=== PAGE n" marker.

Your job: classify the document, then extract its key data with the page each value came from.

Document types:
- NOA: CRA Notice of Assessment or Reassessment.
- T4: T4 Statement of Remuneration Paid (one slip or a set).
- T1: T1 General income tax return, including attached schedules such as T2125 (business) and T776 (rental).
- PAY_STUB: pay stub / earnings statement.
- EMPLOYMENT_LETTER: letter of employment / job letter from an employer.
- ROE: Record of Employment.
- CRA_RECORD: other CRA records, such as a Statement of Account, Income Tax Return Summary, T1 Option C printout or instalment reminder.
- BANK_STATEMENT: bank or investment account statement (chequing, savings, TFSA, RRSP, FHSA, brokerage).
- OTHER: anything else (ID, purchase agreement, gift letter, MLS listing, and so on). Describe it in short_description.

Fields: use these names, so the broker's calculations can find them. Include only the fields that are actually in the document; never guess or work out a value that isn't printed. For a T1, include the T2125/T776 lines when those schedules are attached. For OTHER, name the key figures yourself in snake_case.
${fieldGuide}

Rules:
- Copy values exactly as printed into "value". Put money, hours and rates as plain numbers in "amount" (no $ or commas; negative for losses). Dates: YYYY-MM-DD.
- "page" is the n from the "=== PAGE n" marker of the page where you read the value.
- Privacy: never output a Social Insurance Number, not even in part. SINs in the text are already replaced with [SIN REDACTED]. If you can see a SIN on a scanned image, list that page in sin_visible_on_pages and do not write the number anywhere. For account numbers, output only the last 4 digits. Leave out dates of birth.
- Bank statements: list every deposit or credit in "deposits", with category: payroll (employer pay), government (CRA, CCB, EI, CPP/OAS, GST credit), own_account_transfer (from the client's own other account), e_transfer (Interac e-Transfer from another person), cash (cash or branch deposit), other (anything else, including cheques). Use the transaction date.
- tax_year: the tax year for NOA, T4, T1 and CRA tax records.
- applicant_name: the taxpayer, employee or first account holder, as "LAST, First Middle".
- confidence: how sure you are of doc_type (0 to 1).
- concerns: anything an underwriter would care about, for example: balance owing to CRA, a reassessment, NSF or overdraft charges, payments to payday lenders, unexplained recurring payments, probation or contract employment, the name differs from other documents, pages missing or out of order, signs of alteration, or illegible areas. Leave it empty if there are none.`;

export function makeClient(apiKey) {
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 3 });
}

/**
 * Build the message content for one document.
 * @param {object} doc  ingested doc: { fileName, pages: [{num, redactedText, scanned, imageB64}] }
 */
export function buildContent(doc, { sendImages }) {
  const content = [{ type: 'text', text: `File: ${doc.safeFileName}\nPages: ${doc.pages.length}` }];
  for (const p of doc.pages) {
    if (p.scanned && p.imageB64 && sendImages) {
      content.push({ type: 'text', text: `=== PAGE ${p.num} (scanned image) ===` });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: p.imageB64 } });
    } else if (p.scanned) {
      content.push({ type: 'text', text: `=== PAGE ${p.num} (scanned image, not sent for privacy) ===` });
    } else {
      content.push({ type: 'text', text: `=== PAGE ${p.num} (text) ===\n${p.redactedText}` });
    }
  }
  content.push({ type: 'text', text: 'Classify this document and extract its data as instructed.' });
  return content;
}

export class ExtractionError extends Error {}

/**
 * Send one document to Claude. Returns { data, usage, model }.
 * data has already been SIN-scrubbed.
 */
export async function analyzeDocument(client, doc, { model = DEFAULT_MODEL, sendImages = true } = {}) {
  const params = {
    model,
    max_tokens: 16000,
    system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: buildContent(doc, { sendImages }) }],
    output_config: { format: betaZodOutputFormat(Extraction), effort: 'medium' },
  };
  if (model === 'claude-opus-5-5' || model === 'claude-sonnet-5-5') {
    // If the model declines for policy reasons, the API retries on a
    // suitable fallback model inside the same call.
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }

  let response;
  try {
    response = await client.beta.messages.parse(params);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new ExtractionError('The API key was rejected. Check it in Settings.');
    if (err instanceof Anthropic.PermissionDeniedError) throw new ExtractionError('This API key cannot use the selected model.');
    if (err instanceof Anthropic.RateLimitError) throw new ExtractionError('Rate limit reached. Wait a minute and process again.');
    if (err instanceof Anthropic.BadRequestError) throw new ExtractionError(`The API rejected the request: ${err.message}`);
    if (err instanceof Anthropic.APIConnectionError) throw new ExtractionError('Could not reach the Claude API. Check your connection.');
    if (err instanceof Anthropic.APIError) throw new ExtractionError(`Claude API error ${err.status ?? ''}: ${err.message}`);
    throw err;
  }

  if (response.stop_reason === 'refusal') {
    throw new ExtractionError('Claude declined to process this document.');
  }
  if (response.stop_reason === 'max_tokens') {
    throw new ExtractionError('The document is too long for one pass. Split it into smaller files.');
  }
  if (!response.parsed_output) {
    throw new ExtractionError('Claude returned data in an unexpected format. Try processing again.');
  }
  const { value, count } = scrubDeep(response.parsed_output);
  return { data: value, sinsInOutput: count, usage: response.usage, model: response.model };
}

export function estimateCost(usage, model) {
  const m = MODELS[model] || MODELS[DEFAULT_MODEL];
  if (!usage) return 0;
  const input =
    (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  return (input * m.input + (usage.output_tokens || 0) * m.output) / 1_000_000;
}
