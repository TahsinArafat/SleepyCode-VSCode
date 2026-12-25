'use strict';
// Read-only preview usage viewer. Shows only the bounded numeric projection
// from the Rust account wire (balance, window costs/limits, free tokens, rpm)
// plus the local signed-in presentation. No email, token, URL, credential or
// upstream text crosses this boundary; the QuickPick is cancelled when the
// account presentation changes underneath it.

const FIELDS = [
  ['balanceUsd', 'Balance', v => '$' + v.toFixed(2)],
  ['monthlyUsageUsd', 'Monthly spend', v => '$' + v.toFixed(2)],
  ['monthlyAllowanceUsd', 'Monthly allowance', v => '$' + v.toFixed(2)],
  ['cost5h', 'Cost (5h window)', v => '$' + v.toFixed(2)],
  ['limit5h', 'Limit (5h window)', v => '$' + v.toFixed(2)],
  ['cost24h', 'Cost (24h window)', v => '$' + v.toFixed(2)],
  ['limit24h', 'Limit (24h window)', v => '$' + v.toFixed(2)],
  ['costWeekly', 'Cost (7d window)', v => '$' + v.toFixed(2)],
  ['limitWeekly', 'Limit (7d window)', v => '$' + v.toFixed(2)],
  ['costMonthly', 'Cost (30d window)', v => '$' + v.toFixed(2)],
  ['limitMonthly', 'Limit (30d window)', v => '$' + v.toFixed(2)],
  ['freeTokensToday', 'Free tokens today', v => Math.round(v).toLocaleString('en-US')],
  ['freeTokenLimit', 'Free token limit', v => Math.round(v).toLocaleString('en-US')],
  ['rpmLimit', 'Requests per minute', v => String(Math.round(v))],
];

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e15 ? value : undefined;
}

function rowsFor(usage, snapshot) {
  const rows = [];
  if (snapshot?.status === 'signedIn') {
    const who = [snapshot.plan, snapshot.model ? 'model: ' + snapshot.model : ''].filter(Boolean).join(' · ');
    rows.push({label: who ? 'Signed in · ' + who : 'Signed in', description: 'SleepyAI account (preview)', fence:true});
  }
  if (usage && typeof usage === 'object') {
    for (const [key, label, format] of FIELDS) {
      const value = num(usage[key]);
      if (value !== undefined) rows.push({label, description: format(value), fence:true});
    }
  }
  return rows;
}

async function showUsage(v, account, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  // Local aggregates work signed out and never block the live figures below.
  let local = [];
  try { local = require('./usage-log.cjs').localRows(options.localRecords ? options.localRecords() : []); } catch { local = []; }
  let usage;
  try {
    usage = await account.usage();
  } catch (e) {
    if (!active()) return;
    if (local.length) {
      await showPicker(v, signal, local, options.resetUsage);
      return;
    }
    const code = e && typeof e.code === 'string' ? e.code : 'unavailable';
    const messages = {
      signed_out: 'Sign in with SleepyAI to see usage and limits.',
      unauthorized: 'Reconnect your SleepyAI account to see usage and limits.',
      network: 'SleepyAI could not be reached. Your account and chat were kept.',
      unavailable: 'SleepyAI usage is unavailable right now.',
      invalid: 'SleepyAI usage could not be read.',
      changed: 'Your account changed. Open Usage again to see the current account.',
      storage: 'VS Code could not access the saved sign-in. Open Account to retry.',
    };
    await v.window.showInformationMessage(messages[code] || messages.unavailable);
    return;
  }
  if (!active()) return;
  const rows = [...local, ...rowsFor(usage, account.snapshot?.())];
  if (!rows.length) {
    await v.window.showInformationMessage('No usage figures are available for this account yet.');
    return;
  }
  await showPicker(v, signal, rows, options.resetUsage);
}

async function showPicker(v, signal, rows, resetUsage) {
  const items = [...rows, {label: 'Reset local usage log…', description: 'Clears only this preview’s local 90-day log (SleepyAI figures unchanged)', reset: true}];
  // scopedPicker cancels the pick when the privacy signal aborts (sign-out or
  // workspace change), so a stale account's figures never stay on screen.
  const {scopedPicker} = require('./threads.cjs');
  const pick = await scopedPicker(v, signal, 'showQuickPick', items, {
    title: 'SleepyCode Rust: Usage & Limits',
    placeHolder: 'Read-only · SleepyAI figures + local log',
    canPickMany: false,
    ignoreFocusOut: true,
  });
  if (pick?.reset && typeof resetUsage === 'function') await resetUsage();
}

module.exports = {showUsage, rowsFor, FIELDS};
