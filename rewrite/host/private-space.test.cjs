'use strict';
// All I/O is confined to disposable fixtures. No installed extension,
// workspace profile, SecretStorage, native child, or network is involved.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PrivateSpace, PrivateSpaceError, validScopeId} = require('./private-space.cjs');

const A = '00000000-aaaa-4bbb-8ccc-000000000001';
const B = '00000000-aaaa-4bbb-9ccc-000000000002';
const C = '00000000-aaaa-4bbb-acc0-000000000003';
const DATA = 'rust-conversation-v1.json';
const NAMESPACE = 'sleepycoderust-private-v1';
const badStorage = e => e instanceof PrivateSpaceError && e.code==='storage' &&
  e.message==='Private local conversation storage is unavailable.';
const badScope = e => e instanceof PrivateSpaceError && e.code==='invalid_scope';
const windows = process.platform==='win32';
const mkdir = p => fs.mkdir(p, {mode:0o700});
const linkDir = (target, name) => fs.symlink(target, name, windows ? 'junction' : 'dir');
async function absent(p) {
  await assert.rejects(fs.lstat(p), {code:'ENOENT'});
}
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sleepy-scope-fixture-')));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const anchor = path.join(root,'workspace'), storage = path.join(anchor,'extension');
  await mkdir(anchor);
  return {root,anchor,storage,parent:path.join(storage,NAMESPACE),space:id=>new PrivateSpace(storage,id)};
}

test('namespace plan is lazy, immutable, and keeps state markers separate', async t => {
  const f = await fixture(t);
  for (const name of ['lstat','realpath','open','mkdir','readdir','opendir','readFile','writeFile'])
    t.mock.method(fs,name,() => assert.fail('Loading a scope plan must not touch the disk'));
  try {
    const a = f.space(A), b = f.space(B), volatile = new PrivateSpace(undefined,C);
    assert.equal(a.path,path.join(f.storage,NAMESPACE,A));
    assert.equal(b.path,path.join(f.storage,NAMESPACE,B));
    assert.equal(a.markerKey,'sleepycoderust.private.activeThread.v1.'+A);
    assert.notEqual(a.markerKey,b.markerKey);
    assert.throws(() => {a.path=b.path;},TypeError);
    assert.throws(() => {a.markerKey=b.markerKey;},TypeError);
    assert.equal(volatile.path,undefined);
    assert.equal(await volatile.prepare(),false);
    await assert.rejects(volatile.prepare({create:true}),badStorage);
  } finally { t.mock.restoreAll(); }
  await absent(f.storage);
});

test('only a lowercase canonical UUIDv4 and local normalized absolute storage are accepted', async t => {
  const {storage} = await fixture(t);
  for (const id of [A,B,C,'00000000-aaaa-4bbb-bccc-000000000004']) assert.equal(validScopeId(id),true);
  for (const bad of [undefined,null,{},'','scope',A.toUpperCase(),A+'\n',' '+A,A+' ',
    A.replace('-4bbb-','-1bbb-'),A.replace('-8ccc-','-7ccc-'),A.replace('-8ccc-','-cccc-'),
    '../'+A,A+'/sub','user@example.invalid']) {
    assert.equal(validScopeId(bad),false);
    assert.throws(() => new PrivateSpace(storage,bad),badScope);
  }
  const sep = path.sep;
  for (const bad of [null,0,{},'','relative','file:///some/dir',storage+sep,storage+sep+sep+'child',
    storage+sep+'..'+sep+'else',storage+sep+'.'+sep+'else',storage+'\0',path.parse(storage).root,
    'Z:extension','\\\\server\\share\\dir','\\\\?\\C:\\Users\\Profile'])
    assert.throws(() => new PrivateSpace(bad,A),badStorage);
  if (windows) for (const bad of [storage+':alias',storage+'.',storage+' ',storage+'\\CON\\child',storage+'\\x*'])
    assert.throws(() => new PrivateSpace(bad,A),badStorage);
});

test('an absent scope is a read miss; create never creates missing VS Code ancestors', async t => {
  const f = await fixture(t);
  const a = f.space(A);
  assert.equal(await a.prepare(),false);
  assert.equal(await a.prepare({create:false}),false);
  await assert.rejects(a.prepare({create:'true'}),badStorage);
  await absent(f.storage);
  const missing = path.join(f.root,'missing-vscode-parent');
  const unknown = new PrivateSpace(path.join(missing,'extension'),B);
  assert.equal(await unknown.prepare(),false);
  await assert.rejects(unknown.prepare({create:true}),badStorage);
  await absent(missing);
});

test('explicit creation inspects only the exact account chain; same file names do not share state', async t => {
  const f = await fixture(t);
  await mkdir(f.storage); await mkdir(f.parent);
  const a = f.space(A), b = f.space(B);
  await mkdir(b.path);
  await fs.writeFile(path.join(b.path,DATA),'fixture account B');
  await fs.writeFile(path.join(f.storage,DATA),'fixture legacy data');
  const allowed = new Set([f.anchor,f.storage,f.parent,a.path]);
  const observed = [];
  for (const name of ['lstat','realpath','open','mkdir']) {
    const actual = fs[name];
    t.mock.method(fs,name,(p,...args) => {
      observed.push([name,p]);
      assert(allowed.has(p),'No sibling, old storage, or content path may be inspected');
      return actual(p,...args);
    });
  }
  for (const name of ['readdir','opendir','readFile','writeFile','chmod','rm'])
    t.mock.method(fs,name,() => assert.fail('PrivateSpace does not read/write contents, scan, or clean up'));
  try {
    assert.equal(await a.prepare(),false);
    assert(observed.every(([name]) => name!=='mkdir'));
    assert.equal(await a.prepare({create:true}),true);
    assert.equal(await a.prepare(),true);
    assert.deepEqual(observed.filter(([name]) => name==='mkdir'),[['mkdir',a.path]]);
  } finally { t.mock.restoreAll(); }
  await fs.writeFile(path.join(a.path,DATA),'fixture account A');
  assert.equal(await f.space(A).prepare(),true);
  assert.equal(await f.space(B).prepare(),true);
  assert.equal(await fs.readFile(path.join(a.path,DATA),'utf8'),'fixture account A');
  assert.equal(await fs.readFile(path.join(b.path,DATA),'utf8'),'fixture account B');
  assert.equal(await fs.readFile(path.join(f.storage,DATA),'utf8'),'fixture legacy data');
});

test('concurrent initialization accepts the same private identity without creating other scopes', async t => {
  const f = await fixture(t), same=f.space(A);
  const promises = [...Array.from({length:4},() => same.prepare({create:true})),
    ...Array.from({length:4},() => f.space(A).prepare({create:true})),
    ...Array.from({length:4},() => f.space(B).prepare({create:true}))];
  assert.deepEqual(await Promise.all(promises),Array(12).fill(true));
  assert.equal(await f.space(C).prepare(),false);
  await absent(f.space(C).path);
  assert.deepEqual((await fs.readdir(f.storage)).sort(),[NAMESPACE]);
  assert.deepEqual((await fs.readdir(f.parent)).sort(),[A,B]);
  if (!windows) for (const p of [f.storage,f.parent,f.space(A).path,f.space(B).path])
    assert.equal((await fs.stat(p)).mode&0o777,0o700);
});

test('normal managed root modes are allowed but writable or overexposed directories fail closed', {skip:windows}, async t => {
  const f = await fixture(t), a=f.space(A);
  await mkdir(f.storage);
  await fs.chmod(f.storage,0o755);
  assert.equal(await a.prepare({create:true}),true);
  assert.equal((await fs.stat(f.storage)).mode&0o777,0o755);
  for (const [target, mode, original] of [
    [f.anchor,0o777,0o700], [f.storage,0o775,0o755], [f.parent,0o755,0o700], [a.path,0o750,0o700]
  ]) {
    await fs.chmod(target,mode);
    await assert.rejects(f.space(A).prepare(),badStorage);
    await assert.rejects(f.space(A).prepare({create:true}),badStorage);
    assert.equal((await fs.stat(target)).mode&0o777,mode,'Never chmod unrelated or preexisting directories');
    await fs.chmod(target,original);
  }
  assert.equal(await a.prepare(),true);
});

test('linked anchors, storage, namespace and scope are rejected without touching their target', async t => {
  for (const level of ['anchor','root','parent','scope','ancestor']) await t.test(level,async child => {
    const f = await fixture(child), safe = path.join(f.root,'fixture-target');
    await mkdir(safe);
    let a = f.space(A), occupied;
    if (level==='anchor') { await fs.rmdir(f.anchor); occupied=f.anchor; }
    if (level==='root') occupied=f.storage;
    if (level==='parent') { await mkdir(f.storage); occupied=f.parent; }
    if (level==='scope') { await mkdir(f.storage); await mkdir(f.parent); occupied=a.path; }
    if (level==='ancestor') {
      await mkdir(path.join(safe,'inside'));
      occupied=path.join(f.root,'via');
      a = new PrivateSpace(path.join(occupied,'inside','extension'),A);
    }
    await linkDir(safe, occupied);
    await assert.rejects(a.prepare(),badStorage);
    await assert.rejects(a.prepare({create:true}),badStorage);
    assert.deepEqual(await fs.readdir(safe),level==='ancestor'?['inside']:[]);
    if (level==='ancestor') assert.deepEqual(await fs.readdir(path.join(safe,'inside')),[]);
  });
});

test('a hard-linked regular file cannot act as a private directory', async t => {
  const f = await fixture(t), a = f.space(A);
  const outside = path.join(f.root,'fixture-file');
  await mkdir(f.storage); await mkdir(f.parent);
  await fs.writeFile(outside,'fictional content');
  await fs.link(outside,a.path);
  assert.equal((await fs.lstat(a.path)).nlink,2);
  await assert.rejects(a.prepare(),badStorage);
  await assert.rejects(a.prepare({create:true}),badStorage);
  assert.equal(await fs.readFile(outside,'utf8'),'fictional content');
});

test('an open scope rejects vanished or replaced identities instead of silently reopening them', async t => {
  const f = await fixture(t), a=f.space(A);
  assert.equal(await a.prepare({create:true}),true);
  const displaced=path.join(f.root,'displaced');
  await fs.rename(a.path,displaced);
  await assert.rejects(a.prepare(),badStorage);
  await assert.rejects(a.prepare({create:true}),badStorage);
  await absent(a.path);
  await mkdir(a.path);
  await assert.rejects(a.prepare(),badStorage);
  assert.equal(await f.space(A).prepare(),true,'A fresh instance validates a new canonical directory');
});

test('a local directory identity change during validation is detected and never used', async t => {
  const f = await fixture(t), a=f.space(A);
  const target=path.join(f.root,'outside'), moved=path.join(f.root,'moved');
  await mkdir(target);
  assert.equal(await a.prepare({create:true}),true);
  const realpath=fs.realpath;
  let changed=false;
  t.mock.method(fs,'realpath',async (p,...args)=>{
    const original=await realpath(p,...args);
    if (!changed && p===a.path) {
      changed=true;
      await fs.rename(a.path,moved);
      await linkDir(target,a.path);
    }
    return original;
  });
  try { await assert.rejects(a.prepare(),badStorage); }
  finally { t.mock.restoreAll(); }
  assert.equal(changed,true);
  assert.deepEqual(await fs.readdir(target),[]);
});

test('unexpected filesystem failures do not leak the workspace path', async t => {
  const f = await fixture(t);
  t.mock.method(fs,'lstat',() => {throw Object.assign(new Error(f.storage),{code:'EACCES'});});
  try { await assert.rejects(f.space(A).prepare({create:true}),badStorage); }
  finally { t.mock.restoreAll(); }
  await absent(f.storage);
});
