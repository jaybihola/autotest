import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, importCsv } from '../../lib/csvImport.js';

test('parseCsv splits simple rows on commas', () => {
  const rows = parseCsv('a,b,c\n1,2,3');
  assert.deepEqual(rows, [
    ['a', 'b', 'c'],
    ['1', '2', '3'],
  ]);
});

test('parseCsv handles a quoted field containing a comma', () => {
  const rows = parseCsv('id,description\nTC-01,"Hello, world"');
  assert.deepEqual(rows, [
    ['id', 'description'],
    ['TC-01', 'Hello, world'],
  ]);
});

test('parseCsv handles an escaped quote inside a quoted field', () => {
  const rows = parseCsv('id,description\nTC-01,"She said ""hi"""');
  assert.deepEqual(rows[1], ['TC-01', 'She said "hi"']);
});

test('parseCsv handles CRLF line endings and a missing trailing newline', () => {
  const rows = parseCsv('a,b\r\n1,2\r\n3,4');
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['1', '2'],
    ['3', '4'],
  ]);
});

function csv(...lines) {
  return lines.join('\n');
}

test('importCsv builds a scaffold scenario from a full row', () => {
  const { scenarios, errors } = importCsv(
    csv(
      'id,name,description,url,method,asserts',
      'TC-01,Get post,fetches post 1,/posts/1,GET,status=200;body.userId=1;body.title=Hello'
    )
  );
  assert.deepEqual(errors, []);
  assert.equal(scenarios.length, 1);
  assert.deepEqual(scenarios[0], {
    id: 'TC-01',
    description: 'Get post — fetches post 1',
    request: { method: 'GET', path: '/posts/1', body: {} },
    expect: {
      assertionCode:
        "assert(response.status).toBe(200);\nassert(response.body.userId).toBe(1);\nassert(response.body.title).toBe(\"Hello\");",
    },
  });
});

test('importCsv defaults method to POST when the column is blank or missing', () => {
  const { scenarios } = importCsv(csv('id,url', 'TC-01,/orders'));
  assert.equal(scenarios[0].request.method, 'POST');

  const { scenarios: withBlank } = importCsv(csv('id,url,method', 'TC-01,/orders,'));
  assert.equal(withBlank[0].request.method, 'POST');
});

test('importCsv uppercases an explicit method', () => {
  const { scenarios } = importCsv(csv('id,url,method', 'TC-01,/orders,put'));
  assert.equal(scenarios[0].request.method, 'PUT');
});

test('importCsv leaves expect empty (a valid setup scenario) when asserts is blank', () => {
  const { scenarios, errors } = importCsv(csv('id,url', 'TC-01,/warmup'));
  assert.deepEqual(errors, []);
  assert.deepEqual(scenarios[0].expect, {});
});

test('importCsv combines name+description; falls back to whichever is present, then id', () => {
  const { scenarios } = importCsv(
    csv(
      'id,name,description,url',
      'TC-01,Only name,,/a',
      'TC-02,,Only description,/b',
      'TC-03,,,/c'
    )
  );
  assert.equal(scenarios[0].description, 'Only name');
  assert.equal(scenarios[1].description, 'Only description');
  assert.equal(scenarios[2].description, 'TC-03');
});

test('importCsv coerces assert values: numbers and booleans unquoted, everything else a JSON string', () => {
  const { scenarios } = importCsv(
    csv('id,url,asserts', 'TC-01,/x,count=3;ok=true;broken=false;name=Bob;price=9.5')
  );
  assert.equal(
    scenarios[0].expect.assertionCode,
    [
      'assert(response.count).toBe(3);',
      'assert(response.ok).toBe(true);',
      'assert(response.broken).toBe(false);',
      'assert(response.name).toBe("Bob");',
      'assert(response.price).toBe(9.5);',
    ].join('\n')
  );
});

test('importCsv supports dot-path and array-index assert fields', () => {
  const { scenarios, errors } = importCsv(
    csv('id,url,asserts', 'TC-01,/x,body.items[0].id=1;body.user.name=Ann')
  );
  assert.deepEqual(errors, []);
  assert.equal(
    scenarios[0].expect.assertionCode,
    'assert(response.body.items[0].id).toBe(1);\nassert(response.body.user.name).toBe("Ann");'
  );
});

test('importCsv reports a row missing "id"', () => {
  const { scenarios, errors } = importCsv(csv('id,url', ',/orders'));
  assert.equal(scenarios.length, 0);
  assert.ok(errors.some((e) => e.includes('missing "id"')));
});

test('importCsv rejects an id with an unsafe character', () => {
  const { scenarios, errors } = importCsv(csv('id,url', 'TC 01,/orders'));
  assert.equal(scenarios.length, 0);
  assert.ok(errors.some((e) => e.includes('must match')));
});

test('importCsv reports a row missing "url"', () => {
  const { scenarios, errors } = importCsv(csv('id,url', 'TC-01,'));
  assert.equal(scenarios.length, 0);
  assert.ok(errors.some((e) => e.includes('missing "url"')));
});

test('importCsv reports a duplicate id within the same CSV', () => {
  const { scenarios, errors } = importCsv(csv('id,url', 'TC-01,/a', 'TC-01,/b'));
  assert.equal(scenarios.length, 1);
  assert.ok(errors.some((e) => e.includes('duplicate id "TC-01"')));
});

test('importCsv reports an assert pair missing "="', () => {
  const { scenarios, errors } = importCsv(csv('id,url,asserts', 'TC-01,/x,status200'));
  assert.deepEqual(scenarios[0].expect, {});
  assert.ok(errors.some((e) => e.includes('missing "="')));
});

test('importCsv reports an assert field that is not a valid response.<field> path', () => {
  const { scenarios, errors } = importCsv(csv('id,url,asserts', 'TC-01,/x,"1bad=200"'));
  assert.deepEqual(scenarios[0].expect, {});
  assert.ok(errors.some((e) => e.includes("doesn't look like a valid response")));
});

test('importCsv is column-order-independent and case-insensitive on headers', () => {
  const { scenarios } = importCsv(csv('URL,ID,Asserts', '/z,TC-01,status=200'));
  assert.equal(scenarios[0].id, 'TC-01');
  assert.equal(scenarios[0].request.path, '/z');
});
