'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {parseWorktreeList, rowsFor, runGitList, showWorktrees, MAX_ROWS} = require('./worktrees.cjs');

const PORCELAIN = [
  'worktree /repo/main',
  'HEAD abcdef0123456789',
  'branch refs/heads/main',
  '',
  'worktree /repo/.sleepycode/worktrees/feat-x',
  'HEAD 1234567890abcdef',
  'branch refs/heads/feat-x',
  'locked reason',
  '',
  'worktree /repo/detached-wt',
  'HEAD deadbeefcafebabe',
  'detached',
  'prunable gitdir file points to non-existent location',
  '',
].join('\n');

test('porcelain parse yields bounded rows without paths', () => {
  const trees = parseWorktreeList(PORCELAIN, '/repo');
  assert.equal(trees.length, 3);
  assert.equal(trees[0].name, '(main)');
  assert.equal(trees[0].isMain, true);
  assert.equal(trees[1].name, 'feat-x');
  assert.equal(trees[1].locked, true);
  assert.equal(trees[2].branch, '(detached)');
  assert.equal(trees[2].prunable, true);
  const rows = rowsFor(trees);
  assert.equal(rows.length, 3);
  assert.match(rows[0].description, /main · abcdef01/);
  assert.ok(!JSON.stringify(rows).includes('/repo/'), 'rows never carry full paths');
  assert.ok(rows.length <= MAX_ROWS);
});

test('runGitList uses fixed argv, a sanitized env, and no shell', async () => {
  const calls = [];
  const fakeSpawn = (command, args, opts) => {
    calls.push({command, args, opts});
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => { child.stdout.write(PORCELAIN); child.stdout.end(); child.emit('close', 0); });
    return child;
  };
  const result = await runGitList('/fixture/repo', {spawn:fakeSpawn});
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'git');
  assert.deepEqual(calls[0].args, ['worktree', 'list', '--porcelain']);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.ok(!('GIT_DIR' in calls[0].opts.env) && !('LD_PRELOAD' in calls[0].opts.env));
});

test('non-repo and spawn failure fail closed with fixed reasons', async () => {
  const failSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => child.emit('close', 128));
    return child;
  };
  assert.deepEqual(await runGitList('/fixture', {spawn:failSpawn}), {ok:false, reason:'not-a-repo'});
  const errSpawn = () => { throw Error('no git'); };
  assert.deepEqual(await runGitList('/fixture', {spawn:errSpawn}), {ok:false, reason:'unavailable'});
});

test('viewer explains non-repo workspaces and never picks in remote/untrusted ones', async () => {
  const infos = [], picks = [];
  const failing = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => child.emit('close', 128));
    return child;
  };
  const v = {
    workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:'file', authority:'', fsPath:'/fixture/repo'}}]},
    env:{},
    window:{showInformationMessage: async m => { infos.push(m); }, showQuickPick: async items => { picks.push(items); }},
  };
  await showWorktrees(v, {spawn:failing});
  assert.match(infos.at(-1), /not a Git repository/);
  assert.equal(picks.length, 0);
  const remote = {...v, env:{remoteName:'ssh'}};
  await showWorktrees(remote, {});
  assert.match(infos.at(-1), /trusted local workspace/);
  assert.equal(picks.length, 0);
});

test('viewer lists rows for a real-shaped porcelain reply', async () => {
  const picks = [];
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => { child.stdout.write(PORCELAIN); child.stdout.end(); child.emit('close', 0); });
    return child;
  };
  const v = {
    workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:'file', authority:'', fsPath:'/repo'}}]},
    env:{},
    window:{showInformationMessage: async () => { assert.fail('must not warn'); }, showQuickPick: async items => { picks.push(items); }},
  };
  await showWorktrees(v, {spawn:fakeSpawn});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].length, 3);
  assert.match(picks[0][0].label, /main/);
});
