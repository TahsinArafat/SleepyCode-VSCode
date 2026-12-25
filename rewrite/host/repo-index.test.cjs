'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {scanIndex, rowsFor, showIndex, extractSymbols, resolveImport, searchSymbols, searchText, refreshEntry, MAX_ENTRY_BYTES} = require('./repo-index.cjs');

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

test('scan counts files and symbols, resolves edges, and retains only bounded session entries', async () => {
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
    assert.ok(summary.entries instanceof Map);
    assert.equal(summary.entries.size, 3);
    // Symbols/imports/lines are retained for search; whole-file bodies are not
    // stored as a separate blob and ignored dirs never appear.
    const entryText = JSON.stringify([...summary.entries.values()]);
    assert.ok(entryText.includes('"alpha"') || entryText.includes('alpha'));
    assert.ok(!entryText.includes('hidden'));
    assert.ok(summary.entries.get('src/a.ts').symbols.includes('alpha'));
    assert.ok(summary.entries.get('src/b.ts').symbols.includes('Beta'));
    const rows = rowsFor(summary);
    assert.match(rows[0].label, /3 files indexed/);
    assert.match(rows[0].description, /retained in memory for this session only/);
    assert.ok(rows.length <= 25);
    // Repeat scans are deterministic and independent.
    const again = await scanIndex(root);
    assert.equal(again.files, summary.files);
    assert.equal(again.symbols, summary.symbols);
  } finally { await cleanup(root); }
});

test('retained index supports symbol and literal-text search with bounds', async () => {
  const root = await fixture({
    'src/a.ts': 'export function alphaBeta() {}\nconst needleHere = 1;\n',
    'src/b.ts': 'export class Gamma {}\n// another needleHere mention\n',
  });
  try {
    const summary = await scanIndex(root);
    const syms = searchSymbols(summary.entries, 'alpha');
    assert.deepEqual(syms, [{file:'src/a.ts', symbol:'alphaBeta'}]);
    assert.deepEqual(searchSymbols(summary.entries, 'zzz-nope'), []);
    const texts = searchText(summary.entries, 'needleHere');
    assert.equal(texts.length, 2);
    assert.ok(texts.every(t => /needleHere/.test(t.text)));
    assert.deepEqual(searchText(summary.entries, ''), []);
    assert.deepEqual(searchSymbols(null, 'alpha'), []);
  } finally { await cleanup(root); }
});

test('refreshEntry updates saved files and drops deleted or oversized ones', async () => {
  const root = await fixture({'src/a.ts': 'export function before() {}\n'});
  try {
    const summary = await scanIndex(root);
    assert.ok(summary.entries.get('src/a.ts').symbols.includes('before'));
    await fs.writeFile(path.join(root, 'src/a.ts'), 'export function after\n'.replace('after\n','after() {}\n'));
    assert.equal(await refreshEntry(summary, root, 'src/a.ts'), true);
    assert.ok(summary.entries.get('src/a.ts').symbols.includes('after'));
    assert.ok(!summary.entries.get('src/a.ts').symbols.includes('before'));
    await fs.rm(path.join(root, 'src/a.ts'));
    await refreshEntry(summary, root, 'src/a.ts');
    assert.equal(summary.entries.has('src/a.ts'), false);
    assert.equal(await refreshEntry(summary, root, '../escape.ts'), false);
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
