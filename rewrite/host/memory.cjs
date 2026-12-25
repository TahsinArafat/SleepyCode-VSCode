'use strict';
// Preview project memory: the workspace `.sleepycode/memory.md` file.
// Same relative path as stable so a workspace keeps one memory file, but the
// preview never writes it on send — it only reads (bounded) for context and
// opens/seeds it on the explicit Memory command. Injection is opt-in via the
// preview setting and happens only in a trusted local workspace.
const path = require('node:path');
const fs = require('node:fs/promises');

const MEMORY_RELATIVE_PATH = '.sleepycode/memory.md';
const MAX_MEMORY_BYTES = 24 * 1024;
const INJECT_BYTES = 8 * 1024;
const DEFAULT_MEMORY = '# SleepyCode project memory\n\nKeep durable project decisions, conventions, and user preferences here. Do not store secrets.\n';

function memoryFsPath(root) {
  return path.join(root, '.sleepycode', 'memory.md');
}

function isFileUri(uri) {
  return !!uri && uri.scheme === 'file' && !uri.authority;
}

function trustedRoot(v) {
  if (!v?.workspace?.isTrusted) return null;
  if (v?.env?.remoteName) return null;
  const folders = v?.workspace?.workspaceFolders;
  if (!Array.isArray(folders) || folders.length !== 1) return null;
  const uri = folders[0]?.uri;
  if (!isFileUri(uri) || typeof uri.fsPath !== 'string' || !path.isAbsolute(uri.fsPath)) return null;
  return uri.fsPath;
}

function memoryEnabled(v) {
  try { return v?.workspace?.getConfiguration?.('sleepycoderust')?.get?.('memoryContext', false) === true; }
  catch { return false; }
}

async function readProjectMemory(root, deps = {}) {
  const readFile = deps.readFile || fs.readFile;
  const file = memoryFsPath(root);
  let stat;
  try { stat = await (deps.stat || fs.stat)(file); }
  catch { return ''; }
  if (!stat.isFile() || stat.size > MAX_MEMORY_BYTES) return '';
  let text;
  try { text = (await readFile(file)).toString('utf8'); }
  catch { return ''; }
  return text.slice(0, MAX_MEMORY_BYTES).trim();
}

function injectable(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= INJECT_BYTES) return text;
  // Bound on UTF-8 bytes without splitting a code point.
  let end = INJECT_BYTES;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

async function writeProjectMemory(root, content, deps = {}) {
  const text = typeof content === 'string' ? content.trim().slice(0, MAX_MEMORY_BYTES) : '';
  const dir = path.join(root, '.sleepycode');
  await (deps.mkdir || fs.mkdir)(dir, {recursive:true, mode:0o700});
  const file = memoryFsPath(root);
  const body = text ? (text.endsWith('\n') ? text : text + '\n') : DEFAULT_MEMORY;
  await (deps.writeFile || fs.writeFile)(file, body, {encoding:'utf8', mode:0o600});
  return file;
}

async function openProjectMemory(v, deps = {}) {
  const root = trustedRoot(v);
  if (!root) {
    await v.window.showInformationMessage?.('Open a trusted local workspace folder first.');
    return false;
  }
  const uri = v.Uri?.joinPath ? v.Uri.joinPath({fsPath:root}, '.sleepycode', 'memory.md') : null;
  const file = memoryFsPath(root);
  try {
    await (deps.stat || fs.stat)(file);
  } catch {
    await writeProjectMemory(root, '', deps);
  }
  if (v.workspace?.openTextDocument && v.window?.showTextDocument) {
    const doc = await v.workspace.openTextDocument(uri || {fsPath:file});
    await v.window.showTextDocument(doc, {preview:false});
  }
  return true;
}

module.exports = {MEMORY_RELATIVE_PATH, MAX_MEMORY_BYTES, INJECT_BYTES, DEFAULT_MEMORY, memoryFsPath, trustedRoot, memoryEnabled, readProjectMemory, injectable, writeProjectMemory, openProjectMemory};
