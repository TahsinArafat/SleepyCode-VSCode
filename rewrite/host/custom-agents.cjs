'use strict';
// Preview-owned custom agents, modeled on stable's CustomAgentConfig:
// {id, name, color?, prompt?, model?, tools?{allow?, deny?}} stored under a
// preview key in globalState. Stable's `sleepycode.customAgents` is never
// read. Validation mirrors stable's host rules (id charset, name required,
// trimmed/deduped lists, built-in ids cannot be shadowed); the editor-side
// rule "not both allow and deny" is adopted too, unlike stable's tolerant
// host. `skills` scoping is not stored: stable persists it but never applies
// it, and the preview does not either.
//
// Effects in the preview:
//   - leading `@id` in a sent message routes to the agent: the token is
//     stripped and the agent prompt is framed as data by the Rust core
//     (agent_context), ephemeral like memory/skill context
//   - the roster command can create/delete custom agents
// No composer pill, no model override (the signed-in account model picker
// stays authoritative), no tool filtering (the preview chat has no tools).

const AGENTS_KEY = 'sleepycoderust.customAgents';
const MAX_AGENTS = 32;
const MAX_PROMPT_CHARS = 4000;
const MAX_LIST_ENTRIES = 32;
const ID_RE = /^[A-Za-z0-9_-]+$/;
const BUILTIN_IDS = new Set(['default', 'plan', 'explore', 'review']);

function cleanText(v, cap) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap);
}

function cleanList(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const item of v) {
    const s = cleanText(item, 64);
    if (s && !out.includes(s) && out.length < MAX_LIST_ENTRIES) out.push(s);
  }
  return out;
}

// Normalize one raw entry; returns null when invalid (never throws).
function normalizeAgent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = cleanText(raw.name, 80);
  if (!ID_RE.test(id) || id.length > 64 || !name) return null;
  if (BUILTIN_IDS.has(id.toLowerCase())) return null;
  const entry = {id, name};
  const color = cleanText(raw.color, 32);
  if (color) entry.color = color;
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, MAX_PROMPT_CHARS) : '';
  if (prompt) entry.prompt = prompt;
  const model = cleanText(raw.model, 128);
  if (model) entry.model = model;
  const tools = raw.tools && typeof raw.tools === 'object' && !Array.isArray(raw.tools) ? raw.tools : {};
  const allow = cleanList(tools.allow);
  const deny = cleanList(tools.deny);
  if (allow.length && deny.length) return null; // editor rule: never both
  if (allow.length || deny.length) entry.tools = {...(allow.length ? {allow} : {}), ...(deny.length ? {deny} : {})};
  return entry;
}

function loadAgents(store) {
  let raw;
  try { raw = store?.get?.(AGENTS_KEY, []); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const agent = normalizeAgent(item);
    if (!agent) continue;
    const key = agent.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(agent);
    if (out.length >= MAX_AGENTS) break;
  }
  return out;
}

async function saveAgents(store, agents) {
  const clean = [];
  const seen = new Set();
  for (const item of (agents || []).slice(0, MAX_AGENTS)) {
    const agent = normalizeAgent(item);
    if (!agent) continue;
    const key = agent.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(agent);
  }
  await store?.update?.(AGENTS_KEY, clean);
  return clean;
}

function findAgent(agents, id) {
  if (typeof id !== 'string' || !id) return undefined;
  const wanted = id.toLowerCase();
  return (agents || []).find(a => a.id.toLowerCase() === wanted);
}

// Leading-token mention only (stable parity): /^\\s*@id\\s+(rest)$/ or a bare
// "@id". Unmatched mentions leave the text unchanged.
const MENTION_RE = /^\s*@([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/;
function parseMention(text, agents) {
  if (typeof text !== 'string') return null;
  const m = MENTION_RE.exec(text);
  if (!m) return null;
  const agent = findAgent(agents, m[1]);
  if (!agent) return null;
  return {agent, text: (m[2] ?? '').trim()};
}

// Bounded prompt block framed as data by the Rust core (<= 2 KiB handled
// there); returns '' when the agent carries no prompt.
function agentContext(agent) {
  if (!agent?.prompt) return '';
  return 'Custom agent "' + cleanText(agent.name, 80) + '" personality and style:\n' + String(agent.prompt).slice(0, 2000);
}

module.exports = {
  AGENTS_KEY, MAX_AGENTS, MAX_PROMPT_CHARS, BUILTIN_IDS,
  normalizeAgent, loadAgents, saveAgents, findAgent, parseMention, agentContext,
};
