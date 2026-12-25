'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {showTasks, rowsFor, HOOK_EVENTS} = require('./tasks.cjs');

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

test('roster states hooks and schedules are not enforced, with every event named', () => {
  const rows = rowsFor();
  assert.equal(rows.length, 2 + Object.keys(HOOK_EVENTS).length);
  assert.match(rows[0].description, /Not enforced/);
  assert.match(rows[0].description, /not read or imported/);
  assert.match(rows[1].description, /no background prompts run/);
  for (const event of Object.keys(HOOK_EVENTS))
    assert.ok(rows.some(r => r.label.includes('(' + event + ')')), event);
  const text = JSON.stringify(rows);
  assert.ok(!/token|secret|Bearer|api[_-]?key/i.test(text));
});

test('choosing any row starts nothing and shows no follow-up action', async () => {
  const {v, calls} = fakeWindow(items => items[2]);
  await showTasks(v, {});
  assert.equal(calls.picks.length, 1);
  assert.equal(calls.picks[0].opts.canPickMany, false);
  assert.match(calls.picks[0].opts.title, /Tasks/);
  assert.match(calls.picks[0].opts.placeHolder, /not enforced/);
  assert.deepEqual(calls.infos, []);
});

test('stale or aborted sessions never open the picker', async () => {
  const {v, calls} = fakeWindow(items => items[0]);
  await showTasks(v, {stillCurrent:() => false});
  assert.equal(calls.picks.length, 0);
  const controller = new AbortController();
  controller.abort();
  await showTasks(v, {signal:controller.signal});
  assert.equal(calls.picks.length, 0);
});

test('module never imports stable hook storage or enforcement', () => {
  const source = fs.readFileSync(path.join(__dirname, 'tasks.cjs'), 'utf8');
  assert.ok(!source.includes('sleepycode.hooks'), 'must not read the stable hook key');
  assert.ok(!source.includes('evaluateHooks'), 'must not pretend to enforce');
  assert.ok(!source.includes('globalState'), 'must not touch extension state');
});
