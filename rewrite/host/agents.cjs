'use strict';
// Preview agent roster: the fixed supervised profiles (Plan / Explore / Review),
// the plain default chat entry, and preview-owned custom agents
// (custom-agents.cjs). Choosing a built-in profile does not start anything by
// itself — the supervised child workflow still needs its own task
// confirmation, approved context and account checks. Custom agents can be
// created/deleted here and routed with a leading `@id` in a sent message;
// there is no composer pill and no model override.
const {profiles} = require('./agent-profiles.cjs');

const DEFAULT_AGENT = Object.freeze({
  id:'default', label:'SleepyCode', detail:'Plain chat — no supervised workflow', fence:true,
});

function rowsFor(customAgents = []) {
  const rows = [{...DEFAULT_AGENT}];
  for (const p of Object.values(profiles)) {
    const caps = Array.isArray(p.capabilities) && p.capabilities.length
      ? p.capabilities.join(', ')
      : 'text only';
    rows.push({
      label: p.label,
      detail: p.detail + ' · built-in · ' + caps,
      id: p.id,
      profile: true,
      fence: true,
    });
  }
  for (const a of customAgents || []) {
    rows.push({
      label: a.name,
      detail: '@' + a.id + ' · custom' + (a.prompt ? ' · has personality prompt' : ''),
      id: a.id,
      custom: true,
      fence: true,
    });
  }
  return rows;
}

async function showAgents(v, account, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  const store = options.store;
  const custom = require('./custom-agents.cjs');
  const load = () => { try { return custom.loadAgents(store); } catch { return []; } };
  const createRow = {label:'＋ Create custom agent…', description:'Name, id and an optional personality prompt (stored in this preview only)', create:true, fence:true};
  const rows = [...rowsFor(load()), createRow];
  const {scopedPicker} = require('./threads.cjs');
  const choice = await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Agents',
    placeHolder: 'Built-ins start their own confirmation flow · customs route via leading @id',
    canPickMany: false,
    ignoreFocusOut: true,
    matchOnDetail: true,
  });
  if (!choice || !active() || !rows.includes(choice)) return;
  if (choice.create) { await createCustomAgent(v, store, active); return; }
  if (choice.custom) { await customAgentActions(v, store, choice.id, active); return; }
  if (!choice.profile) return; // default chat: nothing to start
  if (typeof options.onProfile !== 'function') return;
  await options.onProfile(choice.id);
}

async function createCustomAgent(v, store, active) {
  const ask = async opts => {
    const val = await v.window.showInputBox?.(opts);
    return active() && typeof val === 'string' ? val : null;
  };
  const name = await ask({title:'SleepyCode Rust: new custom agent', prompt:'Display name', placeHolder:'e.g. Coach', ignoreFocusOut:true});
  if (name === null) return;
  const id = await ask({title:'SleepyCode Rust: new custom agent', prompt:'Agent id (letters, digits, _ or -; used as @id)', placeHolder:'coach', ignoreFocusOut:true});
  if (id === null) return;
  const prompt = await ask({title:'SleepyCode Rust: new custom agent', prompt:'Personality prompt (optional; blank for plain style)', placeHolder:'Be terse and concrete.', ignoreFocusOut:true});
  if (prompt === null) return;
  const agent = customNormalize({name, id, prompt});
  if (!agent) {
    await v.window.showInformationMessage?.('That agent could not be created. Check the name and id (built-in ids like plan/explore/review/default cannot be shadowed).');
    return;
  }
  const agents = loadSafe(store);
  if (findSafe(agents, agent.id)) {
    await v.window.showInformationMessage?.('An agent with id @' + agent.id + ' already exists. Delete it first to redefine it.');
    return;
  }
  try { await saveSafe(store, [...agents, agent]); } catch { /* reported below */ }
  if (!active()) return;
  await v.window.showInformationMessage?.('Custom agent @' + agent.id + ' created. Start a message with @' + agent.id + ' to route to it.');
}

async function customAgentActions(v, store, id, active) {
  const agents = loadSafe(store);
  const agent = findSafe(agents, id);
  if (!agent || !active()) return;
  const {scopedPicker} = require('./threads.cjs');
  const rows = [
    {label:'Delete custom agent @' + agent.id, action:'delete', fence:true},
    {label:'Cancel', action:'cancel', fence:true},
  ];
  const pick = await scopedPicker(v, undefined, 'showQuickPick', rows, {
    title:'SleepyCode Rust: @' + agent.id,
    placeHolder:'Custom agent · route by starting a message with @' + agent.id,
    canPickMany:false, ignoreFocusOut:true,
  });
  if (!pick || !active() || pick.action !== 'delete') return;
  const yes = await v.window.showWarningMessage?.(
    'Delete custom agent @' + agent.id + '?', {modal:true}, 'Delete agent');
  if (!active() || yes !== 'Delete agent') return;
  try { await saveSafe(store, agents.filter(a => a.id.toLowerCase() !== agent.id.toLowerCase())); }
  catch { await v.window.showInformationMessage?.('The custom agent could not be deleted. Nothing was changed.'); return; }
  if (active()) await v.window.showInformationMessage?.('Custom agent @' + agent.id + ' deleted.');
}

function customNormalize(raw) { try { return require('./custom-agents.cjs').normalizeAgent(raw); } catch { return null; } }
function loadSafe(store) { try { return require('./custom-agents.cjs').loadAgents(store); } catch { return []; } }
function findSafe(agents, id) { try { return require('./custom-agents.cjs').findAgent(agents, id); } catch { return undefined; } }
async function saveSafe(store, agents) { return require('./custom-agents.cjs').saveAgents(store, agents); }

module.exports = {showAgents, rowsFor, DEFAULT_AGENT, createCustomAgent, customAgentActions};
