'use strict';
// Preview project memory: the workspace `.sleepycode/memory.md` file.
// Same relative path as stable so a workspace keeps one memory file, but the
// preview never writes it on send — it only reads (bounded) for context and
// opens/seeds it on the explicit Memory command. Injection is opt-in via the
// preview setting and happens only in a trusted local workspace. Updates go
// through a diff-reviewed flow (before/after in the editor, explicit Apply)
// with a change re-check, mirroring stable's reviewEdit; there is no model
// memory tool in the preview.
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

const PREVIEW_SCHEME = 'sleepycoderust-memory-preview';

async function updateProjectMemory(v, deps = {}) {
  const root = trustedRoot(v);
  if (!root) {
    await v.window.showInformationMessage?.('Open a trusted local workspace folder first.');
    return {status:'no-root'};
  }
  const file = memoryFsPath(root);
  const stat = deps.stat || fs.stat;
  const readFile = deps.readFile || fs.readFile;
  let before = '';
  try {
    const st = await stat(file);
    if (st.isFile() && st.size <= MAX_MEMORY_BYTES) before = (await readFile(file)).toString('utf8');
  } catch { /* absent memory starts empty */ }
  const input = await v.window.showInputBox?.({
    title:'SleepyCode Rust: update project memory',
    prompt:'Replacement content for .sleepycode/memory.md (you will review a diff before anything is written)',
    value: before,
    ignoreFocusOut:false,
  });
  if (typeof input !== 'string') return {status:'cancelled'};
  const after = String(input).trim().slice(0, MAX_MEMORY_BYTES);
  if (after === before.trim()) return {status:'unchanged'};
  if (!after) {
    const yes = await v.window.showWarningMessage?.('Write an empty replacement for .sleepycode/memory.md? (This restores the starter template.)', {modal:true}, 'Write empty');
    if (yes !== 'Write empty') return {status:'cancelled'};
    await writeProjectMemory(root, '', deps);
    return {status:'updated', cleared:true};
  }
  // Diff review: before/after documents in the editor, explicit Apply.
  let decision;
  let diffShown = false;
  if (v.commands?.executeCommand && v.Uri?.parse && v.window?.showInformationMessage) {
    const suffix = Math.random().toString(36).slice(2, 10);
    const beforeUri = v.Uri.parse(`${PREVIEW_SCHEME}:/${suffix}/before`);
    const afterUri = v.Uri.parse(`${PREVIEW_SCHEME}:/${suffix}/after`);
    const provider = deps.provider || new Map();
    provider.set(beforeUri.toString(), before);
    provider.set(afterUri.toString(), after + (after.endsWith('\n') ? '' : '\n'));
    try {
      const registered = deps.registerProvider !== false && typeof v.workspace?.registerTextDocumentContentProvider === 'function';
      const reg = registered ? v.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, {
        provideTextDocumentContent: uri => provider.get(uri.toString()) || '',
      }) : null;
      try {
        await v.commands.executeCommand('vscode.diff', beforeUri, afterUri, 'SleepyCode · memory.md ↔ proposed update', {preview:true});
        diffShown = true;
        decision = await v.window.showInformationMessage('Review the memory diff. Apply writes the proposed content to .sleepycode/memory.md.', 'Apply update', 'Discard');
      } finally {
        provider.delete(beforeUri.toString()); provider.delete(afterUri.toString());
        reg?.dispose?.();
      }
    } catch { decision = undefined; }
  }
  if (decision === 'Discard' && diffShown) return {status:'cancelled'};
  if (decision !== 'Apply update') {
    // No diff surface (or dismissed without a choice): modal fallback.
    const yes = await v.window.showWarningMessage?.(
      'Replace .sleepycode/memory.md with the proposed content? (Diff preview unavailable.)', {modal:true}, 'Replace memory');
    if (yes !== 'Replace memory') return {status:'cancelled'};
  }
  // Re-check: never overwrite a file that changed since we read it.
  let current = '';
  try {
    const st = await stat(file);
    if (st.isFile() && st.size <= MAX_MEMORY_BYTES) current = (await readFile(file)).toString('utf8');
  } catch { /* absent still matches the empty read */ }
  if (current.trim() !== before.trim()) {
    await v.window.showInformationMessage?.('memory.md changed while you were reviewing. Nothing was written — reopen Update to review the latest content.');
    return {status:'conflict'};
  }
  await writeProjectMemory(root, after, deps);
  await v.window.showInformationMessage?.('Project memory updated. It reaches the model only while memoryContext is on.');
  return {status:'updated'};
}

module.exports = {MEMORY_RELATIVE_PATH, MAX_MEMORY_BYTES, INJECT_BYTES, DEFAULT_MEMORY, PREVIEW_SCHEME, memoryFsPath, trustedRoot, memoryEnabled, readProjectMemory, injectable, writeProjectMemory, openProjectMemory, updateProjectMemory};
