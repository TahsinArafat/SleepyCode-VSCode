'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {showAgents, rowsFor} = require('./agents.cjs');

function fakeWindow(pick) {
  const calls = {picks:[], infos:[]};
  const v = {
    window:{
      showQuickPick: async (items, opts) => { calls.picks.push({items, opts}); return pick ? pick(items, opts) : undefined; },
      showInformationMessage: async m => { calls.infos.push(m); },
    },
  };
  return {v, calls};
}

test('roster lists the default chat plus the three fixed supervised profiles', () => {
  const rows = rowsFor();
  assert.equal(rows.length, 4);
  assert.equal(rows[0].id, 'default');
  assert.deepEqual(rows.slice(1).map(r => r.id), ['plan', 'explore', 'review']);
  for (const row of rows.slice(1)) {
    assert.match(row.detail, /built-in/);
    assert.equal(row.profile, true);
  }
  assert.match(rows.find(r => r.id === 'plan').detail, /text only/);
  assert.match(rows.find(r => r.id === 'explore').detail, /list_workspace_directory/);
  assert.ok(!JSON.stringify(rows).includes('custom'));
});

test('choosing the default chat starts nothing; choosing a profile delegates once', async () => {
  const started = [];
  const account = {snapshot:() => ({status:'signedIn'})};
  const onProfile = async id => { started.push(id); };
  {
    const {v, calls} = fakeWindow(items => items[0]);
    await showAgents(v, account, {onProfile});
    assert.equal(calls.picks.length, 1);
    assert.deepEqual(started, []);
  }
  {
    const {v} = fakeWindow(items => items.find(r => r.id === 'review'));
    await showAgents(v, account, {onProfile});
    assert.deepEqual(started, ['review']);
  }
  {
    const {v} = fakeWindow(() => undefined);
    await showAgents(v, account, {onProfile});
    assert.deepEqual(started, ['review'], 'dismissal starts nothing');
  }
});

test('stale or aborted sessions never delegate', async () => {
  const started = [];
  const account = {snapshot:() => ({status:'signedIn'})};
  const onProfile = async id => { started.push(id); };
  {
    const {v, calls} = fakeWindow(items => items[1]);
    await showAgents(v, account, {onProfile, stillCurrent:() => false});
    assert.equal(calls.picks.length, 0);
  }
  {
    const controller = new AbortController();
    controller.abort();
    const {v, calls} = fakeWindow(items => items[1]);
    await showAgents(v, account, {onProfile, signal:controller.signal});
    assert.equal(calls.picks.length, 0);
  }
  assert.deepEqual(started, []);
});

test('roster picker is read-only and carries no credential or path detail', async () => {
  const {v, calls} = fakeWindow(() => undefined);
  await showAgents(v, {snapshot:() => ({status:'signedIn'})}, {});
  const {items, opts} = calls.picks[0];
  assert.equal(opts.canPickMany, false);
  assert.match(opts.title, /Agents/);
  const text = JSON.stringify(items);
  assert.ok(!/token|secret|Bearer|api[_-]?key/i.test(text));
  assert.ok(!text.includes('/Users/') && !text.includes('C:\\'));
});
