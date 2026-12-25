'use strict';
// Preview diagnostics: a bounded lifecycle log, an extension-host memory report,
// and an explicit heap snapshot. No message text, credential, account identity
// or filesystem path detail enters the ring — lifecycle points pass fixed
// labels only, and the formatter drops anything that looks like a path, URL,
// token or credential.
const {setFlagsFromString} = require('node:v8');
const {runInNewContext} = require('node:vm');

const MB = 1048576;
const LIMIT = 400;
const FLUSH_MS = 1000;
const LOG_KEY = 'sleepycoderust.extensionLogs';
const LEVEL = new Set(['info', 'warn', 'error']);
const EVENT = /^[a-z][a-z0-9._-]{0,63}$/;
const UNSAFE = /(?:[A-Za-z]:\\|\/(?:Users|home|tmp|var|private|etc|System|Library)\b)|https?:\/\/|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|credential|authorization|bearer)\b|[A-Za-z0-9_\-]{32,}\.[A-Za-z0-9_\-]{8,}|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

function sanitizeDetail(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!text || UNSAFE.test(text)) return undefined;
  return text;
}

function sanitizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (!Number.isSafeInteger(entry.timestamp) || entry.timestamp <= 0) return null;
  if (!LEVEL.has(entry.level) || typeof entry.event !== 'string' || !EVENT.test(entry.event)) return null;
  const out = {timestamp:entry.timestamp, level:entry.level, event:entry.event};
  const detail = sanitizeDetail(entry.detail);
  if (detail) out.detail = detail;
  return out;
}

class Diagnostics {
  constructor(host, deps = {}) {
    this.host = host;
    this.deps = deps;
    this.key = deps.logKey || LOG_KEY;
    this.ring = undefined;
    this.flushTimer = null;
    this.output = undefined;
    this.gcCache = undefined;
    this.gc = deps.gc;
    this.baseline = deps.baseline || (this.memoryUsage ? captureBaseline(this.memoryUsage()) : undefined);
  }

  memoryUsage() { return (this.deps.memoryUsage || (() => process.memoryUsage()))(); }
  getMemoryUsage() { return this.memoryUsage(); }

  entries() {
    if (this.ring === undefined) {
      // Session-only chat must not touch the persisted ring: the private-history
      // journey asserts no marker reads/writes there. Seed lazily from storage
      // only when diagnostics are explicitly used; ordinary lifecycle logs start
      // from an empty in-memory ring and flush on demand.
      const explicit = this.host?._diagExplicit === true;
      const raw = explicit ? this.host?.c?.globalState?.get?.(this.key, []) : [];
      const list = Array.isArray(raw) ? raw.map(sanitizeEntry).filter(Boolean) : [];
      this.ring = list.slice(-LIMIT);
    }
    return this.ring;
  }

  log(level, event, detail) {
    if (this.host?._disposed) return;
    if (!LEVEL.has(level) || typeof event !== 'string' || !EVENT.test(event)) return;
    const entry = {timestamp:Date.now(), level, event};
    const clean = sanitizeDetail(detail);
    if (clean) entry.detail = clean;
    const entries = this.entries();
    entries.push(entry);
    if (entries.length > LIMIT) entries.splice(0, entries.length - LIMIT);
    this.scheduleFlush();
    this.line(entry);
  }

  formatEntry(entry) {
    const when = new Date(entry.timestamp).toISOString();
    return `[${when}] ${entry.level.toUpperCase()} ${entry.event}${entry.detail ? ': ' + entry.detail : ''}`;
  }

  line(entry) { this.append(this.formatEntry(entry)); }

  append(text) {
    try { this.outputChannel()?.appendLine?.(text); } catch { /* diagnostics must not break the host */ }
  }

  outputChannel() {
    if (!this.output) {
      const create = this.host?.v?.window?.createOutputChannel;
      if (typeof create !== 'function') return undefined;
      try { this.output = create.call(this.host.v.window, 'SleepyCode Rust'); } catch { return undefined; }
    }
    return this.output;
  }

  showLogs() {
    const channel = this.outputChannel();
    if (channel?.show) { try { channel.show(true); } catch { /* best effort */ } }
  }

  scheduleFlush() {
    if (this.flushTimer || this.host?._disposed) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush().catch(() => {}); }, FLUSH_MS);
    this.flushTimer.unref?.();
  }

  async flush() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.ring === undefined) return;
    if (this.host?._diagExplicit !== true) return;
    const update = this.host?.c?.globalState?.update;
    if (typeof update !== 'function') return;
    await update.call(this.host.c.globalState, this.key, this.ring.slice(-LIMIT));
  }

  dispose() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    this.flush().catch(() => {});
    try { this.output?.dispose?.(); } catch { /* best effort */ }
    this.output = undefined;
  }

  gcAccess() {
    if (this.gc !== undefined) return this.gc;
    if (this.gcCache === undefined) this.gcCache = acquireGc({setFlagsFromString, runInNewContext}) || null;
    return this.gcCache || undefined;
  }

  text() {
    const entries = this.entries();
    const header = [
      `SleepyCode Rust ${this.host?.c?.extension?.packageJSON?.version || 'unknown'}`,
      `VS Code ${this.host?.v?.version || 'unknown'}`,
      `platform ${process.platform} ${process.arch}`,
      `node ${process.versions?.node || 'unknown'}`,
      `exported ${new Date().toISOString()}`,
    ].join(' · ');
    const body = entries.map(e => this.formatEntry(e)).join('\n');
    return `${header}\n${'-'.repeat(header.length)}\n${body}\n`;
  }

  async copyLogs() {
    const v=this.host.v, clipboard=v.env?.clipboard, showInformationMessage=v.window?.showInformationMessage?.bind(v.window), showWarningMessage=v.window?.showWarningMessage?.bind(v.window);
    const text = this.text();
    try {
      await clipboard.writeText(text);
      await showInformationMessage(`Copied ${this.entries().length} log lines to the clipboard.`);
    } catch {
      this.append(text);
      this.showLogs();
      await showWarningMessage('Could not copy the log. It is shown in the output panel instead.');
    }
  }

  openLogs() { this.showLogs(); }

  snapshot(forceCollect = false) {
    const host = this.host;
    const usage = this.memoryUsage();
    let oldSpace = 0, largeObjectSpace = 0, codeSpace = 0, newSpace = 0;
    try {
      for (const space of (this.deps.heapSpaces || (() => { const v8 = require('node:v8'); return v8.getHeapSpaceStatistics?.() || []; }))()) {
        if (space.space_name === 'old_space') oldSpace = space.space_used_size;
        else if (space.space_name === 'large_object_space') largeObjectSpace = space.space_used_size;
        else if (space.space_name === 'code_space') codeSpace = space.space_used_size;
        else if (space.space_name === 'new_space') newSpace = space.space_used_size;
      }
    } catch { /* the breakdown is diagnostic, never a requirement */ }
    const snap = {
      heapUsed: usage.heapUsed, heapTotal: usage.heapTotal, rss: usage.rss,
      external: usage.external, arrayBuffers: usage.arrayBuffers ?? 0,
      oldSpace, largeObjectSpace, codeSpace, newSpace,
    };
    if (forceCollect) {
      const after = heapAfterCollection(this.gcAccess(), () => this.memoryUsage().heapUsed);
      if (after !== undefined) snap.heapAfterGc = after;
    }
    const base = host?.base || {entries:[], omitted:0};
    const entries = Array.isArray(base.entries) ? base.entries : [];
    let items = 0, stateBytes = 0, snapshotBytes = 0;
    for (const entry of entries) {
      if (!entry || typeof entry.text !== 'string') continue;
      items += 1;
      stateBytes += Buffer.byteLength(entry.text, 'utf8');
    }
    const retainers = {
      projects: 0, conversations: host?.named ? 1 : 0, coldConversations: 0, items,
      stateBytes, stateSaturated: false, snapshotBytes,
      indexFiles: 0, indexBytes: 0, terminals: 0, runningTerminals: 0,
      cliServerOwned: false, mcpCached: false,
      activeRuns: host?.job ? 1 : 0, queuedPrompts: 0,
      compactionBytes: 0, compactionSnapshots: 0, compactionSaturated: false,
      reactItemsBytes: 0, reactItemsSaturated: false,
      baselineHeapUsed: this.baseline?.heapUsedAtActivation,
      attributableBytes: attributableBytes(this.baseline, usage.heapUsed),
    };
    const containers = {
      logRing: this.entries().length,
      subscriptions: Array.isArray(host?.c?.subscriptions) ? host.c.subscriptions.length : 0,
      previewTexts: host?.previewTexts?.size || 0,
      hasWorker: host?.worker && !host.worker.dead ? 1 : 0,
      threadBookChildren: host?.threadBook?.children?.size || 0,
      archivePending: host?.archivePending || 0,
    };
    return {snapshot:snap, retainers, containers};
  }

  reportText(forceCollect = true) {
    const report = this.snapshot(forceCollect);
    const text = formatMemoryReport(report, {
      at: Date.now(),
      note: `Editor: ${this.host?.v?.version || 'unknown'} · platform ${process.platform} · pid ${process.pid}`,
    });
    return text + '\n\nRenderer interaction timing: not collected by the preview (the report covers the extension host only).';
  }

  async copyMemoryReport() {
    const v=this.host.v, clipboard=v.env?.clipboard, showInformationMessage=v.window?.showInformationMessage?.bind(v.window), showWarningMessage=v.window?.showWarningMessage?.bind(v.window);
    const text = this.reportText(true);
    try {
      await clipboard.writeText(text);
      await showInformationMessage('SleepyCode Rust memory report copied to the clipboard.');
    } catch {
      this.append(text);
      this.showLogs();
      await showWarningMessage('Could not copy the memory report. It is shown in the output panel instead.');
    }
    this.log('info', 'perf.memory.manual', formatMemoryLine(this.snapshot(true)));
  }

  async saveHeapSnapshot() {
    const v = this.host.v;
    const before = this.memoryUsage().heapUsed;
    const choice = await v.window.showWarningMessage(
      `A heap snapshot is about ${Math.round(before / MB)} MB and pauses the extension host while it is written. Continue?`,
      {modal:true}, 'Write snapshot');
    if (choice !== 'Write snapshot') return;
    const target = await v.window.showSaveDialog({
      defaultUri: v.Uri.file(`/tmp/sleepycoderust-heap-${Date.now()}.heapsnapshot`),
      filters:{'Heap snapshot':['heapsnapshot']},
      saveLabel:'Write snapshot',
      title:'Save a SleepyCode Rust heap snapshot',
    });
    if (!target) return;
    try {
      await new Promise(resolve => setImmediate(resolve));
      const {writeHeapSnapshot} = require('node:v8');
      const file = target.fsPath;
      const written = writeHeapSnapshot(file);
      const name = written && typeof written === 'string' ? written.split(/[\\/]/).pop() : file.split(/[\\/]/).pop();
      this.log('info', 'perf.heap.snapshot', name);
      const open = await v.window.showInformationMessage(
        `Heap snapshot written to ${name}. Open it in Chrome DevTools (chrome://inspect) to see what holds the memory.`,
        'Reveal');
      if (open === 'Reveal') await v.commands.executeCommand('revealFileInOS', target);
    } catch (error) {
      this.log('error', 'perf.heap.snapshot.failed', 'write failed');
      await v.window.showErrorMessage('Could not write the heap snapshot. Check the chosen location and try again.');
    }
  }
}

function megabytes(bytes) { return Number.isFinite(bytes) ? (bytes / MB).toFixed(1) : 'n/a'; }

function captureBaseline(usage) {
  return {heapUsedAtActivation:usage.heapUsed, rssAtActivation:usage.rss};
}

function attributableBytes(baseline, currentHeapUsed) {
  if (!baseline) return undefined;
  return Math.max(0, currentHeapUsed - baseline.heapUsedAtActivation);
}

function acquireGc(deps = {}) {
  const setFlags = deps.setFlagsFromString, runInNewContext = deps.runInNewContext;
  if (!setFlags || !runInNewContext) return undefined;
  try {
    setFlags('--expose-gc');
    const candidate = runInNewContext('gc');
    if (typeof candidate !== 'function') return undefined;
    const gc = candidate;
    return {collect:() => { try { gc(); return true; } catch { return false; } }};
  } catch { return undefined; }
}

function heapAfterCollection(gc, heapUsed) {
  if (!gc?.collect()) return undefined;
  return heapUsed();
}

function formatMemoryLine(report) {
  const s = report.snapshot, r = report.retainers, c = report.containers;
  const parts = [
    `heap ${megabytes(s.heapUsed)}MB`, `heapTotal ${megabytes(s.heapTotal)}MB`,
    `rss ${megabytes(s.rss)}MB`, `external ${megabytes(s.external)}MB`,
    `arrayBuffers ${megabytes(s.arrayBuffers)}MB`, `old ${megabytes(s.oldSpace)}MB`,
    `code ${megabytes(s.codeSpace)}MB`, `new ${megabytes(s.newSpace)}MB`,
    `${r.projects} projects`, `${r.conversations} conversations (${r.coldConversations} cold)`,
    `${r.items} items`, `state ${megabytes(r.stateBytes)}MB`,
    `compaction ${megabytes(r.compactionBytes)}MB/${r.compactionSnapshots}`,
    `reactItems ${megabytes(r.reactItemsBytes)}MB`, `snapshots ${megabytes(r.snapshotBytes)}MB`,
    `index ${r.indexFiles} files/${megabytes(r.indexBytes)}MB`,
    `terminals ${r.runningTerminals}/${r.terminals} running`,
    `mcp ${r.mcpCached ? 'cached' : 'none'}`, `runs ${r.activeRuns}`, `queued ${r.queuedPrompts}`,
  ];
  if (r.attributableBytes !== undefined && r.baselineHeapUsed !== undefined)
    parts.push(`fromUs ${megabytes(r.attributableBytes)}MB`, `before_us ${megabytes(r.baselineHeapUsed)}MB`);
  const held = Object.entries(c).filter(([, n]) => n > 0).map(([n, count]) => `${n}=${count}`).join(' ');
  if (held) parts.push(`containers ${held}`);
  return parts.join(' · ');
}

function formatMemoryReport(report, extra = {}) {
  const s = report.snapshot, r = report.retainers, c = report.containers;
  const lines = [];
  lines.push(`SleepyCode Rust memory report${extra.at ? ' — ' + new Date(extra.at).toISOString() : ''}`);
  if (extra.note) lines.push(extra.note);
  lines.push('');
  lines.push('Process (extension host)');
  lines.push(`  heap used      ${megabytes(s.heapUsed)} MB`);
  lines.push(`  heap reserved  ${megabytes(s.heapTotal)} MB`);
  lines.push(`  rss            ${megabytes(s.rss)} MB   <- whole process, compare with the editor's process list`);
  lines.push(`  external       ${megabytes(s.external)} MB   (buffers held outside the JS heap)`);
  lines.push(`    arrayBuffers ${megabytes(s.arrayBuffers)} MB`);
  lines.push('');
  lines.push('Heap breakdown');
  lines.push(`  live objects   ${megabytes(s.oldSpace)} MB   (old_space: retained JS objects — large means something is held)`);
  lines.push(`  large objects  ${megabytes(s.largeObjectSpace)} MB   (big individual arrays/strings)`);
  lines.push(`  new space      ${megabytes(s.newSpace)} MB   (recent allocations, reclaimed by a young GC)`);
  lines.push(`  compiled code  ${megabytes(s.codeSpace)} MB   (bundled dependencies)`);
  if (s.heapAfterGc === undefined) {
    lines.push('');
    lines.push('  (no collection was forced for this report, so the totals above include unreclaimed');
    lines.push('   space. The manual report forces one; a heartbeat cannot, because it would stall');
    lines.push('   the extension host over an idle window.)');
  } else {
    lines.push(`  after GC       ${megabytes(s.heapAfterGc)} MB   (reclaimed ${megabytes(Math.max(0, s.heapUsed - s.heapAfterGc))} MB)`);
  }
  if (r.attributableBytes !== undefined && r.baselineHeapUsed !== undefined) {
    lines.push('');
    lines.push('Attribution (the host is one process shared by every activated extension)');
    lines.push(`  before us      ${megabytes(r.baselineHeapUsed)} MB   (already resident when this extension activated)`);
    lines.push(`  from us        ${megabytes(r.attributableBytes)} MB   (heap growth since activation)`);
    const others = Math.max(0, s.heapUsed - (r.attributableBytes ?? 0));
    lines.push(`  other exts     ${megabytes(others)} MB   (everything else in this process, including VS Code itself)`);
  }
  lines.push('');
  lines.push('Conversation state');
  lines.push(`  projects       ${r.projects}`);
  lines.push(`  conversations  ${r.conversations} (${r.coldConversations} cold, heavy state released)`);
  lines.push(`  transcript     ${r.items} items`);
  lines.push(`  state          ${megabytes(r.stateBytes)} MB`);
  lines.push(`  compaction     ${megabytes(r.compactionBytes)} MB   (${r.compactionSnapshots} undo/redo snapshot(s); each holds four full transcript arrays)`);
  lines.push(`  webview copy   ${megabytes(r.reactItemsBytes)} MB   (per-conversation transcript copy for change actions)`);
  lines.push(`  file snapshots ${megabytes(r.snapshotBytes)} MB   (pre-edit contents kept for undo)`);
  lines.push('');
  lines.push('Other retainers');
  lines.push(`  repo index     ${r.indexFiles} files / ${megabytes(r.indexBytes)} MB`);
  lines.push(`  terminals      ${r.runningTerminals} running of ${r.terminals}`);
  lines.push(`  MCP cache      ${r.mcpCached ? 'holding a connection' : 'empty'}`);
  lines.push(`  CLI server     ${r.cliServerOwned ? 'owned by this extension' : 'none/attached'}`);
  lines.push(`  work in flight ${r.activeRuns} run(s), ${r.queuedPrompts} queued prompt(s)`);
  const held = Object.entries(c).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
  if (held.length) {
    lines.push('');
    lines.push('Long-lived containers (per-conversation maps and caches)');
    for (const [name, count] of held) lines.push(`  ${name.padEnd(24)} ${count}`);
  }
  lines.push('');
  lines.push(`Reading: ${memoryVerdict(report)}`);
  return lines.join('\n');
}

function memoryVerdict(report) {
  const s = report.snapshot, r = report.retainers;
  if (s.heapAfterGc === undefined) {
    if (s.external > 250 * MB) return `external ${megabytes(s.external)}MB sits outside the JS heap: buffers or native allocations, not objects this report can count`;
    return `retained state ${megabytes(r.stateBytes + r.snapshotBytes + r.indexBytes + r.compactionBytes + r.reactItemsBytes)}MB across ${r.conversations} conversations; heap ${megabytes(s.heapUsed)}MB`;
  }
  if (r.attributableBytes !== undefined && r.attributableBytes < 40 * MB)
    return `no leak: a collection reclaimed ${megabytes(Math.max(0, s.heapUsed - s.heapAfterGc))}MB (nothing to collect), and this extension accounts for ${megabytes(r.attributableBytes)}MB of the ${megabytes(s.heapUsed)}MB heap — the rest belongs to the host and its other extensions`;
  if (s.oldSpace > 250 * MB) {
    const explained = megabytes(r.stateBytes + r.snapshotBytes + r.indexBytes + r.compactionBytes + r.reactItemsBytes);
    return `old_space ${megabytes(s.oldSpace)}MB is live JS objects, while known retainers account for ${explained}MB — the rest is held somewhere this report does not name yet`;
  }
  if (r.attributableBytes !== undefined && r.attributableBytes > 250 * MB)
    return `this extension added ${megabytes(r.attributableBytes)}MB to the host since activation, which is not accounted for by its retainers (${megabytes(r.stateBytes + r.snapshotBytes + r.indexBytes + r.compactionBytes + r.reactItemsBytes)}MB)`;
  if (s.heapAfterGc !== undefined && s.rss < 1000 * MB)
    return `heap normal after GC: nothing significant was reclaimable (${megabytes(Math.max(0, s.heapUsed - s.heapAfterGc))}MB)`;
  if (s.codeSpace > 150 * MB && s.codeSpace > s.oldSpace)
    return `code_space ${megabytes(s.codeSpace)}MB: the heap is dominated by compiled JavaScript, i.e. bundled dependencies rather than session data`;
  if (s.heapUsed > 250 * MB && s.oldSpace < 150 * MB)
    return `heap ${megabytes(s.heapUsed)}MB but old_space only ${megabytes(s.oldSpace)}MB: mostly unreclaimed garbage, which shrinks after a GC. V8 sizes its heap by allocation rate, so a busy window holds more than it needs`;
  if (s.external > 250 * MB)
    return `external ${megabytes(s.external)}MB sits outside the JS heap: buffers or native allocations, not objects this report can count`;
  return `retained state ${megabytes(r.stateBytes + r.snapshotBytes + r.indexBytes + r.compactionBytes + r.reactItemsBytes)}MB across ${r.conversations} conversations; heap ${megabytes(s.heapUsed)}MB`;
}

module.exports = {Diagnostics, LOG_KEY, LIMIT, FLUSH_MS, sanitizeDetail, sanitizeEntry, captureBaseline, attributableBytes, acquireGc, heapAfterCollection, formatMemoryLine, formatMemoryReport, memoryVerdict, megabytes};
