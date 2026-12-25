'use strict';
// Read-only worktree listing for the preview, ported from stable's porcelain
// parse. Explicit command only: one fixed-argv `git worktree list` process
// with a sanitized environment, bounded output, and no create/remove/merge.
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

function runGitList(root, deps = {}) {
  const create = deps.spawn || spawn;
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    let child;
    try {
      const env = {GIT_TERMINAL_PROMPT:'0', PATH:process.env.PATH || ''};
      if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
      child = create('git', ['worktree', 'list', '--porcelain'], {
        cwd:root, env, windowsHide:true, shell:false, stdio:['ignore', 'pipe', 'pipe'],
      });
    } catch { return finish({ok:false, reason:'unavailable'}); }
    const chunks = []; let bytes = 0;
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ok:false, reason:'timeout'}); }, TIMEOUT_MS);
    timer.unref?.();
    const done = result => { clearTimeout(timer); finish(result); };
    try {
      child.stdout?.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) { try { child.kill(); } catch {} done({ok:false, reason:'invalid'}); return; }
        chunks.push(Buffer.from(chunk));
      });
      child.stderr?.on('data', () => {});
      child.once?.('error', () => done({ok:false, reason:'unavailable'}));
      child.stdin?.on?.('error', () => {});
      child.once?.('close', code => {
        if (code !== 0) return done({ok:false, reason:'not-a-repo'});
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

async function showWorktrees(v, options = {}) {
  const {trustedRoot} = require('./memory.cjs');
  const root = trustedRoot(v);
  if (!root) {
    await v.window.showInformationMessage?.('Open a trusted local workspace folder to list worktrees.');
    return;
  }
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  if (signal?.aborted || stillCurrent() !== true) return;
  const result = await runGitList(root, {spawn:options.spawn, signal});
  if (signal?.aborted || stillCurrent() !== true || !result.ok) {
    if (result.reason === 'not-a-repo' && stillCurrent() === true && !signal?.aborted)
      await v.window.showInformationMessage('This workspace is not a Git repository. Worktrees require Git.');
    return;
  }
  const trees = parseWorktreeList(result.stdout, root);
  if (!trees.length) {
    await v.window.showInformationMessage('No worktrees were listed for this workspace.');
    return;
  }
  const rows = rowsFor(trees);
  const {scopedPicker} = require('./threads.cjs');
  await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Worktrees',
    placeHolder: 'Read-only · creating, removing and merging worktrees are not available in the preview',
    canPickMany: false,
    ignoreFocusOut: true,
  });
}

module.exports = {WORKTREE_ROOT, MAX_ROWS, MAX_OUTPUT_BYTES, TIMEOUT_MS, cleanName, branchLabel, parseWorktreeList, rowsFor, runGitList, showWorktrees};
