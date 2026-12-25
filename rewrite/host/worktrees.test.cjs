'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {parseWorktreeList, rowsFor, runGitList, runGit, sanitizeWorktreeName, worktreeRootPath, isRemovable, createArgs, removeArgs, createWorktree, removeWorktree, showWorktrees, MAX_ROWS} = require('./worktrees.cjs');
const path = require('node:path');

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

test('name sanitization, containment and removability gates fail closed', () => {
  assert.equal(sanitizeWorktreeName('feat-x'), 'feat-x');
  assert.equal(sanitizeWorktreeName('a/b c'), 'a-b-c');
  assert.equal(sanitizeWorktreeName('..'), '');
  assert.equal(sanitizeWorktreeName('.'), '');
  assert.equal(sanitizeWorktreeName(''), '');
  assert.equal(sanitizeWorktreeName('a..b'), '');
  assert.equal(sanitizeWorktreeName('x'.repeat(80)).length, 60);
  const root = '/repo';
  const {target, branch, args} = createArgs(root, 'feat-x');
  assert.equal(target, path.join(root, '.sleepycode', 'worktrees', 'feat-x'));
  assert.equal(branch, '.sleepycode-worktrees-feat-x');
  assert.deepEqual(args, ['worktree', 'add', '-b', branch, target, 'HEAD']);
  const trees = parseWorktreeList(PORCELAIN, root);
  assert.equal(isRemovable(trees[0], root), false, 'main checkout never removable');
  assert.equal(isRemovable(trees[1], root), false, 'locked tree never removable');
  assert.equal(isRemovable(trees[2], root), false, 'outside-root tree never removable');
  const free = {...trees[1], locked:false};
  assert.equal(isRemovable(free, root), true);
  assert.deepEqual(removeArgs(free), ['worktree', 'remove', free.path]);
});

function okSpawn(calls, stdout = '') {
  return (command, args, opts) => {
    calls.push({command, args, opts});
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => { if (stdout) child.stdout.write(stdout); child.stdout.end(); child.emit('close', 0); });
    return child;
  };
}

test('create runs confirmed fixed argv under the preview root; cancel and invalid never spawn', async () => {
  const calls = [];
  const infos = [], warns = [];
  const v = {
    window:{
      showInputBox: async () => 'feat-y',
      showWarningMessage: async (...a) => { warns.push(a); return 'Create worktree'; },
      showInformationMessage: async m => { infos.push(m); },
    },
  };
  const r = await createWorktree(v, '/repo', {spawn:okSpawn(calls)});
  assert.equal(r.status, 'created'); assert.equal(r.name, 'feat-y');
  assert.deepEqual(calls[0].args.slice(0, 3), ['worktree', 'add', '-b']);
  assert.ok(calls[0].args[4].endsWith(path.join('.sleepycode', 'worktrees', 'feat-y')));
  assert.equal(calls[0].opts.shell, false);
  // Cancelled confirmation: no spawn.
  const calls2 = [];
  const v2 = {...v, window:{...v.window, showWarningMessage: async () => undefined}};
  assert.deepEqual(await createWorktree(v2, '/repo', {spawn:okSpawn(calls2)}), {status:'cancelled'});
  assert.equal(calls2.length, 0);
  // Invalid name: no spawn, no prompt beyond the input box.
  const calls3 = [];
  const v3 = {...v, window:{...v.window, showInputBox: async () => '..'}};
  assert.deepEqual(await createWorktree(v3, '/repo', {spawn:okSpawn(calls3)}), {status:'invalid'});
  assert.equal(calls3.length, 0);
});

test('remove runs confirmed fixed argv only for removable trees', async () => {
  const calls = [];
  const tree = {name:'feat-x', branch:'feat-x', path:path.join('/repo', '.sleepycode', 'worktrees', 'feat-x'), isMain:false, bare:false, locked:false};
  const v = {window:{showWarningMessage: async () => 'Remove worktree'}};
  const r = await removeWorktree(v, '/repo', tree, {spawn:okSpawn(calls)});
  assert.equal(r.status, 'removed');
  assert.deepEqual(calls[0].args, ['worktree', 'remove', tree.path]);
  // Main checkout refused before any prompt or spawn.
  const calls2 = [];
  const main = {...tree, name:'(main)', isMain:true, path:'/repo'};
  assert.deepEqual(await removeWorktree(v, '/repo', main, {spawn:okSpawn(calls2)}), {status:'not-removable'});
  assert.equal(calls2.length, 0);
  // Git failure (e.g. dirty tree) maps to failed, never force.
  const failSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => child.emit('close', 1));
    return child;
  };
  assert.equal((await removeWorktree(v, '/repo', tree, {spawn:failSpawn})).status, 'failed');
});

test('viewer offers create row and explains non-removable picks', async () => {
  const picks = [], infos = [];
  const v = {
    workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:'file', authority:'', fsPath:'/repo'}}]},
    env:{},
    window:{
      showInformationMessage: async m => { infos.push(m); },
      showQuickPick: async items => { picks.push(items); return items[0]; },
    },
  };
  await showWorktrees(v, {spawn:okSpawn([], PORCELAIN)});
  assert.equal(picks.length, 1);
  assert.ok(picks[0].some(r => r.create === true), 'create row present');
  assert.match(infos.at(-1), /main checkout cannot be removed/);
  // Picker rows still carry no paths.
  assert.ok(!JSON.stringify(picks[0]).includes('/repo/'));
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
  assert.equal(picks[0].length, 4, 'three worktrees plus the create row');
  assert.match(picks[0][0].label, /main/);
});
