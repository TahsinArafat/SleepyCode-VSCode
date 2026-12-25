'use strict';
// Preview agent roster: the fixed supervised profiles (Plan / Explore / Review)
// plus the plain default chat entry. Read-only listing; choosing a profile
// does not start anything by itself — the supervised child workflow still
// needs its own task confirmation, approved context and account checks.
// There are no custom agents, composer routing or @mentions in the preview.
const {profiles} = require('./agent-profiles.cjs');

const DEFAULT_AGENT = Object.freeze({
  id:'default', label:'SleepyCode', detail:'Plain chat — no supervised workflow', fence:true,
});

function rowsFor() {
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
  return rows;
}

async function showAgents(v, account, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  const rows = rowsFor();
  const {scopedPicker} = require('./threads.cjs');
  const choice = await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Agents',
    placeHolder: 'Built-in supervised workflows · choosing one starts its own confirmation flow',
    canPickMany: false,
    ignoreFocusOut: true,
    matchOnDetail: true,
  });
  if (!choice || !active() || !rows.includes(choice)) return;
  if (!choice.profile) return; // default chat: nothing to start
  if (typeof options.onProfile !== 'function') return;
  await options.onProfile(choice.id);
}

module.exports = {showAgents, rowsFor, DEFAULT_AGENT};
