'use strict';
// Preview tasks roster: preview-owned hook rules (enforced at the points
// that exist in the preview — see hooks.cjs) plus an honest note that
// scheduled tasks are a separate surface (scheduler.cjs). Stable's
// `sleepycode.hooks` / `sleepycode.scheduledTasks` are never read; rules
// shown here are this preview's own.

const HOOK_EVENTS = Object.freeze({
  beforeTool:'Before a tool runs',
  afterTool:'After a tool runs',
  onEdit:'Before a file edit',
  onCommand:'Before a command',
  onMessage:'When you send a message',
  onAgentStart:'When a run starts',
  onAgentEnd:'When a run ends',
});
const HOOK_ACTIONS = Object.freeze(['allow', 'block', 'warn', 'log', 'requireApproval']);

function ruleLabel(hook) {
  const parts = [hook.event, hook.action];
  if (hook.matcher?.tool) parts.push('tool=' + hook.matcher.tool);
  if (hook.matcher?.pathGlob) parts.push('path=' + hook.matcher.pathGlob);
  if (hook.matcher?.contains) parts.push('contains="' + hook.matcher.contains + '"');
  return parts.join(' · ');
}

function rowsFor(hooks = [], scheduledCount = 0) {
  const rows = [];
  for (const hook of hooks) {
    rows.push({
      label: hook.name,
      description: ruleLabel(hook) + (hook.message ? ' · ' + hook.message : ''),
      hookId: hook.id,
      fence: true,
    });
  }
  rows.push({
    label:'Scheduled tasks',
    description: scheduledCount
      ? scheduledCount + ' preview task(s) configured · managed in the scheduler picker below'
      : 'None configured in the preview · open the scheduler to add one',
    action:'scheduler',
    fence:true,
  });
  rows.push({
    label:'＋ Add hook rule…',
    description:'Preview-owned rule (event, action, optional matcher) · enforced on send/edit/lifecycle',
    action:'add',
    fence:true,
  });
  return rows;
}

async function showTasks(v, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  const store = options.store;
  const load = () => { try { return require('./hooks.cjs').loadHooks(store); } catch { return []; } };
  let scheduledCount = 0;
  try { scheduledCount = require('./scheduler.cjs').loadTasks(store).filter(t => t.enabled).length; } catch { scheduledCount = 0; }
  const rows = rowsFor(load(), scheduledCount);
  const {scopedPicker} = require('./threads.cjs');
  const choice = await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Tasks',
    placeHolder: 'Preview hook rules are enforced · scheduled tasks run in the preview scheduler',
    canPickMany: false,
    ignoreFocusOut: true,
    matchOnDetail: true,
  });
  if (!choice || !active() || !rows.includes(choice)) return;
  if (choice.action === 'scheduler') {
    if (typeof options.onScheduler === 'function') await options.onScheduler();
    return;
  }
  if (choice.action === 'add') { await addHookRule(v, store, active); return; }
  if (choice.hookId) { await hookActions(v, store, choice.hookId, active); return; }
}

async function addHookRule(v, store, active) {
  const hooksMod = require('./hooks.cjs');
  const ask = async opts => {
    const val = await v.window.showInputBox?.(opts);
    return active() && typeof val === 'string' ? val.trim() : null;
  };
  const name = await ask({title:'SleepyCode Rust: new hook rule', prompt:'Rule name', placeHolder:'Block deploy messages', ignoreFocusOut:true});
  if (name === null) return;
  const event = await ask({title:'SleepyCode Rust: new hook rule', prompt:'Event: ' + hooksMod.EVENTS.join(', '), placeHolder:'onMessage', ignoreFocusOut:true});
  if (event === null || !hooksMod.EVENTS.includes(event)) {
    if (event !== null) await v.window.showInformationMessage?.('Unknown hook event. Nothing was saved.');
    return;
  }
  const action = await ask({title:'SleepyCode Rust: new hook rule', prompt:'Action: ' + hooksMod.ACTIONS.join(', '), placeHolder:'block', ignoreFocusOut:true});
  if (action === null || !hooksMod.ACTIONS.includes(action)) {
    if (action !== null) await v.window.showInformationMessage?.('Unknown hook action. Nothing was saved.');
    return;
  }
  const contains = await ask({title:'SleepyCode Rust: new hook rule', prompt:'Contains matcher (optional, blank for all)', placeHolder:'deploy', ignoreFocusOut:true});
  if (contains === null) return;
  const message = await ask({title:'SleepyCode Rust: new hook rule', prompt:'Message (required for block/requireApproval)', placeHolder:'Deploy blocked by preview hook', ignoreFocusOut:true});
  if (message === null) return;
  const hook = hooksMod.normalizeHook({name, event, action, message: message || undefined, matcher: contains ? {contains} : undefined});
  if (!hook) { await v.window.showInformationMessage?.('That rule was not valid. Nothing was saved.'); return; }
  let all = [];
  try { all = hooksMod.loadHooks(store); } catch { all = []; }
  // loadHooks filters disabled; re-read raw for a faithful append.
  let raw = [];
  try { raw = store?.get?.(hooksMod.HOOKS_KEY, []); } catch { raw = []; }
  if (!Array.isArray(raw)) raw = [];
  try { await hooksMod.saveHooks(store, [...raw, hook]); }
  catch { await v.window.showInformationMessage?.('The hook rule could not be saved.'); return; }
  if (!active()) return;
  await v.window.showInformationMessage?.('Hook rule "' + hook.name + '" saved (' + hook.event + ' → ' + hook.action + ').');
}

async function hookActions(v, store, id, active) {
  const hooksMod = require('./hooks.cjs');
  let raw = [];
  try { raw = store?.get?.(hooksMod.HOOKS_KEY, []); } catch { raw = []; }
  if (!Array.isArray(raw)) raw = [];
  const hook = raw.map(h => hooksMod.normalizeHook(h)).find(h => h && h.id === id);
  if (!hook || !active()) return;
  const {scopedPicker} = require('./threads.cjs');
  const rows = [
    {label: hook.enabled ? 'Disable rule' : 'Enable rule', toggled: !hook.enabled, fence:true},
    {label:'Delete rule', del:true, fence:true},
    {label:'Cancel', fence:true},
  ];
  const pick = await scopedPicker(v, undefined, 'showQuickPick', rows, {
    title:'SleepyCode Rust: ' + hook.name,
    placeHolder: ruleLabel(hook),
    canPickMany:false, ignoreFocusOut:true,
  });
  if (!pick || !active()) return;
  if (pick.del) {
    const yes = await v.window.showWarningMessage?.('Delete hook rule "' + hook.name + '"?', {modal:true}, 'Delete rule');
    if (!active() || yes !== 'Delete rule') return;
    try { await hooksMod.saveHooks(store, raw.filter(h => h?.id !== id)); }
    catch { await v.window.showInformationMessage?.('The rule could not be deleted.'); return; }
    if (active()) await v.window.showInformationMessage?.('Hook rule deleted.');
    return;
  }
  if (typeof pick.toggled === 'boolean') {
    try { await hooksMod.saveHooks(store, raw.map(h => h?.id === id ? {...h, enabled: pick.toggled} : h)); }
    catch { await v.window.showInformationMessage?.('The rule could not be updated.'); return; }
    if (active()) await v.window.showInformationMessage?.('Hook rule ' + (pick.toggled ? 'enabled' : 'disabled') + '.');
  }
}

module.exports = {showTasks, rowsFor, HOOK_EVENTS, HOOK_ACTIONS, ruleLabel, addHookRule, hookActions};
