'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {
  HOOKS_KEY, normalizeHook, loadHooks, saveHooks, globToRegExp, matches, evaluateHooks,
} = require('./hooks.cjs');
const {planFor} = require('./hook-enforcement.cjs');

function store(initial) {
  const data = new Map(initial ? [[HOOKS_KEY, initial]] : []);
  return {
    get: (k, d) => data.has(k) ? data.get(k) : d,
    update: async (k, v) => { data.set(k, v); },
    data,
  };
}
const H = (over) => ({id:'h1', name:'Rule', event:'onMessage', action:'warn', enabled:true, ...over});

test('normalization mirrors stable: unknown events drop, bad actions warn, block needs a message', () => {
  assert.equal(normalizeHook({event:'nope', action:'block', message:'x'}), null);
  assert.equal(normalizeHook(null), null);
  assert.equal(normalizeHook({event:'onMessage', action:'bogus'}).action, 'warn');
  assert.equal(normalizeHook({event:'onMessage', action:'block'}).action, 'warn', 'block without message demotes');
  assert.equal(normalizeHook({event:'onMessage', action:'block', message:'no'}).action, 'block');
  assert.equal(normalizeHook({event:'onMessage', action:'requireApproval'}).action, 'warn');
  assert.equal(normalizeHook({event:'onEdit', action:'allow', enabled:false}).enabled, false);
  assert.equal(normalizeHook({event:'onEdit', action:'allow'}).enabled, true);
});

test('load/save are preview-scoped, deduped, capped and enabled-only on load', async () => {
  const s = store([
    H({id:'a'}),
    H({id:'a', name:'dup'}),
    H({id:'b', enabled:false}),
    {event:'bogus'},
    'garbage',
  ]);
  assert.deepEqual(loadHooks(s).map(h => h.id), ['a']);
  const saved = await saveHooks(s, [H({id:'c', enabled:false}), H({id:'d'})]);
  assert.deepEqual(saved.map(h => h.id), ['c', 'd'], 'save keeps disabled rows');
  assert.ok(s.data.has(HOOKS_KEY));
  assert.ok(!s.data.has('sleepycode.hooks'), 'stable key untouched');
  assert.deepEqual(loadHooks({get: () => { throw Error('boom'); }}), []);
});

test('matcher: tool exact, path glob with **, contains substring', () => {
  assert.ok(matches(H({matcher:{tool:'read_workspace_file'}}), {type:'onMessage', tool:'read_workspace_file'}));
  assert.ok(!matches(H({matcher:{tool:'read_workspace_file'}}), {type:'onMessage', tool:'other'}));
  const glob = globToRegExp('src/**/*.ts');
  assert.ok(glob.test('src/a/b.ts'));
  assert.ok(glob.test('src/b.ts'));
  assert.ok(!glob.test('src/b.js'));
  assert.ok(!glob.test('lib/b.ts'));
  assert.ok(matches(H({event:'onEdit', matcher:{pathGlob:'**/*.lock'}}), {type:'onEdit', path:'a/b/c/package.lock'}));
  assert.ok(matches(H({matcher:{contains:'deploy'}}), {type:'onMessage', text:'please deploy now'}));
  assert.ok(!matches(H({matcher:{contains:'deploy'}}), {type:'onMessage', text:'hello'}));
  assert.ok(!matches(H({event:'onEdit'}), {type:'onMessage'}), 'event mismatch never fires');
});

test('evaluation: first block short-circuits, otherwise last triggered wins', () => {
  const hooks = [H({id:'w', action:'warn'}), H({id:'b', action:'block', message:'stop'}), H({id:'l', action:'log'})];
  const d = evaluateHooks(hooks, {type:'onMessage', text:'x'});
  assert.equal(d.action, 'block'); assert.equal(d.hook.id, 'b');
  const hooks2 = [H({id:'w', action:'warn'}), H({id:'l', action:'log'})];
  assert.equal(evaluateHooks(hooks2, {type:'onMessage'}).action, 'log');
  assert.equal(evaluateHooks(hooks2, {type:'onEdit'}), null);
  assert.equal(evaluateHooks([], {type:'onMessage'}), null);
  assert.equal(evaluateHooks([H({enabled:false, action:'block', message:'x'})], {type:'onMessage'}), null);
});

test('policy table: gates block/approve, lifecycle only notices', () => {
  const block = {action:'block', hook:H({action:'block', message:'stop'})};
  const approve = {action:'requireApproval', hook:H({action:'requireApproval', message:'sure?'})};
  const warn = {action:'warn', hook:H({action:'warn'})};
  assert.deepEqual(planFor('onMessage', block).proceed, false);
  assert.equal(planFor('onMessage', approve).needsApproval, true);
  assert.equal(planFor('onMessage', warn).proceed, true);
  assert.equal(planFor('onEdit', block).proceed, false);
  assert.equal(planFor('onAgentStart', block).proceed, false);
  // Lifecycle: even block only notices.
  const endPlan = planFor('onAgentEnd', block);
  assert.equal(endPlan.proceed, true);
  assert.equal(endPlan.notice.action, 'block');
  assert.equal(planFor('beforeTool', block).proceed, true, 'no tool loop: notice only');
  assert.deepEqual(planFor('onMessage', null), {proceed:true});
});
