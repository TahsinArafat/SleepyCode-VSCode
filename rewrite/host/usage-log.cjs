'use strict';
// Preview-local usage log: a bounded, numeric-only record of finished
// requests, mirroring stable's `sleepycode.usage` contract (90-day retention,
// 5000-record cap, prune on every write) under a preview-owned key. Records
// carry no prompt, reply, credential, account identity or path material —
// only the model label, timestamps, bounded token counts and duration.
// Token counts are advisory: the gateway may omit them, in which case the
// request is still recorded with char-length estimates clearly labelled as
// such by the `estimated` flag. This module never reads or writes the stable
// `sleepycode.usage` key.

const USAGE_KEY = 'sleepycoderust.usage';
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RECORDS = 5000;
const RETENTION_MS = 90 * DAY_MS;
const MAX_TOKENS = 1000000000000;
const MAX_DURATION_MS = 86400000;

function count(v) {
  return Number.isSafeInteger(v) && v >= 0 && v <= MAX_TOKENS ? v : undefined;
}

function duration(v) {
  return Number.isSafeInteger(v) && v >= 0 && v <= MAX_DURATION_MS ? v : undefined;
}

function modelLabel(v) {
  // The model is chosen from the signed-in account catalog; keep only a
  // bounded printable label so no upstream text can ride into storage.
  if (typeof v !== 'string') return undefined;
  const m = v.trim().slice(0, 128);
  return /^[\x20-\x7e]+$/.test(m) && m.length > 0 ? m : undefined;
}

function isRecord(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  return modelLabel(entry.model) !== undefined
    && Number.isFinite(entry.timestamp)
    && count(entry.inputTokens) !== undefined
    && count(entry.outputTokens) !== undefined;
}

function loadUsage(store) {
  let stored;
  try { stored = store?.get?.(USAGE_KEY, []); } catch { return []; }
  if (!Array.isArray(stored)) return [];
  return stored.filter(isRecord).sort((a, b) => a.timestamp - b.timestamp);
}

function prune(records, now = Date.now()) {
  return records.filter(r => r.timestamp >= now - RETENTION_MS);
}

// Append one finished-request record. `usage` is the optional bounded
// projection from the inference wire; when it carries no token counts the
// caller may pass char-length estimates, which are stored with
// `estimated:true` so the viewer can label them honestly.
function recordUsage(store, entry = {}) {
  const model = modelLabel(entry.model);
  if (!model) return false;
  const input = count(entry.inputTokens);
  const output = count(entry.outputTokens);
  if (input === undefined || output === undefined) return false;
  const record = {model, timestamp: Date.now(), inputTokens: input, outputTokens: output};
  const cacheRead = count(entry.cacheReadTokens);
  const cacheWrite = count(entry.cacheWriteTokens);
  const dur = duration(entry.durationMs);
  if (cacheRead !== undefined) record.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) record.cacheWriteTokens = cacheWrite;
  if (dur !== undefined) record.durationMs = dur;
  if (entry.estimated === true) record.estimated = true;
  const records = prune(loadUsage(store));
  records.push(record);
  try {
    const write = store?.update?.(USAGE_KEY, records.slice(-MAX_RECORDS));
    if (write && typeof write.catch === 'function') write.catch(() => {});
    return true;
  } catch { return false; }
}

async function resetUsage(store) {
  await store?.update?.(USAGE_KEY, []);
}

function emptyTokens() { return {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, estimated: 0}; }
function emptyPeriod() { return {today: emptyTokens(), yesterday: emptyTokens(), week: emptyTokens(), month: emptyTokens()}; }
function addTokens(target, record) {
  target.input += record.inputTokens;
  target.output += record.outputTokens;
  target.cacheRead += record.cacheReadTokens ?? 0;
  target.cacheWrite += record.cacheWriteTokens ?? 0;
  target.requests += 1;
  if (record.estimated === true) target.estimated += 1;
}
function startOfDay(timestamp) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function aggregateUsage(records, now = Date.now()) {
  const todayStart = startOfDay(now);
  const yesterdayStart = todayStart - DAY_MS;
  const weekStart = todayStart - 6 * DAY_MS;
  const monthStart = todayStart - 29 * DAY_MS;
  const byModel = new Map();
  const totals = emptyPeriod();
  let totalRequests = 0;
  let totalDurationMs = 0;
  let totalTokensForSpeed = 0;
  for (const record of records) {
    const timestamp = record.timestamp;
    const inToday = timestamp >= todayStart;
    const inYesterday = timestamp >= yesterdayStart && timestamp < todayStart;
    const inWeek = timestamp >= weekStart;
    const inMonth = timestamp >= monthStart;
    if (!inToday && !inYesterday && !inWeek && !inMonth) continue;
    let entry = byModel.get(record.model);
    if (!entry) {
      entry = {model: record.model, periods: emptyPeriod(), totalDurationMs: 0, requests: 0};
      byModel.set(record.model, entry);
    }
    if (inToday) { addTokens(entry.periods.today, record); addTokens(totals.today, record); }
    if (inYesterday) { addTokens(entry.periods.yesterday, record); addTokens(totals.yesterday, record); }
    if (inWeek) { addTokens(entry.periods.week, record); addTokens(totals.week, record); }
    if (inMonth) { addTokens(entry.periods.month, record); addTokens(totals.month, record); }
    entry.requests += 1;
    if (record.durationMs) {
      entry.totalDurationMs += record.durationMs;
      totalDurationMs += record.durationMs;
      totalRequests += 1;
      totalTokensForSpeed += record.outputTokens;
    }
  }
  const models = [...byModel.values()].sort((a, b) => {
    const totalA = a.periods.month.input + a.periods.month.output;
    const totalB = b.periods.month.input + b.periods.month.output;
    return totalB - totalA || a.model.localeCompare(b.model);
  });
  for (const m of models) {
    m.avgTokensPerSecond = m.totalDurationMs > 0 && m.requests > 0
      ? Math.round((m.periods.month.output / m.totalDurationMs) * 1000) : undefined;
  }
  const overallAvgTokensPerSecond = totalRequests > 0 && totalDurationMs > 0
    ? Math.round((totalTokensForSpeed / totalDurationMs) * 1000) : undefined;
  return {models, totals, overallAvgTokensPerSecond, totalRequests, totalDurationMs};
}

// Picker rows for the Usage command: local aggregates first (they work
// signed out), then the live SleepyAI figures supplied by the caller.
function localRows(records, now = Date.now()) {
  if (!records.length) return [];
  const agg = aggregateUsage(records, now);
  const fmt = t => `${t.requests} req · ${t.input.toLocaleString('en-US')} in / ${t.output.toLocaleString('en-US')} out`
    + (t.cacheRead || t.cacheWrite ? ` · ${t.cacheRead.toLocaleString('en-US')} cache-r / ${t.cacheWrite.toLocaleString('en-US')} cache-w` : '')
    + (t.estimated ? ` (${t.estimated} estimated)` : '');
  const rows = [];
  if (agg.totals.today.requests) rows.push({label: 'Local today', description: fmt(agg.totals.today), fence: true});
  if (agg.totals.week.requests) rows.push({label: 'Local last 7 days', description: fmt(agg.totals.week), fence: true});
  if (agg.totals.month.requests) rows.push({label: 'Local last 30 days', description: fmt(agg.totals.month), fence: true});
  for (const m of agg.models.slice(0, 8)) {
    rows.push({label: 'Local model: ' + m.model, description: fmt(m.periods.month)
      + (m.avgTokensPerSecond ? ` · ~${m.avgTokensPerSecond} tok/s` : ''), fence: true});
  }
  return rows;
}

module.exports = {
  USAGE_KEY, MAX_RECORDS, RETENTION_MS,
  loadUsage, recordUsage, resetUsage, aggregateUsage, localRows,
};
