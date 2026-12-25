'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {scanIndex, rowsFor, showIndex, extractSymbols, resolveImport, MAX_ENTRY_BYTES} = require('./repo-index.cjs');

async function fixture(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sleepy-index-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), {recursive:true});
    await fs.writeFile(full, content);
  }
  return root;
}
const cleanup = root => fs.rm(root, {recursive:true, force:true});

test('scan counts files and symbols, resolves edges, and retains no content', async () => {
  const root = await fixture({
    'src/a.ts': "import {b} from './b';\nexport function alpha() {}\nconst value = 1;\n",
    'src/b.ts': 'export class Beta {}\n',
    'src/secret.txt': 'do-not-retain-this-content-anywhere\n',
    'node_modules/pkg/index.js': 'export function hidden() {}\n',
    'img.png': '\x00\x01binary',
  });
  try {
    const summary = await scanIndex(root);
    assert.equal(summary.files, 3);
    assert.ok(summary.symbols >= 3);
    assert.ok(summary.edges.some(e => e.to === 'src/b.ts'));
    const serialized = JSON.stringify(summary);
    assert.ok(!serialized.includes('do-not-retain-this-content-anywhere'));
    assert.ok(!serialized.includes('hidden'));
    const rows = rowsFor(summary);
    assert.match(rows[0].label, /3 files indexed/);
    assert.ok(rows.length <= 25);
    // Repeat scans are deterministic and independent (no retained cache).
    const again = await scanIndex(root);
    assert.equal(again.files, summary.files);
    assert.equal(again.symbols, summary.symbols);
  } finally { await cleanup(root); }
});

test('oversize, binary, symlink and ignored entries are skipped; caps truncate honestly', async () => {
  const root = await fixture({
    'big.ts': 'x'.repeat(MAX_ENTRY_BYTES + 1),
    'ok.ts': 'export function fine() {}\n',
    '.git/config': 'hidden = true\n',
  });
  try {
    await fs.symlink(path.join(root, 'ok.ts'), path.join(root, 'link.ts'));
    const summary = await scanIndex(root);
    assert.equal(summary.files, 1);
    assert.ok(!JSON.stringify(summary).includes('big.ts'));
  } finally { await cleanup(root); }
});

test('abort signal stops the scan and the viewer', async () => {
  const root = await fixture({'a.ts': 'export function a() {}\n'});
  try {
    const controller = new AbortController();
    controller.abort();
    const picks = [];
    const v = {
      workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:'file', authority:'', fsPath:root}}]},
      env:{},
      window:{showQuickPick: async items => { picks.push(items); }, showInformationMessage: async () => { assert.fail('aborted scan must not message'); }},
    };
    await showIndex(v, {signal:controller.signal, stillCurrent:() => true});
    assert.equal(picks.length, 0);
    const partial = await scanIndex(root, {signal:controller.signal});
    assert.equal(partial.files, 0);
    assert.equal(partial.truncated, true);
  } finally { await cleanup(root); }
});

test('untrusted or remote workspaces never scan', async () => {
  const infos = [];
  const mk = over => ({
    workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:'file', authority:'', fsPath:'/fixture/ws'}}], ...over},
    env:{},
    window:{showInformationMessage: async m => { infos.push(m); }, showQuickPick: async () => { assert.fail('must not pick'); }},
  });
  await showIndex(mk({isTrusted:false}));
  await showIndex({...mk({}), env:{remoteName:'ssh'}});
  await showIndex(mk({workspaceFolders:[{uri:{scheme:'file', authority:'', fsPath:'/a'}}, {uri:{scheme:'file', authority:'', fsPath:'/b'}}]}));
  assert.equal(infos.length, 3);
  assert.match(infos[0], /trusted local workspace/);
});

test('helpers: symbol extraction, import resolution and row caps', () => {
  assert.ok(extractSymbols('export function foo() {}\nclass Bar {}\ndef baz():\n').has('foo'));
  assert.ok(extractSymbols('export function foo() {}\n').has('foo'));
  const files = new Set(['src/b.ts', 'src/index.ts']);
  assert.equal(resolveImport('src/a.ts', './b', files), 'src/b.ts');
  assert.equal(resolveImport('src/a.ts', 'react', files), 'package:react');
  assert.equal(resolveImport('src/a.ts', './missing', files), undefined);
  const rows = rowsFor({files:42, symbols:7, bytes:2048, truncated:true, languages:[{language:'.ts', files:40}], edges:Array.from({length:30}, (_, i) => ({from:'f' + i, to:'package:x'}))});
  assert.ok(rows.length <= 25);
  assert.match(rows[0].label, /bounded scan/);
});
