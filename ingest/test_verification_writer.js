import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { evidenceDb } from './test_support/evidenceDb.js';
import { persistVerifications } from './core/verificationWriter.js';

const row = id => {
  const elig_signals = {version: 3};
  const elig_signals_etag = createHash('sha256').update(JSON.stringify(elig_signals)).digest('hex');
  return {id, status: 'unknown', elig_signals, elig_signals_etag, verification: {status: 'unknown', last_known: {status: 'ok'}}};
};
const db = handler => evidenceDb(['a','good','bad',...Array.from({length:24},(_,i)=>String(i))].map(id=>({id,elig_signals:{version:3}})),handler);
const options = {sleep: async () => {}, now: () => '2026-10-16T09:00:00Z'};

test('returned and thrown network failures retry before saving all evidence together', async () => {
  const writes = [];
  let calls = 0, reads = 0;
  const database = db(async (_id, payload) => {
    if (++calls === 1) return {error: {message: 'TypeError: fetch failed'}};
    if (calls === 2) throw new TypeError('fetch failed');
    writes.push(payload);
    return {error: null};
  });
  const originalFrom = database.from.bind(database);
  database.from = (...args) => {
    const query = originalFrom(...args);
    const maybeSingle = query.maybeSingle.bind(query);
    query.maybeSingle = (...queryArgs) => { reads++; return maybeSingle(...queryArgs); };
    return query;
  };
  const result = await persistVerifications(database, [row('a')], options);
  assert.deepEqual(result, {saved: 1, failedIds: []});
  assert.equal(calls, 3);
  assert.equal(reads, 2, 'only failed attempts reload before their retry');
  assert.deepEqual(writes, [{elig_signals: {version: 3, verification: row('a').verification}, link_status: 'unknown', link_checked_at: options.now()}]);
});

test('a current etag snapshot writes without a per-job reload GET', async () => {
  let reads = 0;
  const database = db(async () => ({error: null}));
  const originalFrom = database.from.bind(database);
  database.from = (...args) => {
    const query = originalFrom(...args);
    const maybeSingle = query.maybeSingle.bind(query);
    query.maybeSingle = (...queryArgs) => { reads++; return maybeSingle(...queryArgs); };
    return query;
  };
  const result = await persistVerifications(database, [row('a')], options);
  assert.deepEqual(result, {saved: 1, failedIds: []});
  assert.equal(reads, 0);
});

test('exhausted writes do not advance failed rows or inflate saved count', async () => {
  const stored = new Map(), attempts = new Map();
  const result = await persistVerifications(db(async (id, payload) => {
    attempts.set(id, (attempts.get(id) || 0) + 1);
    if (id === 'bad') return {error: {message: 'unavailable'}};
    stored.set(id, payload);
    return {error: null};
  }), [row('good'), row('bad')], options);
  assert.deepEqual(result, {saved: 1, failedIds: ['bad']});
  assert.equal(attempts.get('bad'), 4);
  assert.equal(stored.has('bad'), false);
});

test('database writes have bounded concurrency independent of verification workers', async () => {
  let active = 0, peak = 0;
  const result = await persistVerifications(db(async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    return {error: null};
  }), Array.from({length: 24}, (_, i) => row(String(i))), options);
  assert.equal(result.saved, 24);
  assert.equal(peak, 4);
});
