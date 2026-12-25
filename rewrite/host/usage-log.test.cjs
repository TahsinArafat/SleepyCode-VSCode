'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {loadUsage, recordUsage, resetUsage, aggregateUsage, localRows, USAGE_KEY, RETENTION_MS, MAX_RECORDS} = require('./usage-log.cjs');
const {boundedUsage} = require('./bridge.cjs');

function store(initial = []) {
  const data = new Map([[USAGE_KEY, initial]]);
  return {
    get: (k, d) => data.has(k) ? data.get(k) : d,
    update: async (k, v) => { data.set(k, v); },
    data,
    stableTouched: () => data.has('sleepycode.usage'),
  };
}

test('records are preview-scoped, bounded, and prune beyond 90 days on write', async () => {
  const s = store([
    {model: 'old/model', timestamp: Date.now() - RETENTION_MS - 1000, inputTokens: 9, outputTokens: 9},
    {model: 'kept/model', timestamp: Date.now() - 1000, inputTokens: 1, outputTokens: 2},
    {model: 'bad', timestamp: 'x', inputTokens: 1, outputTokens: 1},
    {model: 'neg', timestamp: Date.now(), inputTokens: -1, outputTokens: 1},
  ]);
  assert.equal(recordUsage(s, {model: 'new/model', inputTokens: 5, outputTokens: 6, cacheReadTokens: 2, durationMs: 120}), true);
  const rows = loadUsage(s);
  assert.deepEqual(rows.map(r => r.model), ['kept/model', 'new/model']);
  assert.equal(rows[1].cacheReadTokens, 2);
  assert.equal(rows[1].durationMs, 120);
  assert.equal(s.stableTouched(), false);
  // Dirty entries never persist.
  assert.equal(recordUsage(s, {model: 'x', inputTokens: -1, outputTokens: 1}), false);
  assert.equal(recordUsage(s, {model: 'x/token\nbad', inputTokens: 1, outputTokens: 1}), false);
  assert.equal(recordUsage(s, {model: 42, inputTokens: 1, outputTokens: 1}), false);
  assert.equal(loadUsage(s).length, 2);
});

test('cap keeps the newest 5000 records', () => {
  const now = Date.now();
  const many = Array.from({length: MAX_RECORDS + 10}, (_, i) => ({model: 'm', timestamp: now - 10000 + i, inputTokens: 1, outputTokens: 1}));
  const s = store(many);
  recordUsage(s, {model: 'm', inputTokens: 1, outputTokens: 1});
  assert.equal(loadUsage(s).length, MAX_RECORDS);
});

test('estimated records are labelled and aggregates bucket today/yesterday/week/month', () => {
  const now = Date.now();
  const agg = aggregateUsage([
    {model: 'm1', timestamp: now, inputTokens: 10, outputTokens: 5, estimated: true},
    {model: 'm1', timestamp: now - 86400000 * 2, inputTokens: 20, outputTokens: 7},
    {model: 'm2', timestamp: now - 86400000 * 40, inputTokens: 99, outputTokens: 99},
  ], now);
  assert.equal(agg.totals.today.requests, 1);
  assert.equal(agg.totals.today.estimated, 1);
  assert.equal(agg.totals.yesterday.requests, 0);
  assert.equal(agg.totals.week.requests, 2);
  assert.equal(agg.totals.month.requests, 2);
  assert.equal(agg.models.find(m => m.model === 'm1').periods.month.input, 30);
  const rows = localRows([
    {model: 'm1', timestamp: now, inputTokens: 10, outputTokens: 5, estimated: true},
  ], now);
  assert.ok(rows.some(r => r.label === 'Local today' && /estimated/.test(r.description)));
  assert.ok(!JSON.stringify(rows).includes('sleepycode.usage'));
});

test('reset clears only the preview key', async () => {
  const s = store([{model: 'm', timestamp: Date.now(), inputTokens: 1, outputTokens: 1}]);
  await resetUsage(s);
  assert.deepEqual(loadUsage(s), []);
  assert.equal(s.stableTouched(), false);
});

test('bridge usage projection drops dirty and absurd counts field-by-field', () => {
  assert.deepEqual(boundedUsage({input_tokens: 12, output_tokens: 3, total_tokens: 15, cache_read_tokens: 4}),
    {input: 12, output: 3, total: 15, cacheRead: 4});
  assert.deepEqual(boundedUsage({input_tokens: -1, output_tokens: 2.5, total_tokens: 'x', cache_read_tokens: 1e15}),
    undefined);
  assert.deepEqual(boundedUsage({input_tokens: 7}), {input: 7, output: undefined, total: undefined, cacheRead: undefined});
  assert.equal(boundedUsage(undefined), undefined);
  assert.equal(boundedUsage({}), undefined);
});
