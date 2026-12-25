'use strict';
// Bounded, explicit-command repository index for the preview.
//
// Stable retains full file contents in a long-lived RepoIndex (up to 4,000
// files / 32 MB) for its agent tools. The preview now retains a much smaller
// session-scoped index — same caps as the old summary scan (1,000 files,
// 8 MB total, 64 KiB per file, depth 12) — but only symbol names, import
// edges and line-split text tokens/snippets, never raw file bodies after the
// scan. It is built only by the explicit Index command, lives in memory for
// the session (refreshed per-file on save), is never persisted to disk, and
// powers a picker search (symbol / literal text) only — no model tool calls
// it, and the architecture graph is not ported.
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

const MAX_SYMBOLS_PER_FILE = 200;

function extractSymbols(content) {
  const names = new Set();
  for (const pattern of SYMBOL_PATTERNS) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(content))) {
      if (m[1]) names.add(m[1]);
      if (names.size >= MAX_SYMBOLS_PER_FILE) break;
    }
  }
  return names;
}

// Line-indexed plain text for literal search: bounded lines, no file body is
// kept whole after this returns.
const MAX_LINES = 2000;
function indexLines(text) {
  const lines = String(text).split('\n').slice(0, MAX_LINES);
  return lines.map((line, i) => ({n: i + 1, text: cleanName(line).slice(0, 240)}))
    .filter(l => l.text);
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
  // Session-retained per-file entries (symbols + line index only). Bounded by
  // the same caps as the scan; discarded with the Controller on dispose.
  const entries = new Map();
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
      const symbols = extractSymbols(text);
      summary.symbols += symbols.size;
      entries.set(rel, {
        symbols: [...symbols].sort(),
        imports: extractImports(text).map(cleanName).filter(Boolean),
        lines: indexLines(text),
      });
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
  summary.entries = entries;
  summary.root = root;
  return summary;
}

// --- Session-retained search ---------------------------------------------
const MAX_SEARCH_RESULTS = 30;
const MAX_SYMBOL_RESULTS = 50;

function searchSymbols(entries, query, limit = MAX_SYMBOL_RESULTS) {
  const q = cleanName(query).toLowerCase();
  if (!q || !entries) return [];
  const out = [];
  for (const [file, entry] of entries) {
    for (const symbol of entry.symbols || []) {
      if (symbol.toLowerCase().includes(q)) {
        out.push({file, symbol});
        if (out.length >= Math.min(limit, MAX_SYMBOL_RESULTS)) return out;
      }
    }
  }
  return out.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.file.localeCompare(b.file));
}

function searchText(entries, query, limit = MAX_SEARCH_RESULTS) {
  const q = cleanName(query);
  if (!q || !entries) return [];
  const needle = q.toLowerCase();
  const out = [];
  for (const [file, entry] of entries) {
    for (const line of entry.lines || []) {
      if (line.text.toLowerCase().includes(needle)) {
        out.push({file, line: line.n, text: line.text.slice(0, 200)});
        if (out.length >= Math.min(limit, MAX_SEARCH_RESULTS)) return out;
      }
    }
  }
  return out;
}

// Refresh one entry after a save (bounded single-file re-read through the
// same guards; deleted/oversized/binary files drop their entry).
async function refreshEntry(index, root, rel, deps = {}) {
  if (!index?.entries || typeof rel !== 'string' || !rel || rel.startsWith('../')) return false;
  const readFile = deps.readFile || fs.readFile;
  const lstat = deps.lstat || fs.lstat;
  const full = path.join(root, ...rel.split('/'));
  if (path.relative(root, full).startsWith('..')) return false;
  try {
    const stat = await lstat(full);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_ENTRY_BYTES || isBinaryPath(rel)) {
      index.entries.delete(rel); return true;
    }
    const buf = await readFile(full);
    if (buf.includes(0)) { index.entries.delete(rel); return true; }
    const text = buf.toString('utf8');
    index.entries.set(rel, {
      symbols:[...extractSymbols(text)].sort(),
      imports:extractImports(text).map(cleanName).filter(Boolean),
      lines:indexLines(text),
    });
    return true;
  } catch { index.entries.delete(rel); return true; }
}

function rowsForSearch(results, kind) {
  return (results || []).slice(0, MAX_ROWS).map(r => kind === 'symbol'
    ? {label:r.symbol, description:r.file, fence:true}
    : {label:`${r.file}:${r.line}`, description:r.text, fence:true});
}

function rowsFor(summary) {
  const rows = [];
  if (!summary || typeof summary.files !== 'number') return rows;
  const filesLabel = summary.files + ' files indexed' + (summary.truncated ? ' (bounded scan; more files exist)' : '');
  rows.push({
    label: filesLabel,
    description: summary.symbols + ' symbols · ' + (summary.bytes / 1024).toFixed(1) + ' KiB scanned · retained in memory for this session only',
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
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  let summary;
  try {
    summary = await scanIndex(root, {signal});
  } catch {
    if (!active()) return;
    await v.window.showInformationMessage('The repository index could not be summarized. Check the workspace folder.');
    return;
  }
  if (!active()) return;
  // Retain for this session (Controller-owned); refreshed per-file on save.
  if (typeof options.retain === 'function') options.retain(summary);
  const rows = rowsFor(summary);
  if (!rows.length) {
    await v.window.showInformationMessage('No indexable files were found in this workspace.');
    return;
  }
  const {scopedPicker} = require('./threads.cjs');
  const searchRow = {label:'Search retained index…', description:'Symbol or literal text, this session only', search:true, fence:true};
  const pick = await scopedPicker(v, signal, 'showQuickPick', [...rows, searchRow], {
    title: 'SleepyCode Rust: Repository Index',
    placeHolder: 'Bounded scan retained in memory · pick Search to query symbols/text',
    canPickMany: false,
    ignoreFocusOut: true,
  });
  if (!active() || !pick?.search) return;
  const query = await v.window.showInputBox?.({
    title:'SleepyCode Rust: search index',
    prompt:'Symbol name (partial) or literal text',
    placeHolder:'query',
  });
  if (!active() || typeof query !== 'string' || !query.trim()) return;
  const bySymbol = searchSymbols(summary.entries, query);
  const results = bySymbol.length ? bySymbol : searchText(summary.entries, query);
  const kind = bySymbol.length ? 'symbol' : 'text';
  if (!results.length) {
    await v.window.showInformationMessage('No matches in the retained index. Re-run the index scan if files changed a lot.');
    return;
  }
  const resultRows = rowsForSearch(results, kind);
  await scopedPicker(v, signal, 'showQuickPick', resultRows, {
    title: `SleepyCode Rust: ${kind === 'symbol' ? 'Symbol' : 'Text'} results`,
    placeHolder: 'Read-only · from the retained in-memory index',
    canPickMany: false,
    ignoreFocusOut: true,
  });
}

module.exports = {MAX_FILES, MAX_TOTAL_BYTES, MAX_ENTRY_BYTES, MAX_DEPTH, MAX_ROWS, MAX_SYMBOLS_PER_FILE, MAX_SEARCH_RESULTS, MAX_SYMBOL_RESULTS, isBinaryPath, cleanName, extractSymbols, extractImports, resolveImport, indexLines, scanIndex, searchSymbols, searchText, refreshEntry, rowsFor, rowsForSearch, showIndex, IGNORE_DIRS};
