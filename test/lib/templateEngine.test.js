import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOverrides, setPath } from '../../lib/templateEngine.js';

test('applyOverrides sets a top-level key without mutating the template', () => {
  const template = { status: 'baseline' };
  const result = applyOverrides(template, { status: 'mismatch' });
  assert.equal(result.status, 'mismatch');
  assert.equal(template.status, 'baseline');
});

test('applyOverrides sets a nested key', () => {
  const template = { customer: { lastName: 'Doe' } };
  const result = applyOverrides(template, { 'customer.lastName': 'Smith' });
  assert.equal(result.customer.lastName, 'Smith');
});

test('applyOverrides sets an array index', () => {
  const template = { items: [{ sku: 'AA' }] };
  const result = applyOverrides(template, { 'items[0].sku': 'BB' });
  assert.equal(result.items[0].sku, 'BB');
});

test('setPath creates intermediate objects/arrays that do not yet exist', () => {
  const target = {};
  setPath(target, 'a.b', 1);
  setPath(target, 'arr[0].x', 2);
  assert.deepEqual(target, { a: { b: 1 }, arr: [{ x: 2 }] });
});

test('applyOverrides with no overrides returns an equivalent but distinct object', () => {
  const template = { status: 'baseline' };
  const result = applyOverrides(template);
  assert.deepEqual(result, template);
  assert.notEqual(result, template);
});
