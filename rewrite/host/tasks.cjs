'use strict';
// Preview tasks roster: hook rules and scheduled tasks are NOT available in
// the preview. Stable enforces hook rules in-process around its tool loop
// and runs scheduled prompts on a timer; the preview has neither a tool
// surface to gate nor a scheduler, so this roster explains that honestly
// instead of displaying imported rules as if they fired. Nothing here is
// read from stable storage, and choosing a row starts nothing.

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

function rowsFor() {
  const rows = [
    {
      label:'Hook rules',
      description:'Not enforced in the preview · stable hook rules are not read or imported',
      fence:true,
    },
    {
      label:'Scheduled tasks',
      description:'Not available in the preview · no background prompts run',
      fence:true,
    },
  ];
  for (const [event, label] of Object.entries(HOOK_EVENTS)) {
    rows.push({
      label: label + ' (' + event + ')',
      description: 'would gate: ' + HOOK_ACTIONS.join(', ') + ' · preview: not enforced',
      fence:true,
    });
  }
  return rows;
}

async function showTasks(v, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  if (signal?.aborted || stillCurrent() !== true) return;
  const rows = rowsFor();
  const {scopedPicker} = require('./threads.cjs');
  await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Tasks',
    placeHolder: 'Read-only · hook rules and scheduled tasks are not enforced in the preview',
    canPickMany: false,
    ignoreFocusOut: true,
    matchOnDetail: true,
  });
}

module.exports = {showTasks, rowsFor, HOOK_EVENTS, HOOK_ACTIONS};
