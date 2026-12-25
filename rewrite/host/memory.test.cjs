'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {MEMORY_RELATIVE_PATH, MAX_MEMORY_BYTES, INJECT_BYTES, memoryFsPath, trustedRoot, memoryEnabled, readProjectMemory, injectable, writeProjectMemory, openProjectMemory} = require('./memory.cjs');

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

test('openProjectMemory without a trusted folder explains and creates nothing', async () => {
  const infos = [];
  const v = {workspace:{isTrusted:false, workspaceFolders:[]}, window:{showInformationMessage: async m => { infos.push(m); }}, env:{}};
  assert.equal(await openProjectMemory(v), false);
  assert.match(infos.at(-1), /trusted local workspace/);
});
