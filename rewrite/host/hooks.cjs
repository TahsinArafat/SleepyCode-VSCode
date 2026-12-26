'use strict';
// Preview-owned hook rules, modeled on stable's hooks.ts/hook-rules.ts:
// {id, name, event, matcher?{tool?, pathGlob?, contains?}, action, message?,
// enabled} stored under a preview key. Stable's `sleepycode.hooks` is never
// read. Evaluation mirrors stable exactly: first `block` short-circuits,
// otherwise the last triggered rule wins; malformed rules are dropped on
// load; `block`/`requireApproval` require a message.
//
// Enforcement reality (honest, matched to stable's own semantics):
//   - onMessage / onAgentStart: a `block` cancels the turn before it starts
//   - onEdit: a `block` vetoes applying a reviewed selection replacement
//   - onAgentEnd / afterTool / beforeTool: evaluated for `warn`/`log`
//     notices only (the preview chat has no tool loop to gate)
//   - requireApproval maps to a modal confirmation (stable never blocks on
//     it; the preview asks the user, which is stronger and labelled as such)
//   - lifecycle `warn`/`log` surface as notices; nothing is scheduled here

const HOOKS_KEY = 'sleepycoderust.hooks';
const MAX_HOOKS = 64;
const EVENTS = Object.freeze(['beforeTool', 'afterTool', 'onAgentStart', 'onAgentEnd', 'onEdit', 'onCommand', 'onMessage']);
const ACTIONS = Object.freeze(['allow', 'block', 'warn', 'log', 'requireApproval']);

function cleanText(v, cap) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap);
}

function normalizeMatcher(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const m = {};
  const tool = cleanText(raw.tool, 64);
  const pathGlob = cleanText(raw.pathGlob, 200);
  const contains = cleanText(raw.contains, 200);
  if (tool) m.tool = tool;
  if (pathGlob) m.pathGlob = pathGlob;
  if (contains) m.contains = contains;
  return Object.keys(m).length ? m : undefined;
}

function normalizeHook(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = cleanText(raw.id, 64) || 'hook-' + Math.random().toString(36).slice(2, 10);
  const name = cleanText(raw.name, 80) || 'Untitled rule';
  const event = EVENTS.includes(raw.event) ? raw.event : null;
  if (!event) return null;
  let action = ACTIONS.includes(raw.action) ? raw.action : 'warn';
  const message = cleanText(raw.message, 300);
  if ((action === 'block' || action === 'requireApproval') && !message) action = 'warn';
  const entry = {id, name, event, action, enabled: raw.enabled !== false};
  const matcher = normalizeMatcher(raw.matcher);
  if (matcher) entry.matcher = matcher;
  if (message) entry.message = message;
  return entry;
}

function loadHooks(store) {
  let raw;
  try { raw = store?.get?.(HOOKS_KEY, []); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const hook = normalizeHook(item);
    if (!hook || seen.has(hook.id)) continue;
    seen.add(hook.id);
    out.push(hook);
    if (out.length >= MAX_HOOKS) break;
  }
  return out.filter(h => h.enabled);
}

async function saveHooks(store, hooks) {
  const clean = [];
  const seen = new Set();
  for (const item of (hooks || []).slice(0, MAX_HOOKS)) {
    const hook = normalizeHook(item);
    if (!hook || seen.has(hook.id)) continue;
    seen.add(hook.id);
    clean.push(hook);
  }
  await store?.update?.(HOOKS_KEY, clean);
  return clean;
}

// Minimal glob: ** crosses separators, * and ? stay within a segment.
function globToRegExp(glob) {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` matches zero or more segments; bare `**` matches everything.
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
        else { re += '.*'; i++; }
      }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$');
}

function matches(hook, event) {
  if (hook.event !== event.type) return false;
  const m = hook.matcher;
  if (!m) return true;
  if (m.tool !== undefined && event.tool !== m.tool) return false;
  if (m.pathGlob !== undefined) {
    const p = String(event.path || '');
    if (!globToRegExp(m.pathGlob).test(p)) return false;
  }
  if (m.contains !== undefined) {
    const hay = [event.text, event.tool, event.path].filter(Boolean).join('\n');
    if (!hay.includes(m.contains)) return false;
  }
  return true;
}

// Stable semantics: first block wins immediately; otherwise last triggered.
function evaluateHooks(hooks, event) {
  let decision = null;
  for (const hook of hooks || []) {
    if (!hook.enabled || !matches(hook, event)) continue;
    if (hook.action === 'block') return {action:'block', hook};
    decision = {action: hook.action, hook};
  }
  return decision;
}

module.exports = {
  HOOKS_KEY, MAX_HOOKS, EVENTS, ACTIONS,
  normalizeHook, normalizeMatcher, loadHooks, saveHooks, globToRegExp, matches, evaluateHooks,
};
