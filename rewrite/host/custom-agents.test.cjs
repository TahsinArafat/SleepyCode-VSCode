'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {
  AGENTS_KEY, normalizeAgent, loadAgents, saveAgents, findAgent, parseMention, agentContext,
} = require('./custom-agents.cjs');

function store(initial) {
  const data = new Map(initial ? [[AGENTS_KEY, initial]] : []);
  return {
    get: (k, d) => data.has(k) ? data.get(k) : d,
    update: async (k, v) => { data.set(k, v); },
    data,
  };
}

test('normalization mirrors stable validation and rejects built-in shadowing', () => {
  assert.deepEqual(normalizeAgent({id:'coach', name:' Coach ', prompt:' Be terse. '}),
    {id:'coach', name:'Coach', prompt:'Be terse.'});
  assert.equal(normalizeAgent({id:'plan', name:'Shadow'}), null);
  assert.equal(normalizeAgent({id:'DEFAULT', name:'Shadow'}), null);
  assert.equal(normalizeAgent({id:'bad id!', name:'X'}), null);
  assert.equal(normalizeAgent({id:'ok', name:''}), null);
  assert.equal(normalizeAgent(null), null);
  assert.equal(normalizeAgent('coach'), null);
  // allow+deny together is rejected (editor rule).
  assert.equal(normalizeAgent({id:'coach', name:'C', tools:{allow:['a'], deny:['b']}}), null);
  assert.deepEqual(normalizeAgent({id:'coach', name:'C', tools:{deny:['terminal_*']}}).tools, {deny:['terminal_*']});
  // Lists are trimmed/deduped/capped.
  const listed = normalizeAgent({id:'coach', name:'C', tools:{allow:[' a ', 'a', '', 3, 'b']}});
  assert.deepEqual(listed.tools.allow, ['a', 'b']);
  // Prompt is capped.
  const long = normalizeAgent({id:'coach', name:'C', prompt:'x'.repeat(9000)});
  assert.ok(long.prompt.length <= 4000);
});

test('load/save are preview-scoped, deduped and bounded', async () => {
  const s = store([
    {id:'coach', name:'Coach'},
    {id:'COACH', name:'Duplicate'},
    {id:'plan', name:'Shadow'},
    'garbage',
    {id:'reviewer', name:'Reviewer', prompt:'strict'},
  ]);
  const loaded = loadAgents(s);
  assert.deepEqual(loaded.map(a => a.id), ['coach', 'reviewer']);
  const saved = await saveAgents(s, [...loaded, {id:'new', name:'New'}]);
  assert.equal(saved.length, 3);
  assert.ok(s.data.has(AGENTS_KEY));
  assert.ok(!s.data.has('sleepycode.customAgents'), 'stable key untouched');
  assert.deepEqual(loadAgents({get: () => { throw Error('boom'); }}), []);
  assert.deepEqual(loadAgents(null), []);
});

test('mention parsing is leading-token only and case-insensitive', () => {
  const agents = [{id:'coach', name:'Coach', prompt:'Be terse.'}];
  assert.deepEqual(parseMention('@coach do the thing', agents),
    {agent:agents[0], text:'do the thing'});
  assert.deepEqual(parseMention('  @COACH hi', agents).text, 'hi');
  assert.equal(parseMention('@unknown hi', agents), null);
  assert.equal(parseMention('email me @coach later', agents), null, 'mid-message mentions never route');
  assert.equal(parseMention('no mention', agents), null);
  assert.equal(parseMention('', agents), null);
  assert.equal(parseMention('@coach', agents).text, '', 'bare mention strips to empty');
});

test('agentContext carries the prompt as bounded data text', () => {
  assert.equal(agentContext({name:'Coach', prompt:'Be terse.'}),
    'Custom agent "Coach" personality and style:\nBe terse.');
  assert.equal(agentContext({name:'Coach'}), '');
  assert.equal(agentContext(null), '');
  const long = agentContext({name:'Coach', prompt:'x'.repeat(5000)});
  assert.ok(long.length <= 2100);
});

test('findAgent matches case-insensitively and fails closed', () => {
  const agents = [{id:'Coach', name:'Coach'}];
  assert.equal(findAgent(agents, 'coach').name, 'Coach');
  assert.equal(findAgent(agents, 'nope'), undefined);
  assert.equal(findAgent(null, 'coach'), undefined);
  assert.equal(findAgent(agents, ''), undefined);
});
