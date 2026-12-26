'use strict';
// Preview-owned scheduled tasks, modeled on stable's ScheduledTask:
// {id, name, prompt, agentId?, schedule, enabled, lastRunAt?, nextRunAt?,
// createdAt} stored under a preview key. Stable's
// `sleepycode.scheduledTasks` is never read.
//
// Schedule kinds implemented: interval (>=60s, default 1h), daily (UTC
// hour/minute), once (at a timestamp). Cron is deliberately NOT implemented:
// stable's 5-field UTC cron subset is labelled unavailable rather than
// half-parsed. `agentId` routing is stored but not applied (the preview has
// no per-conversation agent selection beyond @routing); the runner sends
// the prompt as a normal turn through the host's single-flight guard.

const TASKS_KEY = 'sleepycoderust.scheduledTasks';
const MAX_TASKS = 32;
const MAX_PROMPT_CHARS = 4000;
const TICK_MS = 30000;
const MIN_INTERVAL_MS = 60000;
const DEFAULT_INTERVAL_MS = 3600000;

function cleanText(v, cap) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap);
}

function clampInt(v, lo, hi, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : fallback;
}

function normalizeSchedule(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.kind === 'interval') {
    return {kind:'interval', everyMs: clampInt(raw.everyMs, MIN_INTERVAL_MS, 7 * 86400000, DEFAULT_INTERVAL_MS)};
  }
  if (raw.kind === 'daily') {
    return {kind:'daily', hourUtc: clampInt(raw.hourUtc, 0, 23, 9), minuteUtc: clampInt(raw.minuteUtc, 0, 59, 0)};
  }
  if (raw.kind === 'once') {
    const at = Number(raw.at);
    return Number.isFinite(at) && at > 0 ? {kind:'once', at} : null;
  }
  return null; // cron and unknown kinds are not offered
}

function normalizeTask(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const schedule = normalizeSchedule(raw.schedule);
  if (!schedule) return null;
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, MAX_PROMPT_CHARS) : '';
  if (!prompt) return null;
  const task = {
    id: cleanText(raw.id, 64) || 'task-' + Math.random().toString(36).slice(2, 10),
    name: cleanText(raw.name, 80) || 'Untitled task',
    prompt,
    schedule,
    enabled: raw.enabled !== false,
    createdAt: Number.isFinite(raw.createdAt) && raw.createdAt > 0 ? raw.createdAt : Date.now(),
  };
  const agentId = cleanText(raw.agentId, 64);
  if (agentId) task.agentId = agentId;
  if (Number.isFinite(raw.lastRunAt)) task.lastRunAt = raw.lastRunAt;
  if (Number.isFinite(raw.nextRunAt)) task.nextRunAt = raw.nextRunAt;
  return task;
}

function loadTasks(store) {
  let raw;
  try { raw = store?.get?.(TASKS_KEY, []); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const task = normalizeTask(item);
    if (!task || seen.has(task.id)) continue;
    seen.add(task.id);
    out.push(task);
    if (out.length >= MAX_TASKS) break;
  }
  return out;
}

async function saveTasks(store, tasks) {
  const clean = [];
  const seen = new Set();
  for (const item of (tasks || []).slice(0, MAX_TASKS)) {
    const task = normalizeTask(item);
    if (!task || seen.has(task.id)) continue;
    seen.add(task.id);
    clean.push(task);
  }
  await store?.update?.(TASKS_KEY, clean);
  return clean;
}

function dailyNext(schedule, from) {
  const d = new Date(from);
  const candidate = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), schedule.hourUtc, schedule.minuteUtc, 0);
  return candidate > from ? candidate : candidate + 86400000;
}

function nextRunAt(task, from = Date.now()) {
  const s = task.schedule;
  if (!s) return null;
  if (s.kind === 'interval') {
    const base = Number.isFinite(task.lastRunAt) ? task.lastRunAt : task.createdAt || from;
    const next = base + s.everyMs;
    return next > from ? next : from + s.everyMs;
  }
  if (s.kind === 'daily') return dailyNext(s, from);
  if (s.kind === 'once') return s.at;
  return null;
}

function isDue(task, now = Date.now()) {
  if (!task.enabled) return false;
  const next = Number.isFinite(task.nextRunAt) ? task.nextRunAt : nextRunAt(task, now);
  return next !== null && now >= next;
}

// Advance after a run: stamps lastRunAt, computes the next slot, disables
// one-shot tasks. Pure: returns a new task object.
function advance(task, now = Date.now()) {
  const next = {...task, lastRunAt: now};
  if (task.schedule.kind === 'once') {
    next.enabled = false;
    next.nextRunAt = null;
    return next;
  }
  next.nextRunAt = nextRunAt({...task, lastRunAt: now}, now);
  return next;
}

function scheduleLabel(task) {
  const s = task.schedule;
  if (!s) return 'no schedule';
  if (s.kind === 'interval') return 'every ' + Math.round(s.everyMs / 60000) + ' min';
  if (s.kind === 'daily') return 'daily ' + String(s.hourUtc).padStart(2, '0') + ':' + String(s.minuteUtc).padStart(2, '0') + ' UTC';
  if (s.kind === 'once') return 'once at ' + new Date(s.at).toISOString().slice(0, 16).replace('T', ' ');
  return s.kind;
}

// One scheduler tick: run due tasks through the host-provided runner while
// its single-flight guard admits them; persist advances. Never throws.
async function tick(store, {runTask, now = Date.now, log} = {}) {
  const tasks = loadTasks(store);
  const due = tasks.filter(t => isDue(t, now));
  if (!due.length) return {ran:[], skipped:[]};
  const ran = [], skipped = [];
  const updated = tasks.map(t => ({...t}));
  for (const task of due) {
    const slot = updated.find(t => t.id === task.id);
    let admitted = false;
    try { admitted = await runTask?.(task); } catch { admitted = false; }
    if (admitted) {
      Object.assign(slot, advance(task, now));
      ran.push(task.id);
    } else {
      skipped.push(task.id);
      try { log?.('warn', 'scheduler.skipped', String(task.id)); } catch {}
    }
  }
  try { await saveTasks(store, updated); } catch { /* bookkeeping only */ }
  return {ran, skipped};
}

class Scheduler {
  constructor(host, deps = {}) {
    this.host = host;
    this.deps = deps;
    this.timer = null;
  }
  start() {
    if (this.timer || this.host._disposed) return;
    const tickMs = this.deps.tickMs ?? TICK_MS;
    this.timer = setInterval(() => { void this.runTick(); }, tickMs);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  async runTick(now = Date.now()) {
    if (this.host._disposed) return {ran:[], skipped:[]};
    return tick(this.host.c.globalState, {
      now,
      log: (l, e, d) => this.host.log(l, e, d),
      runTask: task => this.host.runScheduledTask(task),
    });
  }
}

function taskRows(tasks) {
  return (tasks || []).slice(0, MAX_TASKS).map(t => ({
    label: (t.enabled ? '● ' : '○ ') + t.name,
    description: scheduleLabel(t) + (t.nextRunAt && t.enabled ? ' · next ' + new Date(t.nextRunAt).toISOString().slice(0, 16).replace('T', ' ') : '') + ' · ' + cleanText(t.prompt, 60),
    taskId: t.id,
    fence: true,
  }));
}

async function showScheduler(v, store, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  const rows = [...taskRows(loadTasks(store)), {label:'＋ Add scheduled task…', description:'Interval, daily (UTC) or once · runs as a normal chat turn when due', action:'add', fence:true}];
  const {scopedPicker} = require('./threads.cjs');
  const choice = await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Scheduled Tasks',
    placeHolder: 'Preview scheduler · private mode only · busy turns are skipped, never queued',
    canPickMany:false, ignoreFocusOut:true, matchOnDetail:true,
  });
  if (!choice || !active() || !rows.includes(choice)) return;
  if (choice.action === 'add') { await addTask(v, store, active); return; }
  if (choice.taskId) await taskActions(v, store, choice.taskId, active, options);
}

async function addTask(v, store, active) {
  const ask = async opts => {
    const val = await v.window.showInputBox?.(opts);
    return active() && typeof val === 'string' ? val.trim() : null;
  };
  const name = await ask({title:'SleepyCode Rust: new scheduled task', prompt:'Task name', placeHolder:'Morning summary', ignoreFocusOut:true});
  if (name === null) return;
  const prompt = await ask({title:'SleepyCode Rust: new scheduled task', prompt:'Prompt to send when due', placeHolder:'Summarize open changes', ignoreFocusOut:true});
  if (prompt === null) return;
  if (!prompt) { await v.window.showInformationMessage?.('A prompt is required. Nothing was saved.'); return; }
  const kind = await ask({title:'SleepyCode Rust: new scheduled task', prompt:'Schedule: "interval 60" (minutes), "daily 09:00" (UTC), or "once 30" (minutes from now)', placeHolder:'interval 60', ignoreFocusOut:true});
  if (kind === null) return;
  let schedule = null;
  const low = kind.toLowerCase();
  if (low.startsWith('interval')) {
    const mins = Number(low.slice('interval'.length).trim()) || 60;
    schedule = normalizeSchedule({kind:'interval', everyMs: mins * 60000});
  } else if (low.startsWith('daily')) {
    const m2 = /(\d{1,2}):(\d{2})/.exec(low);
    schedule = normalizeSchedule({kind:'daily', hourUtc: m2 ? Number(m2[1]) : 9, minuteUtc: m2 ? Number(m2[2]) : 0});
  } else if (low.startsWith('once')) {
    const mins = Number(low.slice('once'.length).trim()) || 60;
    schedule = normalizeSchedule({kind:'once', at: Date.now() + mins * 60000});
  }
  if (!schedule) { await v.window.showInformationMessage?.('That schedule could not be understood (cron is not offered). Nothing was saved.'); return; }
  const task = normalizeTask({name, prompt, schedule});
  if (!task) { await v.window.showInformationMessage?.('That task was not valid. Nothing was saved.'); return; }
  task.nextRunAt = nextRunAt(task);
  try { await saveTasks(store, [...loadTasks(store), task]); }
  catch { await v.window.showInformationMessage?.('The scheduled task could not be saved.'); return; }
  if (!active()) return;
  await v.window.showInformationMessage?.('Scheduled task "' + task.name + '" saved (' + scheduleLabel(task) + '). It runs only in private mode.');
}

async function taskActions(v, store, id, active, options = {}) {
  const tasks = loadTasks(store);
  const task = tasks.find(t => t.id === id);
  if (!task || !active()) return;
  const {scopedPicker} = require('./threads.cjs');
  const rows = [
    {label: task.enabled ? 'Disable task' : 'Enable task', toggled: !task.enabled, fence:true},
    {label:'Run now', run:true, fence:true},
    {label:'Delete task', del:true, fence:true},
    {label:'Cancel', fence:true},
  ];
  const pick = await scopedPicker(v, undefined, 'showQuickPick', rows, {
    title:'SleepyCode Rust: ' + task.name,
    placeHolder: scheduleLabel(task),
    canPickMany:false, ignoreFocusOut:true,
  });
  if (!pick || !active()) return;
  if (pick.del) {
    const yes = await v.window.showWarningMessage?.('Delete scheduled task "' + task.name + '"?', {modal:true}, 'Delete task');
    if (!active() || yes !== 'Delete task') return;
    try { await saveTasks(store, tasks.filter(t => t.id !== id)); }
    catch { await v.window.showInformationMessage?.('The task could not be deleted.'); return; }
    if (active()) await v.window.showInformationMessage?.('Scheduled task deleted.');
    return;
  }
  if (typeof pick.toggled === 'boolean') {
    try { await saveTasks(store, tasks.map(t => t.id === id ? {...t, enabled: pick.toggled} : t)); }
    catch { await v.window.showInformationMessage?.('The task could not be updated.'); return; }
    if (active()) await v.window.showInformationMessage?.('Scheduled task ' + (pick.toggled ? 'enabled' : 'disabled') + '.');
    return;
  }
  if (pick.run && typeof options.onRunNow === 'function') {
    try { await options.onRunNow(task); } catch { /* host reports */ }
  }
}

module.exports = {
  TASKS_KEY, MAX_TASKS, MAX_PROMPT_CHARS, TICK_MS, MIN_INTERVAL_MS, DEFAULT_INTERVAL_MS,
  normalizeSchedule, normalizeTask, loadTasks, saveTasks, nextRunAt, isDue, advance, scheduleLabel, tick, Scheduler,
  taskRows, showScheduler, addTask, taskActions,
};
