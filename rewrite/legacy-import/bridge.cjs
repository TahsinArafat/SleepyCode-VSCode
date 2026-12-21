'use strict';

// This module is required on demand by the VS Code command. Its only input is a
// Markdown export the user selected; it never enumerates a profile or workspace.
const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const LIMIT = 128 * 1024;
const SCHEME = 'sleepycode-legacy-readonly';
const opened = new WeakMap();
const busy = new WeakSet();
let serial = 0;

class PreviewError extends Error {}
function refuse(message) { throw new PreviewError(message); }
function checkSize(size) {
  if (size > LIMIT) refuse('This export is larger than 128 KiB. No part was loaded; open the original as plain text instead.');
}
function decodeExport(bytes) {
  checkSize(bytes.length);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { refuse('Choose a UTF-8 Markdown export from SleepyCode 0.11.1.'); }
  const normalized = text.replace(/\r\n?/g, '\n');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized))
    refuse('This file contains binary or control data, not a plain-text export.');
  // The exporter uses optional ISO timestamp and plaintext speaker headings.
  // This recognizes the file format only; ANYONE can write these characters.
  // Do not extract model roles, follow URLs, render Markdown or replay actions.
  const header = /^# [^\n]+\n\n(?:_Exported \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z_\n\n)?## (?:You|Assistant(?: \([^\n]*\))?)(?:\n|$)/u;
  if (!header.test(normalized))
    refuse('This is not a nonempty SleepyCode 0.11.1 conversation export. In the old sidebar choose More → Export Conversation.');
  return normalized;
}
function filePath(uri) {
  if (!uri || uri.scheme !== 'file' || uri.authority || typeof uri.fsPath !== 'string' ||
      !path.isAbsolute(uri.fsPath) || /^[/\\]{2}/.test(uri.fsPath) ||
      path.extname(uri.fsPath).toLowerCase() !== '.md')
    refuse('Choose one local .md export, not a remote document or settings database.');
  return uri.fsPath;
}
async function readSelected(uri) {
  const selected = filePath(uri);
  const initial = await fs.promises.lstat(selected);
  if (!initial.isFile() || initial.isSymbolicLink())
    refuse('Choose the Markdown file itself, not a link, device or folder.');
  checkSize(initial.size);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const handle = await fs.promises.open(selected, flags);
  try {
    const before = await handle.stat();
    if (!before.isFile() || initial.dev !== before.dev || initial.ino !== before.ino)
      refuse('The selected file changed. Choose it again.');
    checkSize(before.size);
    // Allocate at most limit + 1 even if the selected file grows after stat.
    const storage = Buffer.alloc(Math.min(before.size + 1, LIMIT + 1));
    let used = 0;
    while (used < storage.length) {
      const { bytesRead } = await handle.read(storage, used, storage.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = await handle.stat();
    checkSize(used);
    if (used !== before.size || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
      refuse('The export changed while opening. Choose it again.');
    return decodeExport(storage.subarray(0, used));
  } finally {
    await handle.close();
  }
}
async function showReadOnly(vscode, text) {
  const uri = vscode.Uri.from({ scheme: SCHEME, path: '/Legacy conversation.txt', query: 'preview=' + (++serial) });
  const key = uri.toString();
  const state = { document: null };
  let registered, closed, disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (opened.get(vscode) === state) opened.delete(vscode);
    text = '';
    state.document = null;
    if (closed) closed.dispose();
    if (registered) registered.dispose();
  }
  try {
    registered = vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      provideTextDocumentContent: candidate => candidate.toString() === key && !disposed ? text : '',
    });
    let document = await vscode.workspace.openTextDocument(uri);
    // Even a user-defined *.txt file association must not turn an export into a
    // markup/code editor. setTextDocumentLanguage emits a close/open pair; start
    // the lifetime listener after it finishes so it does not release our text.
    if (document.languageId !== 'plaintext') {
      document = await vscode.languages.setTextDocumentLanguage(document, 'plaintext');
    }
    if (document.isClosed) { dispose(); return false; }
    closed = vscode.workspace.onDidCloseTextDocument(doc => {
      if (doc.uri.toString() === key) dispose();
    });
    state.document = document;
    opened.set(vscode, state);
    await vscode.window.showTextDocument(document, { preview: true });
    return true;
  } catch (error) {
    dispose();
    throw error;
  }
}
async function previewLegacy(vscode) {
  // Native filesystem access belongs to the extension HOST. A picker in SSH/WSL
  // must not silently resolve a client path on a different host, or vice versa.
  if (vscode.env.remoteName) {
    await vscode.window.showInformationMessage('Open a local desktop VS Code window to preview an old SleepyCode export. Nothing was opened.');
    return false;
  }
  if (busy.has(vscode)) return false;
  busy.add(vscode);
  try {
    const old = opened.get(vscode);
    if (old && old.document) {
      await vscode.window.showTextDocument(old.document, { preview: true });
      await vscode.window.showInformationMessage('Close the current transcript preview to choose another export.');
      return true;
    }
    const uris = await vscode.window.showOpenDialog({
      title: 'Preview a SleepyCode legacy Markdown export',
      openLabel: 'Choose export', canSelectFiles: true, canSelectFolders: false,
      canSelectMany: false, filters: { 'Markdown export': ['md'] },
    });
    if (!uris || uris.length !== 1) return false;
    filePath(uris[0]); // Validate selection without opening it.
    const action = 'Open read-only preview';
    const choice = await vscode.window.showWarningMessage(
      'Open this conversation as private, read-only plain text?',
      { modal: true, detail: 'Exports can contain personal text, filenames and tool summaries. This preview reads only the selected file, up to 128 KiB. It does not import chat history, contact a model, run tools or modify the file.' },
      action,
    );
    if (choice !== action) return false;
    return await showReadOnly(vscode, await readSelected(uris[0]));
  } catch (error) {
    await vscode.window.showErrorMessage(error instanceof PreviewError ? error.message : 'Could not open this export. The original was not changed.');
    return false;
  } finally { busy.delete(vscode); }
}
module.exports = { previewLegacy, decodeExport, readSelected, LIMIT, SCHEME };
