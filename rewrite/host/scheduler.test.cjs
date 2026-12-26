'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {
  TASKS_KEY, normalizeSchedule, normalizeTask, loadTasks, saveTasks,
  nextRunAt, isDue, advance, scheduleLabel, tick,
} = require('./scheduler.cjs');

function store(initial) {
  const data = new Map(initial ? [[TASKS_KEY, initial]] : []);
  return {
    get: (k, d) => data.has(k) ? data.get(k) : d,
    update: async (k, v) => { data.set(k, v); },
    data,
  };
}
const T = (over) => ({id:'t1', name:'Task', prompt:'do it', schedule:{kind:'interval', everyMs:3600000}, enabled:true, createdAt:1700000000000, ...over});

test('schedule normalization: interval clamps, daily clamps UTC, once validates, cron rejected', () => {
  assert.deepEqual(normalizeSchedule({kind:'interval', everyMs: 1000}), {kind:'interval', everyMs:60000});
  assert.deepEqual(normalizeSchedule({kind:'interval'}), {kind:'interval', everyMs:3600000});
  assert.deepEqual(normalizeSchedule({kind:'daily', hourUtc: 25, minuteUtc: -3}), {kind:'daily', hourUtc:23, minuteUtc:0});
  assert.deepEqual(normalizeSchedule({kind:'once', at: 12345}), {kind:'once', at:12345});
  assert.equal(normalizeSchedule({kind:'once', at: 'x'}), null);
  assert.equal(normalizeSchedule({kind:'cron', expr:'* * * * *'}), null, 'cron deliberately not offered');
  assert.equal(normalizeSchedule(null), null);
});

test('task normalization requires a prompt and a valid schedule', () => {
  assert.equal(normalizeTask({name:'x', prompt:'', schedule:{kind:'interval'}}), null);
  assert.equal(normalizeTask({name:'x', prompt:'p', schedule:{kind:'cron'}}), null);
  const t = normalizeTask({name:'x', prompt:' p ', schedule:{kind:'daily', hourUtc:9, minuteUtc:30}, agentId:'coach'});
  assert.equal(t.prompt, 'p');
  assert.equal(t.agentId, 'coach');
  assert.equal(t.enabled, true);
});

test('load/save are preview-scoped, deduped and capped', async () => {
  const s = store([T({id:'a'}), T({id:'a', name:'dup'}), {bogus:true}, T({id:'b', enabled:false})]);
  assert.deepEqual(loadTasks(s).map(t => t.id), ['a', 'b']);
  await saveTasks(s, [T({id:'c'})]);
  assert.ok(s.data.has(TASKS_KEY));
  assert.ok(!s.data.has('sleepycode.scheduledTasks'), 'stable key untouched');
  assert.deepEqual(loadTasks({get: () => { throw Error('boom'); }}), []);
});

test('nextRunAt math: interval from lastRun, daily UTC rollover, once fixed', () => {
  const iv = T({lastRunAt: 1700000000000});
  assert.equal(nextRunAt(iv, 1700000000000), 1700000000000 + 3600000);
  const daily = T({schedule:{kind:'daily', hourUtc:9, minuteUtc:0}});
  const from = Date.UTC(2024, 0, 15, 8, 0, 0);
  assert.equal(nextRunAt(daily, from), Date.UTC(2024, 0, 15, 9, 0, 0));
  assert.equal(nextRunAt(daily, Date.UTC(2024, 0, 15, 10, 0, 0)), Date.UTC(2024, 0, 16, 9, 0, 0));
  const once = T({schedule:{kind:'once', at: 999}});
  assert.equal(nextRunAt(once, 0), 999);
});

test('isDue and advance: once disables, interval restamps, disabled never due', () => {
  const now = 1700003600000;
  assert.equal(isDue(T({nextRunAt: now - 1}), now), true);
  assert.equal(isDue(T({nextRunAt: now + 1000}), now), false);
  assert.equal(isDue(T({enabled:false, nextRunAt: 0}), now), false);
  const once = advance(T({schedule:{kind:'once', at: now - 1}}), now);
  assert.equal(once.enabled, false);
  assert.equal(once.nextRunAt, null);
  assert.equal(once.lastRunAt, now);
  const iv = advance(T({lastRunAt: 1700000000000}), now);
  assert.equal(iv.nextRunAt, now + 3600000);
  assert.match(scheduleLabel(T({schedule:{kind:'daily', hourUtc:9, minuteUtc:5}})), /daily 09:05 UTC/);
});

test('tick runs due tasks through the runner and persists advances; busy skips', async () => {
  const now = 1700003600000;
  const s = store([
    T({id:'due', nextRunAt: now - 10}),
    T({id:'later', nextRunAt: now + 999999}),
    T({id:'off', enabled:false, nextRunAt: 0}),
    T({id:'busy', nextRunAt: now - 10}),
  ]);
  const seen = [];
  const result = await tick(s, {
    now,
    runTask: async task => { seen.push(task.id); return task.id !== 'busy'; },
  });
  assert.deepEqual(result.ran, ['due']);
  assert.deepEqual(result.skipped, ['busy']);
  assert.deepEqual(seen.sort(), ['busy', 'due']);
  const after = loadTasks(s);
  const due = after.find(t => t.id === 'due');
  assert.equal(due.lastRunAt, now);
  assert.equal(due.nextRunAt, now + 3600000);
  const busy = after.find(t => t.id === 'busy');
  assert.equal(busy.lastRunAt, undefined, 'skipped task is not stamped');
  // A tick with nothing due is a no-op and never calls the runner.
  let calls = 0;
  const none = await tick(store([T({nextRunAt: now + 10000})]), {now, runTask: async () => { calls++; return true; }});
  assert.deepEqual(none, {ran:[], skipped:[]});
  assert.equal(calls, 0);
});
