'use strict';
// Bounded, on-demand repository index summary for the preview.
//
// Stable retains full file contents in a long-lived RepoIndex (up to 4,000
// files / 32 MB) because its agent tools search it repeatedly. The preview
// has no such tools: this scan is explicit-command only, streams each file
// once, extracts counts/symbols/import edges, and retains nothing but the
// capped summary rows it displays. Caps are deliberately far below stable's:
// 1,000 files, 8 MB total, 64 KiB per file, 25 summary rows.
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_FILES = 1000;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_DEPTH = 12;
const MAX_ROWS = 25;
const MAX_EDGES = 19;
const MAX_PATH_BYTES = 240;
const MAX_NAME = 120;

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.sleepycode', '.worktrees',
  'coverage', '.next', '.turbo', 'vendor', '.venv', 'venv', 'target', '.cache', '.nuxt', '.svelte-kit',
  '.gradle', '.pytest_cache', '.mypy_cache', 'Pods', '.codegraph', '.witdiff', '.ui-shots', '__pycache__']);

const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svgz', '.bmp', '.tiff',
  '.avif', '.pdf', '.zip', '.gz', '.bz2', '.xz', '.tar', '.7z', '.rar', '.woff', '.woff2', '.ttf', '.otf',
  '.eot', '.mp4', '.mp3', '.wav', '.ogg', '.flac', '.mov', '.avi', '.webm', '.sqlite', '.sqlite3', '.db',
  '.wal', '.shm', '.wasm', '.node', '.so', '.dylib', '.dll', '.exe', '.bin', '.vsix', '.lockb', '.parquet',
  '.pyc', '.pyo', '.class', '.jar', '.o', '.a', '.map']);

const SYMBOL_PATTERNS = [
  /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
  /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=/g,
  /(?:export\s+)?let\s+([A-Za-z_$][\w$]*)\s*=/g,
  /(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/g,
  /(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/g,
  /(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/g,
  /(?:public\s+|private\s+|pub\s+)?fn\s+([A-Za-z_$][\w$]*)/g,
  /\bdef\s+([A-Za-z_$][\w$]*)\s*\(/g,
];
const IMPORT_PATTERNS = [
  /import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
  /require\(\s*['"]([^'"]+)['"]\s*\)/g,
  /export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
];

function isBinaryPath(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/').toLowerCase();
  const ext = path.posix.extname(normalized);
  return ext ? BINARY_EXTENSIONS.has(ext) : false;
}

function cleanName(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, MAX_NAME);
}

function extractSymbols(content) {
  const names = new Set();
  for (const pattern of SYMBOL_PATTERNS) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(content))) {
      if (m[1]) names.add(m[1]);
      if (names.size >= 2000) break;
    }
  }
  return names;
}

function extractImports(content) {
  const out = [];
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(content))) {
      if (m[1]) out.push(m[1]);
      if (out.length >= 200) break;
    }
  }
  return out;
}

function resolveImport(importer, spec, files) {
  if (!spec.startsWith('.')) {
    const first = spec.split('/')[0] ?? spec;
    return first ? 'package:' + first : undefined;
  }
  const dir = path.posix.dirname(importer);
  const base = path.posix.normalize(path.posix.join(dir, spec));
  const candidates = [base, base + '.ts', base + '.tsx', base + '.js', base + '.jsx', base + '.json',
    path.posix.join(base, 'index.ts'), path.posix.join(base, 'index.js')];
  for (const candidate of candidates) if (files.has(candidate)) return candidate;
  return undefined;
}

function relPosix(root, full) {
  return path.relative(root, full).split(path.sep).join('/');
}

async function scanIndex(root, deps = {}) {
  const readdir = deps.readdir || fs.readdir;
  const lstat = deps.lstat || fs.lstat;
  const readFile = deps.readFile || fs.readFile;
  const signal = deps.signal;
  const summary = {
    files:0, symbols:0, bytes:0, truncated:false, edges:[],
    languages:new Map(),
  };
  const seenFiles = new Set();
  const pendingEdges = [];
  let totalBytes = 0;

  async function walk(dir, depth) {
    if (signal?.aborted || summary.files >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) { summary.truncated = true; return; }
    if (depth > MAX_DEPTH) { summary.truncated = true; return; }
    let names;
    try { names = await readdir(dir); } catch { return; }
    names.sort();
    for (const name of names) {
      if (signal?.aborted || summary.files >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) { summary.truncated = true; return; }
      if (IGNORE_DIRS.has(name)) continue;
      const full = path.join(dir, name);
      let stat;
      try { stat = await lstat(full); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!stat.isFile() || stat.size > MAX_ENTRY_BYTES || isBinaryPath(name)) continue;
      const rel = relPosix(root, full);
      if (!rel || rel.startsWith('../') || Buffer.byteLength(rel) > MAX_PATH_BYTES) continue;
      let buf;
      try { buf = await readFile(full); } catch { continue; }
      if (buf.includes(0)) continue;
      totalBytes += buf.length;
      summary.files += 1;
      summary.bytes += buf.length;
      seenFiles.add(rel);
      const ext = path.posix.extname(rel).toLowerCase();
      if (ext) summary.languages.set(ext, (summary.languages.get(ext) || 0) + 1);
      const text = buf.toString('utf8');
      summary.symbols += extractSymbols(text).size;
      for (const spec of extractImports(text)) pendingEdges.push({from:rel, spec:cleanName(spec)});
      if (summary.files >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) { summary.truncated = true; return; }
    }
  }

  await walk(root, 0);
  // Resolve imports only within the scanned set; keep at most MAX_EDGES rows.
  const edges = [];
  const seenEdge = new Set();
  for (const {from, spec} of pendingEdges) {
    if (edges.length >= MAX_EDGES) break;
    const to = resolveImport(from, spec, seenFiles);
    if (!to) continue;
    const key = from + '->' + to;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    edges.push({from:cleanName(from), to:cleanName(to)});
  }
  summary.edges = edges;
  summary.languages = [...summary.languages.entries()]
    .map(([language, files]) => ({language, files}))
    .sort((a, b) => b.files - a.files || a.language.localeCompare(b.language))
    .slice(0, 6);
  return summary;
}

function rowsFor(summary) {
  const rows = [];
  if (!summary || typeof summary.files !== 'number') return rows;
  const filesLabel = summary.files + ' files indexed' + (summary.truncated ? ' (bounded scan; more files exist)' : '');
  rows.push({
    label: filesLabel,
    description: summary.symbols + ' symbols · ' + (summary.bytes / 1024).toFixed(1) + ' KiB scanned · nothing retained after this summary',
    fence:true,
  });
  for (const lang of summary.languages || []) {
    if (rows.length >= MAX_ROWS) break;
    rows.push({label: lang.language + ' — ' + lang.files + ' files', description:'', fence:true});
  }
  for (const edge of summary.edges || []) {
    if (rows.length >= MAX_ROWS) break;
    rows.push({label: edge.from, description: 'imports ' + edge.to, fence:true});
  }
  return rows.slice(0, MAX_ROWS);
}

async function showIndex(v, options = {}) {
  const {trustedRoot} = require('./memory.cjs');
  const root = trustedRoot(v);
  if (!root) {
    await v.window.showInformationMessage?.('Open a trusted local workspace folder to summarize its repository index.');
    return;
  }
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  if (signal?.aborted || stillCurrent() !== true) return;
  let summary;
  try {
    summary = await scanIndex(root, {signal});
  } catch {
    if (signal?.aborted || stillCurrent() !== true) return;
    await v.window.showInformationMessage('The repository index could not be summarized. Check the workspace folder.');
    return;
  }
  if (signal?.aborted || stillCurrent() !== true) return;
  const rows = rowsFor(summary);
  if (!rows.length) {
    await v.window.showInformationMessage('No indexable files were found in this workspace.');
    return;
  }
  const {scopedPicker} = require('./threads.cjs');
  await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Repository Index',
    placeHolder: 'Read-only · bounded on-demand scan · nothing retained',
    canPickMany: false,
    ignoreFocusOut: true,
  });
}

module.exports = {MAX_FILES, MAX_TOTAL_BYTES, MAX_ENTRY_BYTES, MAX_DEPTH, MAX_ROWS, isBinaryPath, cleanName, extractSymbols, extractImports, resolveImport, scanIndex, rowsFor, showIndex, IGNORE_DIRS};
