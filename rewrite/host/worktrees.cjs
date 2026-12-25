'use strict';
// Worktree listing plus confirmed create/remove for the preview, ported from
// stable's porcelain parse and naming. Explicit command only: fixed-argv git
// processes with a sanitized environment and bounded output. Creates land
// under `.sleepycode/worktrees/<name>` inside the trusted workspace root;
// removals only ever target a worktree under that root (never the main
// checkout, never a bare repo, never a locked tree) and keep the branch.
// Rows show names, branches and short commits only — never full paths.
const path = require('node:path');
const {spawn} = require('node:child_process');

const WORKTREE_ROOT = '.sleepycode/worktrees';
const MAX_ROWS = 25;
const MAX_OUTPUT_BYTES = 256 * 1024;
const TIMEOUT_MS = 10000;
const MAX_NAME = 120;

function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
}

function branchLabel(ref) {
  if (typeof ref !== 'string' || !ref) return '(detached)';
  return cleanName(ref.replace(/^refs\/heads\//, '')) || '(detached)';
}

function parseWorktreeList(porcelain, base) {
  const trees = [];
  if (typeof porcelain !== 'string' || !porcelain) return trees;
  for (const block of porcelain.split('\n\n').filter(Boolean)) {
    let p, branch, commit = '', bare = false, locked = false, prunable = false, detached = false;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) p = path.resolve(base || '', line.slice('worktree '.length).trim());
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim();
      else if (line.startsWith('HEAD ')) commit = line.slice('HEAD '.length).trim();
      else if (line === 'bare') bare = true;
      else if (line === 'detached') detached = true;
      else if (line === 'locked' || line.startsWith('locked ')) locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true;
    }
    if (!p) continue;
    const isMain = !p.includes(WORKTREE_ROOT);
    trees.push({
      name: cleanName(isMain ? '(main)' : path.basename(p)) || '(main)',
      branch: branchLabel(detached ? '' : branch),
      commit: cleanName(commit),
      isMain, bare, locked, prunable,
      path: p,
    });
    if (trees.length >= MAX_ROWS) break;
  }
  return trees;
}

function rowsFor(trees) {
  return (trees || []).slice(0, MAX_ROWS).map(t => {
    const flags = [t.isMain ? 'main' : '', t.bare ? 'bare' : '', t.locked ? 'locked' : '', t.prunable ? 'prunable' : ''].filter(Boolean).join(' · ');
    const detailParts = [t.branch, t.commit ? t.commit.slice(0, 8) : '', flags].filter(Boolean);
    return {label: t.name, description: detailParts.join(' · '), fence:true};
  });
}

function gitEnv() {
  const env = {GIT_TERMINAL_PROMPT:'0', PATH:process.env.PATH || ''};
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}

// One bounded fixed-argv git run. `args` is always built by this module from
// validated parts, never from raw user text.
function runGit(root, args, deps = {}) {
  const create = deps.spawn || spawn;
  const cap = deps.maxBytes ?? MAX_OUTPUT_BYTES;
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    let child;
    try {
      child = create('git', args, {
        cwd:root, env:gitEnv(), windowsHide:true, shell:false, stdio:['ignore', 'pipe', 'pipe'],
      });
    } catch { return finish({ok:false, reason:'unavailable'}); }
    const chunks = []; let bytes = 0;
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ok:false, reason:'timeout'}); }, timeoutMs);
    timer.unref?.();
    const done = result => { clearTimeout(timer); finish(result); };
    try {
      child.stdout?.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > cap) { try { child.kill(); } catch {} done({ok:false, reason:'invalid'}); return; }
        chunks.push(Buffer.from(chunk));
      });
      child.stderr?.on('data', () => {});
      child.once?.('error', () => done({ok:false, reason:'unavailable'}));
      child.stdin?.on?.('error', () => {});
      child.once?.('close', code => {
        if (code !== 0) return done({ok:false, reason:'failed'});
        done({ok:true, stdout:Buffer.concat(chunks).toString('utf8')});
      });
      if (deps.signal) {
        const abort = () => { try { child.kill(); } catch {} done({ok:false, reason:'cancelled'}); };
        if (deps.signal.aborted) abort();
        else deps.signal.addEventListener?.('abort', abort, {once:true});
      }
    } catch { done({ok:false, reason:'unavailable'}); }
  });
}

function runGitList(root, deps = {}) {
  return runGit(root, ['worktree', 'list', '--porcelain'], deps)
    .then(r => r.ok ? r : {...r, reason: r.reason === 'failed' ? 'not-a-repo' : r.reason});
}

const MAX_WORKTREE_NAME = 60;
function sanitizeWorktreeName(value) {
  if (typeof value !== 'string') return '';
  const name = value.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_WORKTREE_NAME);
  return name && name !== '.' && name !== '..' && !name.includes('..') ? name : '';
}

function worktreeRootPath(root) {
  return path.join(root, '.sleepycode', 'worktrees');
}

// A worktree is removable only when it lives under the preview root, is not
// the main checkout, is not bare, and is not locked.
function isRemovable(tree, root) {
  if (!tree || typeof tree.path !== 'string' || !tree.path) return false;
  if (tree.isMain || tree.bare || tree.locked) return false;
  const base = worktreeRootPath(root);
  const rel = path.relative(base, tree.path);
  return !!rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

function createArgs(root, name) {
  const target = path.join(worktreeRootPath(root), name);
  const branch = '.sleepycode-worktrees-' + name;
  return {target, branch, args: ['worktree', 'add', '-b', branch, target, 'HEAD']};
}

function removeArgs(tree) {
  return ['worktree', 'remove', tree.path];
}

async function createWorktree(v, root, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  const input = await v.window.showInputBox?.({
    title:'SleepyCode Rust: new worktree',
    prompt:'Branch .sleepycode-worktrees-<name> will be created from HEAD under .sleepycode/worktrees/',
    placeHolder:'worktree-name',
    validateInput: value => sanitizeWorktreeName(value) ? undefined : 'Use letters, digits, dots, underscores or hyphens (max 60).',
  });
  if (!active() || typeof input !== 'string') return {status:'cancelled'};
  const name = sanitizeWorktreeName(input);
  if (!name) return {status:'invalid'};
  const {target, branch, args} = createArgs(root, name);
  // Containment re-check: the target must stay directly under the root.
  const rel = path.relative(worktreeRootPath(root), target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return {status:'invalid'};
  const confirm = await v.window.showWarningMessage(
    `Create worktree “${name}” on new branch ${branch} from HEAD under .sleepycode/worktrees/?`,
    {modal:true}, 'Create worktree');
  if (!active() || confirm !== 'Create worktree') return {status:'cancelled'};
  const result = await runGit(root, args, {spawn:options.spawn, signal, timeoutMs:60000});
  if (!active()) return {status:'cancelled'};
  return result.ok ? {status:'created', name} : {status:'failed', reason:result.reason};
}

async function removeWorktree(v, root, tree, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!isRemovable(tree, root)) return {status:'not-removable'};
  const confirm = await v.window.showWarningMessage(
    `Remove worktree “${tree.name}” (${tree.branch})? The branch is kept; uncommitted changes in the worktree will block removal.`,
    {modal:true}, 'Remove worktree');
  if (!active() || confirm !== 'Remove worktree') return {status:'cancelled'};
  const result = await runGit(root, removeArgs(tree), {spawn:options.spawn, signal, timeoutMs:60000});
  if (!active()) return {status:'cancelled'};
  return result.ok ? {status:'removed', name:tree.name} : {status:'failed', reason:result.reason};
}

async function showWorktrees(v, options = {}) {
  const {trustedRoot} = require('./memory.cjs');
  const root = trustedRoot(v);
  if (!root) {
    await v.window.showInformationMessage?.('Open a trusted local workspace folder to list worktrees.');
    return;
  }
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  const result = await runGitList(root, {spawn:options.spawn, signal});
  if (!active() || !result.ok) {
    if (result.reason === 'not-a-repo' && active())
      await v.window.showInformationMessage('This workspace is not a Git repository. Worktrees require Git.');
    return;
  }
  const trees = parseWorktreeList(result.stdout, root);
  const createRow = {label: '＋ Create worktree…', description: 'New branch from HEAD under .sleepycode/worktrees/', create:true};
  if (!trees.length) {
    await v.window.showInformationMessage('No worktrees were listed for this workspace. You can still create one below.');
  }
  const rows = rowsFor(trees);
  const items = [...rows, createRow];
  const {scopedPicker} = require('./threads.cjs');
  const pick = await scopedPicker(v, signal, 'showQuickPick', items, {
    title: 'SleepyCode Rust: Worktrees',
    placeHolder: 'Pick a worktree to remove it, or create a new one · merging is not available in the preview',
    canPickMany: false,
    ignoreFocusOut: true,
  });
  if (!active() || !pick) return;
  if (pick.create) {
    const r = await createWorktree(v, root, options);
    if (!active()) return;
    await v.window.showInformationMessage(
      r.status === 'created' ? `Worktree “${r.name}” created. The chat stays bound to the main checkout.` :
      r.status === 'invalid' ? 'That worktree name is not valid. Nothing was created.' :
      r.status === 'failed' ? 'The worktree could not be created. Git reported a failure; nothing was partially registered by this command.' :
      'Worktree creation cancelled. Nothing was created.');
    return;
  }
  const index = rows.indexOf(pick);
  const tree = index >= 0 ? trees[index] : undefined;
  if (!tree) return;
  if (!isRemovable(tree, root)) {
    await v.window.showInformationMessage(
      tree.isMain ? 'The main checkout cannot be removed from here. Open it in Git or your terminal if you need to manage it.' :
      tree.locked ? 'This worktree is locked, so the preview will not remove it.' :
      'This worktree lives outside .sleepycode/worktrees/, so the preview will not remove it.');
    return;
  }
  const r = await removeWorktree(v, root, tree, options);
  if (!active()) return;
  await v.window.showInformationMessage(
    r.status === 'removed' ? `Worktree “${r.name}” removed. Its branch was kept.` :
    r.status === 'failed' ? 'The worktree could not be removed — it may have uncommitted changes. Nothing was force-removed.' :
    'Worktree removal cancelled. Nothing was removed.');
}

module.exports = {WORKTREE_ROOT, MAX_ROWS, MAX_OUTPUT_BYTES, TIMEOUT_MS, cleanName, branchLabel, parseWorktreeList, rowsFor, runGit, runGitList, sanitizeWorktreeName, worktreeRootPath, isRemovable, createArgs, removeArgs, createWorktree, removeWorktree, showWorktrees};
