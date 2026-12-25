'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {MEMORY_RELATIVE_PATH, MAX_MEMORY_BYTES, INJECT_BYTES, memoryFsPath, trustedRoot, memoryEnabled, readProjectMemory, injectable, writeProjectMemory, openProjectMemory, updateProjectMemory} = require('./memory.cjs');

async function tmpRoot() { return fs.mkdtemp(path.join(os.tmpdir(), 'sleepy-memory-')); }
const fileUri = p => ({scheme:'file', authority:'', fsPath:p, toString:() => 'file://' + p});

test('memory path, defaults and bounds match stable semantics', async () => {
  assert.equal(MEMORY_RELATIVE_PATH, '.sleepycode/memory.md');
  const root = await tmpRoot();
  try {
    assert.equal(memoryFsPath(root), path.join(root, '.sleepycode', 'memory.md'));
    assert.equal(await readProjectMemory(root), '');
    await writeProjectMemory(root, '  durable decision  ');
    const read = await readProjectMemory(root);
    assert.equal(read, 'durable decision');
    assert.ok((await fs.stat(memoryFsPath(root))).size > 0);
    // Injection bound is 8 KiB on UTF-8 bytes.
    const long = 'x'.repeat(INJECT_BYTES + 100);
    assert.ok(Buffer.byteLength(injectable(long)) <= INJECT_BYTES);
    assert.equal(injectable('   '), '');
    // Oversize files are ignored rather than truncated into context.
    await fs.writeFile(memoryFsPath(root), 'y'.repeat(MAX_MEMORY_BYTES + 1));
    assert.equal(await readProjectMemory(root), '');
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});

test('trustedRoot requires exactly one trusted local folder', () => {
  const root = '/fixture/ws';
  assert.equal(trustedRoot({workspace:{isTrusted:true, workspaceFolders:[{uri:fileUri(root)}]}, env:{}}), root);
  assert.equal(trustedRoot({workspace:{isTrusted:false, workspaceFolders:[{uri:fileUri(root)}]}, env:{}}), null);
  assert.equal(trustedRoot({workspace:{isTrusted:true, workspaceFolders:[{uri:fileUri(root)}]}, env:{remoteName:'ssh'}}), null);
  assert.equal(trustedRoot({workspace:{isTrusted:true, workspaceFolders:[{uri:fileUri(root)}, {uri:fileUri(root + '2')}]}, env:{}}), null);
  assert.equal(trustedRoot({workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:'vscode-remote', authority:'h', fsPath:root}}]}, env:{}}), null);
  assert.equal(trustedRoot({workspace:{isTrusted:true, workspaceFolders:[]}, env:{}}), null);
});

test('memoryEnabled reads only the preview setting and defaults off', () => {
  const v = on => ({workspace:{getConfiguration:section => {
    assert.equal(section, 'sleepycoderust');
    return {get:(k, f) => k === 'memoryContext' ? on : f};
  }}});
  assert.equal(memoryEnabled(v(true)), true);
  assert.equal(memoryEnabled(v(false)), false);
  assert.equal(memoryEnabled({workspace:{getConfiguration(){ throw Error('boom'); }}}), false);
});

test('openProjectMemory seeds the template once and opens the document', async () => {
  const root = await tmpRoot();
  try {
    const opened = [];
    const v = {
      workspace:{
        isTrusted:true, workspaceFolders:[{uri:fileUri(root)}],
        openTextDocument: async uri => { opened.push(uri); return {uri, getText:() => ''}; },
      },
      window:{showTextDocument: async doc => { opened.push(doc); }, showInformationMessage: async () => { assert.fail('must not warn'); }},
      env:{},
    };
    assert.equal(await openProjectMemory(v), true);
    const content = await fs.readFile(memoryFsPath(root), 'utf8');
    assert.match(content, /SleepyCode project memory/);
    assert.match(content, /Do not store secrets/);
    assert.equal(opened.length, 2);
    // Second open does not overwrite existing content.
    await fs.writeFile(memoryFsPath(root), 'user edited\n');
    await openProjectMemory(v);
    assert.equal(await fs.readFile(memoryFsPath(root), 'utf8'), 'user edited\n');
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});

function updateHost(root, {input, applyVia, mutateDuring}) {
  const infos = [], warns = [];
  const v = {
    workspace:{
      isTrusted:true, workspaceFolders:[{uri:fileUri(root)}],
      registerTextDocumentContentProvider: () => ({dispose(){}}),
    },
    env:{},
    Uri:{parse: s => ({toString: () => s})},
    commands:{executeCommand: async id => { assert.equal(id, 'vscode.diff'); if (mutateDuring) await mutateDuring(); return true; }},
    window:{
      showInputBox: async () => input,
      showInformationMessage: async (m, ...btns) => { infos.push(m); return btns.includes('Apply update') ? applyVia : undefined; },
      showWarningMessage: async (m, o, btn) => { warns.push([m, btn]); return btn; },
      showTextDocument: async () => {},
    },
  };
  return {v, infos, warns};
}

test('reviewed update writes only on Apply and re-checks for change races', async () => {
  const root = await tmpRoot();
  try {
    await writeProjectMemory(root, 'old decision\n');
    // Apply path.
    let h = updateHost(root, {input:'new decision\n', applyVia:'Apply update'});
    assert.equal((await updateProjectMemory(h.v)).status, 'updated');
    assert.equal(await readProjectMemory(root), 'new decision');
    // Explicit Discard at the diff prompt cancels with no write and no modal.
    h = updateHost(root, {input:'discarded text\n', applyVia:'Discard'});
    assert.equal((await updateProjectMemory(h.v)).status, 'cancelled');
    assert.equal(h.warns.length, 0, 'discard never falls through to a second prompt');
    assert.equal(await readProjectMemory(root), 'new decision');
    // Cancelled input writes nothing.
    h = updateHost(root, {input:undefined, applyVia:'Apply update'});
    assert.equal((await updateProjectMemory(h.v)).status, 'cancelled');
    assert.equal(await readProjectMemory(root), 'new decision');
    // Unchanged input is a no-op.
    h = updateHost(root, {input:'new decision\n', applyVia:'Apply update'});
    assert.equal((await updateProjectMemory(h.v)).status, 'unchanged');
    // Race: file changes during review -> conflict, no write.
    h = updateHost(root, {input:'raced text\n', applyVia:'Apply update',
      mutateDuring: async () => { await fs.writeFile(memoryFsPath(root), 'someone else\n'); }});
    assert.equal((await updateProjectMemory(h.v)).status, 'conflict');
    assert.equal(await readProjectMemory(root), 'someone else');
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});

test('update without a trusted folder writes nothing', async () => {
  const infos = [];
  const v = {workspace:{isTrusted:false, workspaceFolders:[]}, env:{}, window:{showInformationMessage: async m => { infos.push(m); }, showInputBox: async () => { assert.fail('must not prompt'); }}};
  assert.equal((await updateProjectMemory(v)).status, 'no-root');
  assert.match(infos.at(-1), /trusted local workspace/);
});

test('openProjectMemory without a trusted folder explains and creates nothing', async () => {
  const infos = [];
  const v = {workspace:{isTrusted:false, workspaceFolders:[]}, window:{showInformationMessage: async m => { infos.push(m); }}, env:{}};
  assert.equal(await openProjectMemory(v), false);
  assert.match(infos.at(-1), /trusted local workspace/);
});
