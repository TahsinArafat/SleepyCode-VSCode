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
      showInputBox: async () => undefined,
      showWarningMessage: async () => undefined,
    },
  };
  return {v, calls};
}

test('roster lists enforced preview rules, the scheduler entry and an add row', () => {
  const rows = rowsFor([{id:'h1', name:'Block deploy', event:'onMessage', action:'block', message:'no deploys', enabled:true}]);
  assert.equal(rows[0].label, 'Block deploy');
  assert.match(rows[0].description, /onMessage · block/);
  assert.match(rows[0].description, /no deploys/);
  assert.ok(rows.some(r => r.action === 'scheduler'));
  assert.ok(rows.some(r => r.action === 'add'));
  const text = JSON.stringify(rows);
  assert.ok(!/token|secret|Bearer|api[_-]?key/i.test(text));
});

test('empty roster still offers scheduler and add actions', () => {
  const rows = rowsFor();
  assert.equal(rows.length, 2);
  assert.match(rows[0].description, /None configured/);
});

test('picker is single-shot, read-only dismissals change nothing', async () => {
  const {v, calls} = fakeWindow(() => undefined);
  await showTasks(v, {});
  assert.equal(calls.picks.length, 1);
  assert.equal(calls.picks[0].opts.canPickMany, false);
  assert.match(calls.picks[0].opts.title, /Tasks/);
  assert.match(calls.picks[0].opts.placeHolder, /enforced/);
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

test('module never touches stable hook storage', () => {
  const source = fs.readFileSync(path.join(__dirname, 'tasks.cjs'), 'utf8');
  assert.ok(!source.includes("'sleepycode.hooks'"), 'must not read the stable hook key');
  assert.ok(source.includes("require('./hooks.cjs')"), 'uses the preview-owned engine');
});

test('every stable hook event name is still represented in the engine', () => {
  const {EVENTS} = require('./hooks.cjs');
  for (const event of Object.keys(HOOK_EVENTS)) assert.ok(EVENTS.includes(event), event);
});
