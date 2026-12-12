import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSins, luhnValid, looksLikeSin, scrubDeep, SIN_MASK } from '../src/redact.js';

// 046 454 286 is the CRA's published sample SIN (passes Luhn).
const SAMPLE = '046 454 286';

test('Luhn', () => {
  assert.equal(luhnValid('046454286'), true);
  assert.equal(luhnValid('046454287'), false);
});

test('first digit 0 and 8 are excluded unless labelled', () => {
  assert.equal(looksLikeSin('046454286'), false); // starts with 0
  // labelled: always redacted
  assert.equal(redactSins(`SIN: ${SAMPLE}`).count, 1);
  assert.equal(redactSins(`Social insurance number ${SAMPLE}`).count, 1);
  assert.equal(redactSins(`Numéro d'assurance sociale 046-454-286`).count, 1);
});

test('unlabelled Luhn-valid 9-digit numbers are redacted', () => {
  // 130 692 544 passes Luhn and starts with 1
  assert.equal(looksLikeSin('130692544'), true);
  const r = redactSins('Taxpayer 130692544 Smith');
  assert.equal(r.text, `Taxpayer ${SIN_MASK} Smith`);
  assert.equal(redactSins('ID 130-692-544.').count, 1);
  assert.equal(redactSins('130  692  544').count, 1);
});

test('does not touch amounts, phone numbers or long account numbers', () => {
  assert.equal(redactSins('Balance $130,692,544.00').count, 0);
  assert.equal(redactSins('Call 416 555 1234').count, 0);
  assert.equal(redactSins('Acct 1306925441').count, 0);
  assert.equal(redactSins('Total 130692544.25').count, 0);
});

test('scrubDeep cleans nested values', () => {
  const { value, count } = scrubDeep({ a: ['x 130 692 544'], b: { c: 'SIN 046454286' }, n: 5 });
  assert.equal(count, 2);
  assert.equal(value.a[0], `x ${SIN_MASK}`);
  assert.equal(value.n, 5);
});
