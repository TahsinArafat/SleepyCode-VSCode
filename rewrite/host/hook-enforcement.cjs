'use strict';
// Enforcement glue between the hook engine (hooks.cjs) and the preview host.
// Pure decision mapping: given the engine's verdict and the event kind,
// decide whether the turn proceeds. The host owns the actual prompts and
// notices; this module owns the policy table so tests pin it exactly.
//
//   gate events (before the action runs): onMessage, onAgentStart, onEdit
//     block           -> cancelled (action never starts)
//     requireApproval -> needs modal confirmation; decline cancels
//     warn/log/allow  -> proceed (warn surfaces a notice)
//   lifecycle events (after the fact): onAgentEnd, afterTool, beforeTool
//     (no tool loop), onCommand — notices only, never cancellations.

const GATE_EVENTS = new Set(['onMessage', 'onAgentStart', 'onEdit']);

function planFor(eventType, decision) {
  if (!decision) return {proceed:true};
  if (!GATE_EVENTS.has(eventType)) {
    return {proceed:true, notice: decision.action === 'allow' ? null : decision};
  }
  switch (decision.action) {
    case 'block': return {proceed:false, reason:'blocked', hook:decision.hook};
    case 'requireApproval': return {proceed:false, needsApproval:true, hook:decision.hook};
    case 'warn': return {proceed:true, notice:decision};
    default: return {proceed:true};
  }
}

module.exports = {GATE_EVENTS, planFor};
