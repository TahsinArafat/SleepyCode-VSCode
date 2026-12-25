'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {showUsage, rowsFor} = require('./usage.cjs');
const {account} = require('./bridge.cjs');

function usageAccount(usage, snapshot = {status:'signedIn', plan:'Fixture Plan', model:'fixture/model'}) {
  return {usage: async () => usage, snapshot: () => snapshot};
}
function fakeWindow(pick) {
  const calls = {infos:[], picks:[]};
  const v = {
    window:{
      showInformationMessage: async m => { calls.infos.push(m); },
      showQuickPick: async (items, opts) => { calls.picks.push({items, opts}); return pick ? pick(items, opts) : undefined; },
    },
  };
  return {v, calls};
}

test('rows expose only bounded numeric figures and the signed-in presentation', () => {
  const rows = rowsFor({
    balanceUsd:12.345, monthlyUsageUsd:3.5, cost5h:0.25, limitMonthly:20, rpmLimit:60,
    email:'must-not-leak@example.com', tier:'ignored', balanceUSD:999, nested:{token:'x'},
  }, {status:'signedIn', plan:'Fixture Plan', model:'fixture/model'});
  const text = JSON.stringify(rows);
  assert.ok(!text.includes('must-not-leak')); assert.ok(!text.includes('example.com'));
  assert.ok(!text.includes('999')); assert.ok(!text.includes('ignored'));
  assert.ok(rows.some(r => r.label === 'Balance' && r.description === '$12.35'));
  assert.ok(rows.some(r => r.label === 'Monthly spend'));
  assert.ok(rows.some(r => r.label.startsWith('Signed in')));
});

test('dropping non-numbers, negatives and absurd values fails closed to specific messages', async () => {
  const dirty = {balanceUsd:'12.00', monthlyUsageUsd:-1, freeTokensToday:1e100, cost5h:true, rpmLimit:null};
  assert.deepEqual(rowsFor(dirty, {status:'signedOut'}), []);
  const {v, calls} = fakeWindow();
  await showUsage(v, usageAccount(dirty, {status:'signedOut'}));
  assert.match(calls.infos.at(-1), /No usage figures/);
  assert.equal(calls.picks.length, 0);
});

test('signed-out, network and unauthorized failures map to fixed copy without leaking detail', async () => {
  for (const [code, pattern] of [
    ['signed_out', /Sign in with SleepyAI/],
    ['unauthorized', /Reconnect your SleepyAI account/],
    ['network', /could not be reached/],
    ['invalid', /could not be read/],
  ]) {
    const {v, calls} = fakeWindow();
    const account = {usage: async () => { const e = new Error('upstream secret detail https://internal.example/x'); e.code = code; throw e; }, snapshot: () => ({status:'signedOut'})};
    await showUsage(v, account);
    assert.match(calls.infos.at(-1), pattern);
    assert.ok(!calls.infos.at(-1).includes('internal.example'));
    assert.equal(calls.picks.length, 0);
  }
});

test('a shown picker is read-only and carries no credential-bearing fields', async () => {
  const {v, calls} = fakeWindow(() => undefined);
  await showUsage(v, usageAccount({balanceUsd:5, rpmLimit:30}));
  assert.equal(calls.picks.length, 1);
  const {items, opts} = calls.picks[0];
  assert.equal(opts.canPickMany, false);
  assert.match(opts.title, /Usage & Limits/);
  for (const item of items) {
    assert.equal(typeof item.label, 'string');
    assert.ok(!('detail' in item && /token|secret|Bearer/i.test(String(item.detail))));
  }
});

test('the bridge accepts the usage op with an access token only, under the same frame caps', async () => {
  // Validation happens before any spawn: bad shapes reject with 'invalid' and never touch the binary.
  let spawned = 0;
  const create = () => ({stdin:{once(){}, end(){}}, stdout:{on(){}}, once(){}, kill(){}});
  const spawnChild = (...a) => { spawned++; return create(...a); };
  await assert.rejects(account('/never', 'usage', {}, undefined, spawnChild), e => e.code === 'invalid');
  await assert.rejects(account('/never', 'usage', {accessToken:'x'.repeat(9000)}, undefined, spawnChild), e => e.code === 'invalid');
  await assert.rejects(account('/never', 'usage', {accessToken:'tok', extra:1}, undefined, spawnChild), e => e.code === 'invalid');
  assert.equal(spawned, 0);
});
