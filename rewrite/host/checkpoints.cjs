'use strict';
// Bounded git checkpoints for the preview, modeled on stable's mechanism:
// capture stages the whole tree into a temporary index and points a ref at
// the resulting tree; restore diffs the current tree against a picked ref
// and applies the patch. The command captures on demand, and the host also
// captures once per finished turn in private mode (fire-and-forget, guarded
// like the optional archive) so every turn has a restorable pre-state.
// Differences from stable, deliberately:
//   - no file snapshots or transcript-linked undo (git trees only)
//   - preview refs live under refs/sleepycoderust/checkpoints/*
//   - restore always needs a modal confirmation naming the tree
//   - pruning uses a preview-owned manifest instead of ref creatordate
//     (tree-object refs report none — stable's creatordate prune silently
//     matches nothing): refs older than 30 days are deleted on explicit
//     checkpoint actions, at most daily per workspace.
// All git runs use fixed argv, a sanitized environment, bounded output and
// a timeout; nothing here reads stable refs or transcript snapshots.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const REF_PREFIX = 'refs/sleepycoderust/checkpoints/';
const MAX_ROWS = 25;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 30000;
const TREE_RE = /^[0-9a-f]{40,64}$/i;
const MANIFEST_KEY = 'sleepycoderust.checkpointManifest.v1.';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_MANIFEST_ENTRIES = 200;

function cleanEnv(extra = {}) {
  const env = {GIT_TERMINAL_PROMPT:'0', PATH:process.env.PATH || '', ...extra};
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}

function runGit(root, args, {input, env, timeoutMs = TIMEOUT_MS, spawnImpl} = {}) {
  const create = spawnImpl || spawn;
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    let child;
    try {
      child = create('git', args, {cwd:root, env:cleanEnv(env), windowsHide:true, shell:false, stdio:['pipe', 'pipe', 'pipe']});
    } catch { return finish({ok:false, reason:'unavailable'}); }
    const out = [], err = [];
    let bytes = 0;
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ok:false, reason:'timeout'}); }, timeoutMs);
    timer.unref?.();
    const done = result => { clearTimeout(timer); finish(result); };
    try {
      child.stdout?.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) { try { child.kill(); } catch {} done({ok:false, reason:'invalid'}); return; }
        out.push(Buffer.from(chunk));
      });
      child.stderr?.on('data', chunk => { if (bytes < MAX_OUTPUT_BYTES) err.push(Buffer.from(chunk)); });
      child.once?.('error', () => done({ok:false, reason:'unavailable'}));
      child.stdin?.on?.('error', () => {});
      child.once?.('close', code => {
        if (code !== 0) return done({ok:false, reason:'git-failed'});
        done({ok:true, stdout:Buffer.concat(out).toString('utf8')});
      });
      if (input !== undefined) child.stdin?.end?.(input); else child.stdin?.end?.();
    } catch { done({ok:false, reason:'unavailable'}); }
  });
}

async function captureTree(root, deps = {}) {
  const spawnImpl = deps.spawn;
  const mkdtemp = deps.mkdtemp || fs.mkdtemp;
  const rm = deps.rm || fs.rm;
  let tmp;
  try { tmp = await mkdtemp(path.join(os.tmpdir(), 'sleepycoderust-git-')); }
  catch { return {ok:false, reason:'unavailable'}; }
  const env = {GIT_INDEX_FILE:path.join(tmp, 'index')};
  try {
    let r = await runGit(root, ['read-tree', 'HEAD'], {env, spawnImpl});
    if (!r.ok) {
      r = await runGit(root, ['read-tree', '--empty'], {env, spawnImpl});
      if (!r.ok) return {ok:false, reason:r.reason};
    }
    r = await runGit(root, ['add', '-A', '--', '.'], {env, spawnImpl});
    if (!r.ok) return {ok:false, reason:r.reason};
    r = await runGit(root, ['write-tree'], {env, spawnImpl});
    if (!r.ok) return {ok:false, reason:r.reason};
    const tree = (r.stdout || '').trim();
    if (!TREE_RE.test(tree)) return {ok:false, reason:'invalid'};
    r = await runGit(root, ['update-ref', REF_PREFIX + tree, tree], {spawnImpl});
    if (!r.ok) return {ok:false, reason:r.reason};
    return {ok:true, tree};
  } finally {
    try { await rm(tmp, {recursive:true, force:true}); } catch { /* best effort */ }
  }
}

// --- Preview-owned capture manifest ---------------------------------------
// Tree refs have no creatordate, so first-seen times live in workspace state
// under a preview key (bounded: at most MAX_MANIFEST_ENTRIES entries, ISO
// dates only, no paths). Pruning deletes refs whose manifest time is older
// than 30 days; refs with no manifest entry are never touched by the prune.
function manifestKey(workspaceKey) {
  return workspaceKey ? MANIFEST_KEY + workspaceKey : null;
}

const LAST_PRUNE_KEY = '__lastPrune';

function loadManifest(store, workspaceKey) {
  const key = manifestKey(workspaceKey);
  if (!key) return {};
  let raw;
  try { raw = store?.get?.(key, {}); } catch { return {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [tree, at] of Object.entries(raw)) {
    if ((TREE_RE.test(tree) || tree === LAST_PRUNE_KEY) && Number.isFinite(at) && at > 0) out[tree] = at;
  }
  return out;
}

function saveManifest(store, workspaceKey, manifest) {
  const key = manifestKey(workspaceKey);
  if (!key) return;
  const entries = Object.entries(manifest)
    .filter(([tree, at]) => (TREE_RE.test(tree) || tree === LAST_PRUNE_KEY) && Number.isFinite(at) && at > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_MANIFEST_ENTRIES);
  const clean = Object.fromEntries(entries);
  try {
    const write = store?.update?.(key, clean);
    return Promise.resolve(write).catch(() => {});
  } catch { return Promise.resolve(); }
}

function recordCapture(manifest, tree, now = Date.now()) {
  if (!TREE_RE.test(String(tree || ''))) return manifest;
  return {...manifest, [tree]: manifest[tree] ?? now};
}

function prunePlan(manifest, now = Date.now()) {
  const cutoff = now - RETENTION_MS;
  return Object.entries(manifest)
    .filter(([tree, at]) => tree !== LAST_PRUNE_KEY && at < cutoff)
    .map(([tree]) => tree);
}

async function deleteRef(root, tree, deps = {}) {
  if (!TREE_RE.test(String(tree || ''))) return {ok:false, reason:'invalid'};
  return runGit(root, ['update-ref', '-d', REF_PREFIX + tree], {spawnImpl:deps.spawn});
}

// Delete manifest-expired refs. Runs at most once per PRUNE_INTERVAL_MS per
// workspace (lastPrune stamp in the same manifest record); returns the
// deleted tree list. Refs unknown to the manifest are left alone.
async function pruneExpired(root, store, workspaceKey, deps = {}) {
  const now = deps.now ?? Date.now();
  const manifest = loadManifest(store, workspaceKey);
  const last = manifest[LAST_PRUNE_KEY];
  if (Number.isFinite(last) && now - last < PRUNE_INTERVAL_MS) return {ok:true, pruned:[], skipped:true};
  const expired = prunePlan(manifest, now);
  const pruned = [];
  for (const tree of expired) {
    const r = await deleteRef(root, tree, deps);
    if (r.ok) pruned.push(tree);
    delete manifest[tree];
  }
  manifest[LAST_PRUNE_KEY] = now;
  await saveManifest(store, workspaceKey, manifest);
  return {ok:true, pruned};
}

function parseRefList(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    // Tree refs carry no creatordate, so lines may be "<stamp> <ref>" or just
    // "<ref>". Accept both; never invent a timestamp we did not get.
    const refname = parts.length >= 2 ? parts.at(-1) : parts[0];
    const stamp = Number(parts[0]);
    if (!refname.startsWith(REF_PREFIX)) continue;
    const tree = refname.slice(REF_PREFIX.length);
    if (!TREE_RE.test(tree)) continue;
    rows.push({tree, refname, createdAt:Number.isSafeInteger(stamp) && stamp > 0 ? stamp * 1000 : null});
    if (rows.length >= MAX_ROWS) break;
  }
  rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return rows;
}

async function listCheckpoints(root, deps = {}) {
  const r = await runGit(root, ['for-each-ref', REF_PREFIX, '--format=%(creatordate:unix) %(refname)', '--sort=-creatordate'], {spawnImpl:deps.spawn});
  if (!r.ok) return {ok:false, reason:r.reason};
  let checkpoints = parseRefList(r.stdout);
  // Backfill manifest times for display; git creatordate is absent for trees.
  if (deps.store && deps.workspaceKey) {
    const manifest = loadManifest(deps.store, deps.workspaceKey);
    checkpoints = checkpoints.map(c => ({...c, createdAt: c.createdAt ?? manifest[c.tree] ?? null}));
    checkpoints.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }
  return {ok:true, checkpoints};
}

// Explicit capture plus manifest bookkeeping and the daily prune.
async function captureAndRecord(root, deps = {}) {
  const captured = await captureTree(root, deps);
  if (!captured.ok) return captured;
  if (deps.store && deps.workspaceKey) {
    const manifest = recordCapture(loadManifest(deps.store, deps.workspaceKey), captured.tree, deps.now);
    saveManifest(deps.store, deps.workspaceKey, manifest);
    await pruneExpired(root, deps.store, deps.workspaceKey, deps);
  }
  return captured;
}

async function restoreTree(root, targetTree, deps = {}) {
  if (!TREE_RE.test(String(targetTree || ''))) return {ok:false, reason:'invalid'};
  const spawnImpl = deps.spawn;
  const current = await captureTree(root, {spawn:spawnImpl, mkdtemp:deps.mkdtemp, rm:deps.rm});
  if (!current.ok) return {ok:false, reason:current.reason};
  if (current.tree === targetTree) return {ok:true, noop:true};
  const diff = await runGit(root, ['diff', '--binary', '--full-index', current.tree, targetTree, '--', '.'], {spawnImpl});
  if (!diff.ok) return {ok:false, reason:diff.reason};
  if (!diff.stdout) return {ok:true, noop:true};
  const applied = await runGit(root, ['apply', '--binary', '--whitespace=nowarn', '-'], {input:diff.stdout, spawnImpl});
  if (!applied.ok) return {ok:false, reason:applied.reason};
  return {ok:true, noop:false};
}

function rowsFor(checkpoints) {
  return (checkpoints || []).slice(0, MAX_ROWS).map(c => ({
    label: 'Checkpoint ' + c.tree.slice(0, 8),
    description: (c.createdAt ? new Date(c.createdAt).toISOString().slice(0, 16).replace('T', ' ') + ' · ' : '') + 'tree ' + c.tree.slice(0, 12),
    tree: c.tree,
    fence: true,
  }));
}

async function showCheckpoints(v, options = {}) {
  const {trustedRoot} = require('./memory.cjs');
  const root = trustedRoot(v);
  if (!root) {
    await v.window.showInformationMessage?.('Open a trusted local workspace folder to use checkpoints.');
    return;
  }
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  const deps = {spawn:options.spawn, store:options.store, workspaceKey:options.workspaceKey};
  const listed = await listCheckpoints(root, deps);
  if (!active()) return;
  if (!listed.ok) {
    await v.window.showInformationMessage('This workspace is not a Git repository, or Git is unavailable. Checkpoints require Git.');
    return;
  }
  const {scopedPicker} = require('./threads.cjs');
  const captureRow = {label:'Capture checkpoint now', description:'Stage the current tree into a preview checkpoint ref', action:'capture', fence:true};
  const rows = [captureRow, ...rowsFor(listed.checkpoints)];
  const choice = await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Checkpoints',
    placeHolder: 'Restore always asks first · finished turns are captured automatically · refs older than 30 days are pruned',
    canPickMany: false,
    ignoreFocusOut: true,
  });
  if (!choice || !active() || !rows.includes(choice)) return;
  if (choice.action === 'capture') {
    const captured = await captureAndRecord(root, deps);
    if (!active()) return;
    if (!captured.ok) { await v.window.showInformationMessage('Checkpoint could not be captured. Check that Git is available in this workspace.'); return; }
    await v.window.showInformationMessage('Checkpoint ' + captured.tree.slice(0, 8) + ' captured. Restore it later from this list.');
    return;
  }
  if (!choice.tree) return;
  const confirm = await v.window.showWarningMessage(
    'Restore checkpoint ' + choice.tree.slice(0, 8) + '? Working-tree files will change to that tree. Uncommitted changes since then may be overwritten.',
    {modal:true, detail:'A fresh checkpoint of the current tree is NOT taken automatically. Commit or stash first if you need the current state.'},
    'Restore checkpoint');
  if (!active() || confirm !== 'Restore checkpoint') return;
  const restored = await restoreTree(root, choice.tree, deps);
  if (!active()) return;
  if (!restored.ok) { await v.window.showInformationMessage('Checkpoint ' + choice.tree.slice(0, 8) + ' could not be restored. No change was confirmed.'); return; }
  await v.window.showInformationMessage(restored.noop ? 'Already at checkpoint ' + choice.tree.slice(0, 8) + '. Nothing changed.' : 'Restored checkpoint ' + choice.tree.slice(0, 8) + '.');
}

module.exports = {REF_PREFIX, MAX_ROWS, MAX_OUTPUT_BYTES, TIMEOUT_MS, TREE_RE, MANIFEST_KEY, RETENTION_MS, PRUNE_INTERVAL_MS, MAX_MANIFEST_ENTRIES, cleanEnv, runGit, captureTree, captureAndRecord, parseRefList, listCheckpoints, deleteRef, restoreTree, rowsFor, showCheckpoints, loadManifest, saveManifest, recordCapture, prunePlan, pruneExpired, manifestKey};
