'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { previewLegacy, decodeExport, readSelected, LIMIT, SCHEME } = require('./bridge.cjs');
const fixture = '# ভোরের কথা\n\n_Exported 2025-05-03T01:02:03.456Z_\n\n## You\n\nকেমন আছো?\n\n## Assistant (synthetic)\n\nFine.\n\n## You\n\nA heading typed into the answer, not necessarily a new turn.\n';
const uri = fsPath => ({ scheme: 'file', authority: '', fsPath });
const disposable = callback => ({ dispose: callback });
async function scratch(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sleepy-legacy-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return name => path.join(directory, name);
}
function mock(choose, options = {}) {
  const logs = { picks: 0, prompts: 0, alerts: [], errors: [], displays: [], registered: 0, closed: 0, removed: 0 };
  let provider, onClose;
  const vscode = {
    env: { remoteName: options.remote },
    Uri: { from(parts) { return { ...parts, toString: () => parts.scheme + ':' + parts.path + '?' + parts.query }; } },
    languages: { async setTextDocumentLanguage(doc, languageId) {
      assert.equal(languageId, 'plaintext'); assert.notEqual(doc.languageId, 'plaintext');
      onClose?.(doc);
      return { ...doc, languageId };
    } },
    workspace: {
      registerTextDocumentContentProvider(scheme, p) {
        assert.equal(scheme, SCHEME); assert.equal(provider, undefined); provider = p;
        logs.registered++;
        return disposable(() => { provider = undefined; logs.removed++; });
      },
      onDidCloseTextDocument(cb) { onClose = cb; return disposable(() => { onClose = undefined; logs.closed++; }); },
      async openTextDocument(arg) {
        assert.equal(arg.scheme, SCHEME); assert.match(arg.path, /\.txt$/);
        if (options.failOpen) throw Error('private local path must not be logged');
        return { uri: arg, languageId: options.fileAssociation || 'plaintext', text: provider.provideTextDocumentContent(arg) };
      }
    },
    window: {
      async showOpenDialog(spec) {
        ++logs.picks;
        assert.equal(spec.canSelectMany, false); assert.equal(spec.canSelectFolders, false);
        return typeof choose === 'function' ? await choose() : choose;
      },
      async showWarningMessage(message, opts, action) {
        ++logs.prompts;
        assert.equal(opts.modal, true); assert.match(opts.detail, /not import chat history/); return options.cancel ? undefined : action;
      },
      async showInformationMessage(s) { logs.alerts.push(s); },
      async showErrorMessage(s) { logs.errors.push(s); },
      async showTextDocument(doc, spec) { logs.displays.push(doc); assert.equal(spec.preview, true); },
    },
  };
  return { vscode, logs, close(doc) { onClose?.(doc); }, provider() { return provider; } };
}
test('recognizes the old Markdown envelope without trusting speaker headings or interpreting markup', () => {
  const content = fixture + '\n[example](https://example.invalid/never-requested) <img src="file:///fiction">\n';
  assert.equal(decodeExport(Buffer.from(content)), content);
  assert.equal(decodeExport(Buffer.from('\uFEFF' + content.replaceAll('\n', '\r\n'))), content);
  assert.equal(decodeExport(Buffer.from('# T\n\n## Assistant\n\nAnswer\n')), '# T\n\n## Assistant\n\nAnswer\n');
  const invalid = ['# T', '# T\n\njust Markdown', '# T\n\n## Admin\nx', '# T\n\n## You\n\nbad\0text'];
  for (const x of invalid) assert.throws(() => decodeExport(Buffer.from(x)));
  assert.throws(() => decodeExport(Buffer.from([0x80,0xFF])));
});
test('accepts exact size, refuses overflow without silently truncating', () => {
  const start = '# T\n\n## You\n\n';
  const exact = Buffer.from(start + 'x'.repeat(LIMIT - Buffer.byteLength(start)));
  assert.equal(decodeExport(exact).length, LIMIT);
  assert.throws(() => decodeExport(Buffer.concat([exact, Buffer.from('x')])), /128 KiB/);
});
test('reads only the chosen regular Markdown file; rejects folders, remote schemes, aliases and oversized files', async t => {
  const f = await scratch(t);
  await fs.writeFile(f('chosen.md'), fixture); assert.equal(await readSelected(uri(f('chosen.md'))), fixture);
  await fs.mkdir(f('folder.md'));
  await assert.rejects(readSelected(uri(f('folder.md'))), /file itself/);
  await fs.writeFile(f('oversize.md'), Buffer.alloc(LIMIT + 1));
  await assert.rejects(readSelected(uri(f('oversize.md'))), /128 KiB/);
  await assert.rejects(readSelected({ scheme: 'vscode-remote', fsPath: f('chosen.md') }), /one local/);
  await assert.rejects(readSelected({ scheme: 'file', authority: 'another-host', fsPath: f('chosen.md') }), /one local/);
  await assert.rejects(readSelected(uri('relative.md')), /one local/);
  await assert.rejects(readSelected(uri(f('anything.db'))), /one local/);
});
test('symlink is rejected at the file boundary', async t => {
  const f = await scratch(t); await fs.writeFile(f('actual.md'), fixture);
  try { await fs.symlink(f('actual.md'), f('link.md')); }
  catch (e) { if (process.platform === 'win32' && e.code === 'EPERM') return t.skip('host lacks Windows symlink privilege'); throw e; }
  await assert.rejects(readSelected(uri(f('link.md'))), /file itself/);
});
test('picker and confirmation cancel without opening or mutating anything', async t => {
  const f = await scratch(t);
  const canceledPicker = mock(undefined);
  assert.equal(await previewLegacy(canceledPicker.vscode), false);
  assert.equal(canceledPicker.logs.prompts, 0); assert.equal(canceledPicker.logs.registered, 0);
  // The path does not exist. No error means the dialog cancellation preceded file access.
  const canceledConfirm = mock([uri(f('does not exist.md'))], {cancel:true});
  assert.equal(await previewLegacy(canceledConfirm.vscode), false);
  assert.equal(canceledConfirm.logs.prompts, 1); assert.deepEqual(canceledConfirm.logs.errors, []);
  assert.equal(canceledConfirm.logs.displays.length, 0); assert.equal(canceledConfirm.logs.registered, 0);
  const remote = mock([uri(f('not accessible.md'))], { remote:'ssh-remote' });
  assert.equal(await previewLegacy(remote.vscode), false); assert.equal(remote.logs.picks, 0);
});
test('read-only local virtual document, no original path in URI, unrelated close ignored and close releases text', async t => {
  const f = await scratch(t); const source = f('my personal name.md'); await fs.writeFile(source, fixture);
  const m = mock([uri(source)]);
  assert.equal(await previewLegacy(m.vscode), true);
  assert.equal(m.logs.displays.length, 1); assert.equal(m.logs.displays[0].text, fixture);
  const document = m.logs.displays[0]; const provider = m.provider();
  assert.equal(document.uri.scheme, SCHEME); assert.doesNotMatch(document.uri.toString(), /personal|private|\/Users\//);
  const other = { uri: { toString: ()=>'other:doc' } }; assert.equal(provider.provideTextDocumentContent(other.uri), '');
  m.close(other); assert.equal(m.logs.removed, 0);
  assert.equal(await previewLegacy(m.vscode), true); assert.equal(m.logs.picks, 1);
  assert.equal(await fs.readFile(source, 'utf8'), fixture);
  m.close(document);
  assert.equal(provider.provideTextDocumentContent(document.uri), ''); assert.equal(m.logs.closed, 1); assert.equal(m.logs.removed, 1);
  assert.equal(await previewLegacy(m.vscode), true); assert.equal(m.logs.picks, 2);
  m.close(m.logs.displays.at(-1));
});
test('failed opens release providers and do not expose content or path in error diagnostics', async t => {
  const f = await scratch(t); const original = f('a-private-name.md'); await fs.writeFile(original, fixture);
  const m = mock([uri(original)], {failOpen:true});
  assert.equal(await previewLegacy(m.vscode), false); assert.equal(m.logs.removed, 1); assert.equal(m.logs.closed, 0); // no close listener installed before open succeeds
  assert.deepEqual(m.logs.errors, ['Could not open this export. The original was not changed.']);
  assert.equal(await fs.readFile(original, 'utf8'), fixture);
});
test('concurrent invocations cannot create two pickers or register overlapping providers', async () => {
  let release; const m = mock(() => new Promise(done => { release = done; }));
  const first = previewLegacy(m.vscode);
  assert.equal(await previewLegacy(m.vscode), false); assert.equal(m.logs.picks, 1);
  release(undefined); assert.equal(await first, false); assert.equal(m.logs.registered, 0);
});

test('an overridden .txt association is changed to plaintext before showing the document', async t => {
  const f = await scratch(t); const source = f('example.md'); await fs.writeFile(source, fixture);
  const m = mock([uri(source)], {fileAssociation:'markdown'});
  assert.equal(await previewLegacy(m.vscode), true);
  assert.equal(m.logs.displays[0].languageId, 'plaintext'); assert.equal(m.logs.displays[0].text, fixture);
  assert.equal(m.logs.removed, 0); m.close(m.logs.displays[0]); assert.equal(m.logs.removed, 1);
});
