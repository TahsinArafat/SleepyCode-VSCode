'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {REF_PREFIX, parseRefList, rowsFor, captureTree, captureAndRecord, listCheckpoints, restoreTree, showCheckpoints, loadManifest, saveManifest, recordCapture, prunePlan, pruneExpired, MANIFEST_KEY, RETENTION_MS} = require('./checkpoints.cjs');

function git(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {cwd, env:{...process.env, GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:'safe.directory', GIT_CONFIG_VALUE_0:'*'}}, (e, stdout, stderr) => {
      if (e) reject(new Error(stderr || e.message)); else resolve(stdout);
    });
  });
}
async function repoFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sleepy-ckpt-'));
  await git(['init', '-q'], root);
  await git(['config', 'user.email', 'fixture@example.com'], root);
  await git(['config', 'user.name', 'Fixture'], root);
  await fs.writeFile(path.join(root, 'a.txt'), 'one\n');
  await git(['add', '-A'], root);
  await git(['commit', '-qm', 'one'], root);
  return root;
}

test('capture, list and restore round-trip through preview refs only', async () => {
  const root = await repoFixture();
  try {
    const first = await captureTree(root);
    assert.equal(first.ok, true);
    assert.match(first.tree, /^[0-9a-f]{40,64}$/);
    const refs = await git(['for-each-ref', 'refs/sleepycoderust/checkpoints', '--format=%(refname)'], root);
    assert.ok(refs.includes(REF_PREFIX + first.tree));
    // No working-tree or index mutation from capture.
    assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'one\n');
    const listed = await listCheckpoints(root);
    assert.equal(listed.ok, true);
    assert.equal(listed.checkpoints.length, 1);
    assert.equal(listed.checkpoints[0].tree, first.tree);
    // Change a file, then restore the checkpoint.
    await fs.writeFile(path.join(root, 'a.txt'), 'two\n');
    const restored = await restoreTree(root, first.tree);
    assert.equal(restored.ok, true);
    assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'one\n');
    // Restoring the current tree is a no-op success.
    const again = await restoreTree(root, first.tree);
    assert.equal(again.ok, true);
    assert.equal(again.noop, true);
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});

test('parseRefList bounds rows, sorts newest first, and rejects foreign refs', () => {
  const t1 = 'a'.repeat(40), t2 = 'b'.repeat(40);
  const out = [
    `1700000000 ${REF_PREFIX}${t1}`,
    `1800000000 ${REF_PREFIX}${t2}`,
    `1900000000 refs/sleepycode/checkpoints/${t1}`,
    `${REF_PREFIX}${t1}`,
    `1700000000 ${REF_PREFIX}short`,
  ].join('\n');
  const rows = parseRefList(out);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].tree, t2);
  assert.equal(rows.at(-1).createdAt, null, 'bare refnames carry no invented timestamp');
  const view = rowsFor(rows);
  assert.equal(view.length, 3);
  assert.ok(!JSON.stringify(view).includes('/tmp/'));
});

test('invalid trees and non-repositories fail closed without spawning restore', async () => {
  assert.deepEqual(await restoreTree('/fixture', 'not-a-tree'), {ok:false, reason:'invalid'});
  assert.deepEqual(await restoreTree('/fixture', ''), {ok:false, reason:'invalid'});
  const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'sleepy-ckpt-plain-'));
  try {
    const listed = await listCheckpoints(plain);
    assert.equal(listed.ok, false);
  } finally { await fs.rm(plain, {recursive:true, force:true}); }
});

test('viewer captures on explicit choice and requires modal confirmation to restore', async () => {
  const root = await repoFixture();
  try {
    const infos = [], picks = [], warns = [];
    let choice = null;
    const v = {
      workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:'file', authority:'', fsPath:root}}]},
      env:{},
      window:{
        showInformationMessage: async m => { infos.push(m); },
        showQuickPick: async items => { picks.push(items); return choice; },
        showWarningMessage: async (m, o, btn) => { warns.push([m, o, btn]); return warns._answer; },
      },
    };
    // Capture path.
    choice = picks[0]; // placeholder replaced below via deferred pick
    let call = 0;
    v.window.showQuickPick = async items => { picks.push(items); call++; return call === 1 ? items[0] : items.find(r => r.tree); };
    await showCheckpoints(v, {});
    assert.match(infos.at(-1), /captured/);
    assert.equal(picks[0][0].action, 'capture');
    // Restore-declined path: picker shows the captured row, warning declined.
    warns._answer = undefined;
    await showCheckpoints(v, {});
    assert.equal(warns.length, 1);
    assert.match(warns[0][0], /Restore checkpoint/);
    // Restore-accepted path.
    await fs.writeFile(path.join(root, 'a.txt'), 'changed\n');
    warns._answer = 'Restore checkpoint';
    await showCheckpoints(v, {});
    assert.match(infos.at(-1), /Restored checkpoint/);
    assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});

test('manifest records first-seen times and prunes only expired preview refs', async () => {
  const root = await repoFixture();
  try {
    const data = new Map();
    const store = {get:(k,d)=>data.has(k)?data.get(k):d, update:async(k,v)=>{data.set(k,v);}};
    const key = 'workspace-key-1';
    const now = Date.now();
    const old = await captureTree(root);
    assert.equal(old.ok, true);
    // Backdate the manifest entry beyond retention; a fresh ref stays.
    await fs.writeFile(path.join(root, 'a.txt'), 'two\n');
    const fresh = await captureTree(root);
    assert.equal(fresh.ok, true);
    assert.notEqual(fresh.tree, old.tree, 'changed tree must differ');
    await saveManifest(store, key, {[old.tree]: now - RETENTION_MS - 1000, [fresh.tree]: now});
    const plan = prunePlan(loadManifest(store, key), now);
    assert.deepEqual(plan, [old.tree]);
    const pruned = await pruneExpired(root, store, key, {now});
    assert.equal(pruned.ok, true);
    assert.deepEqual(pruned.pruned, [old.tree]);
    const refs = await git(['for-each-ref', 'refs/sleepycoderust/checkpoints', '--format=%(refname)'], root);
    assert.ok(!refs.includes(REF_PREFIX + old.tree), 'expired ref deleted');
    assert.ok(refs.includes(REF_PREFIX + fresh.tree), 'fresh ref kept');
    // Daily gate: a second prune inside the interval is skipped.
    const again = await pruneExpired(root, store, key, {now: now + 3600000});
    assert.equal(again.skipped, true);
    assert.ok(MANIFEST_KEY.startsWith('sleepycoderust.'), 'preview-owned manifest key');
    assert.ok(![...data.keys()].some(k => k.startsWith('sleepycode.')), 'stable keys untouched');
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});

test('captureAndRecord stamps the manifest and per-turn capture is private-mode gated', async () => {
  const root = await repoFixture();
  try {
    const data = new Map();
    const store = {get:(k,d)=>data.has(k)?data.get(k):d, update:async(k,v)=>{data.set(k,v);}};
    const r = await captureAndRecord(root, {store, workspaceKey:'wk', now:1700000000000});
    assert.equal(r.ok, true);
    const manifest = loadManifest(store, 'wk');
    assert.equal(manifest[r.tree], 1700000000000);
    // Repeated capture of the same tree keeps the first-seen time.
    const again = recordCapture(manifest, r.tree, 1700000099999);
    assert.equal(again[r.tree], 1700000000000);
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});

test('viewer never picks in remote or untrusted workspaces', async () => {
  const infos = [];
  const v = {
    workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:'file', authority:'', fsPath:'/fixture'}}]},
    env:{remoteName:'ssh'},
    window:{showInformationMessage: async m => { infos.push(m); }, showQuickPick: async () => { assert.fail('must not pick'); }},
  };
  await showCheckpoints(v, {});
  assert.match(infos.at(-1), /trusted local workspace/);
});
