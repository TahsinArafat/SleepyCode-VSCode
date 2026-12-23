'use strict';

// Explicit command only, lazy-loaded by the caller. This owns ONE child action,
// not the parent's conversation. No account credentials, parent transcript,
// history, file APIs, tool executors or transport are imported here.
const {selectProfile, createProfileRun} = require('./agent-profiles.cjs');
const active = new WeakSet();
const DEAD = Symbol('interrupted');
const LIMIT = Object.freeze({task:4096, context:16384, wireReply:24576, summary:8192, timeMs:150000});
const BAD = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f\ufeff]/u;
const UNPAIRED = /[\ud800-\udfff]/u; // with /u astral pairs are single scalars
const fixed = Object.freeze;
function text(s, bytes) {
  return typeof s === 'string' && s.length <= bytes && Buffer.byteLength(s) <= bytes &&
    !BAD.test(s) && !UNPAIRED.test(s);
}
function validTask(s) {
  return text(s,LIMIT.task) && s.trim().length > 0 && !/[\r\n\t]/u.test(s);
}
function signalLike(s) {
  return s && typeof s.aborted === 'boolean' && typeof s.addEventListener === 'function' &&
    typeof s.removeEventListener === 'function';
}
function exact(o, keys) {
  return o && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o,k));
}
function boundedSummary(s) {
  if (!text(s,LIMIT.wireReply) || !s.trim()) return;
  if (Buffer.byteLength(s) <= LIMIT.summary) return {text:s,truncated:false};
  const suffix='\n[Summary shortened to fit this view.]', room=LIMIT.summary-Buffer.byteLength(suffix);
  const scalars=[]; let bytes=0;
  for (const ch of s) {
    const n=Buffer.byteLength(ch); if (bytes+n>room) break;
    bytes+=n; scalars.push(ch);
  }
  return {text:scalars.join('')+suffix,truncated:true};
}
// Parent Stop must settle even if a connector/picker ignores cancellation.
// In-flight local work may complete later: every hook separately rejects it.
function waiting(signal, fn) {
  return new Promise((resolve,reject)=>{
    let ended=false;
    const finish=(f,value)=>{if(ended)return; ended=true; signal.removeEventListener('abort',stop);f(value);};
    const stop=()=>finish(resolve,DEAD);
    signal.addEventListener('abort',stop,{once:true});
    if(signal.aborted){stop();return;}
    try{Promise.resolve(fn()).then(v=>finish(resolve,v),e=>finish(reject,e));}
    catch(e){finish(reject,e);}
  });
}
async function confirmTask(v, role, initialTask, signal, current) {
  if(!current() || !v.window?.showInputBox || !v.CancellationTokenSource) return;
  const ui=new v.CancellationTokenSource(), cancel=()=>{try{ui.cancel();}catch{}};
  signal.addEventListener('abort',cancel,{once:true});
  try {
    if(!current()) return;
    const input=await waiting(signal,()=>v.window.showInputBox({
      title:'Start SleepyCode '+role.label,
      prompt:role.id==='plan'?'Enter one task for your selected SleepyAI model. Plan uses one model request and no tools. Requests can use your quota.':'Enter one task for your selected SleepyAI model. Up to four model requests may use your quota. Review each local tool result before sharing it.',
      placeHolder:'What should this workflow do?', value:initialTask??'',
      validateInput:value=>validTask(value)?undefined:'Enter one line of up to 4 KiB.'
    },ui.token));
    return current() && validTask(input) ? input : undefined;
  } finally {
    signal.removeEventListener('abort',cancel);
    try{ui.dispose();}catch{}
  }
}
const CLOSED = s => fixed({status:s});
const inert = s => fixed({stop(){},done:Promise.resolve(CLOSED(s))});

// Return immediately with {stop,done}; Stop never aborts the caller's signal.
// The trusted host supplies two narrowly scoped functions (not model tools):
// - chooseApprovedContext({profile,task,signal,stillCurrent}) returns a receipt
//   {text,recheck}. Use '' for an explicitly task-only run; undefined cancels.
//   recheck({signal,stillCurrent,expectedText}) revalidates the EXACT reviewed text, target
//   account/model, workspace root and current file version(s) without widening it.
// - runLoop is the SAME existing approved local turn driver, not a new provider.
//   It accepts {profileId,instruction,capabilities,task,approvedContext,signal,
//   stillCurrent,onTrace}, returns {text}. No ambient parent history is passed.
//   Before EVERY model request it must await onTrace({type:'round'}), take the
//   returned per-round capability list, and recheck stillCurrent() at dispatch.
//   For actual typed calls (never model prose), await {type:'request',name}
//   BEFORE showing or executing a tool; ordinary native approval is still
//   required. After review, await {type:'settled',decision:'approved'|'skipped'}
//   before carrying a result onward. Await {type:'finish'} on final text.
//   Every hook can return false: abort immediately without another operation.
//   The runtime must enforce its own time/size limits and fixed Rust profile
//   enum as well. There is no tool/entry point here for a model to start a child.
// Public onTrace receives fixed metadata only. A successful summary is for local
// display, never automatically appended to parent history or sent to a model.
function startProfileChild(v, {
  parentSignal, stillCurrent, capabilities, initialTask, chooseApprovedContext,
  runLoop, onTrace
} = {}) {
  const win=v?.window;
  if(!win || typeof win !== 'object' || !signalLike(parentSignal) ||
    typeof stillCurrent!=='function' || typeof chooseApprovedContext!=='function' ||
    typeof runLoop!=='function' || !Array.isArray(capabilities) || capabilities.length>32 ||
    !capabilities.every(c=>typeof c==='string' && c.length<=64) ||
    (initialTask!==undefined && initialTask!=='' && !validTask(initialTask)) ||
    (onTrace!==undefined && typeof onTrace!=='function')) return inert('unavailable');
  if(active.has(win)) return inert('busy');
  if(parentSignal.aborted) return inert('stopped');
  const ceiling=fixed(capabilities.slice()), controller=new AbortController(), signal=controller.signal;
  let reason, lease, timer;
  const stopAs=s=>{if(!signal.aborted){reason=s;controller.abort();}};
  const parentStop=()=>stopAs('stopped'), stop=()=>stopAs('stopped');
  function baseCurrent() {
    if(signal.aborted || parentSignal.aborted) return false;
    try {if(stillCurrent()===true)return true;}catch{}
    stopAs('changed'); return false;
  }
  active.add(win);
  parentSignal.addEventListener('abort',parentStop,{once:true});
  if(parentSignal.aborted) parentStop();
  const done=(async()=>{
    let round, op, entered=false, finishRequested=false, gateBusy=false;
    const failure=s=>{stopAs(s);return false;};
    try {
      if(!baseCurrent())return CLOSED(reason||'stopped');
      const role=await selectProfile(v,{stillCurrent:baseCurrent,signal});
      if(!baseCurrent()||!role)return CLOSED(reason||'cancelled');
      lease=createProfileRun(role,{capabilities:ceiling,stillCurrent:baseCurrent,signal});
      round=lease?.beginRound();
      const current=()=>baseCurrent() && lease?.current(round)===true;
      if(!current())return CLOSED(reason||'changed');
      const task=await confirmTask(v,role,initialTask,signal,current);
      if(!current())return CLOSED(reason||'changed');
      if(!task)return CLOSED('cancelled');
      timer=setTimeout(()=>stopAs('timed_out'),LIMIT.timeMs);timer.unref?.();
      const receipt=await waiting(signal,()=>chooseApprovedContext(fixed({profile:role.id,task,signal,stillCurrent:current})));
      if(!current()||receipt===DEAD)return CLOSED(reason||'changed');
      if(receipt==null)return CLOSED('cancelled');
      if(typeof receipt!=='object')return CLOSED('unavailable');
      // Capture once. Neither a mutable container nor the rest of the parent
      // data structure crosses the transport boundary.
      const approvedContext=receipt.text, check=receipt.recheck;
      if(!text(approvedContext,LIMIT.context)||typeof check!=='function')return CLOSED('unavailable');
      const fresh=async()=>current() &&
        await waiting(signal,()=>check(fixed({signal,stillCurrent:current,expectedText:approvedContext})))===true && current();
      if(!await fresh())return CLOSED(reason||'changed');
      // Trace is informational; its (possibly asynchronous) consumer is never consent.
      const emitLast=()=>{const event=lease.trace().at(-1);if(event && onTrace)Promise.resolve(onTrace(event)).catch(()=>{});};
      async function gate(event) {
        // A single pending gate owns its async recheck. Two concurrent model
        // rounds or a callback arriving after final text fail rather than race.
        if(!current()||gateBusy||finishRequested)return failure('invalid_run');
        gateBusy=true;
        try {
          if(exact(event,['type'])&&event.type==='round'&&!entered&&!op){
            if(!await fresh())return failure('changed');
            entered=true;
            return fixed({toolRound:round.toolRound,capabilities:round.capabilities});
          }
          if(exact(event,['type','name'])&&event.type==='request'&&entered&&!op){
            op=lease.requestTool(round,event.name);
            return op ? true : failure('invalid_run');
          }
          if(exact(event,['type','decision'])&&event.type==='settled'&&entered&&op){
            if(!lease.settleTool(op,event.decision))return failure('invalid_run');
            op=undefined;round=lease.beginRound();entered=false;
            if(!current())return failure('changed');
            emitLast();return current();
          }
          if(exact(event,['type'])&&event.type==='finish'&&entered&&!op){
            finishRequested=true;return true;
          }
          return failure('invalid_run');
        }catch{return failure('unavailable');}
        finally{gateBusy=false;}
      }
      const output=await waiting(signal,()=>runLoop(fixed({
        profileId:role.id,instruction:role.instruction,capabilities:round.capabilities,
        task,approvedContext,signal,stillCurrent:current,onTrace:gate
      })));
      if(!current()||output===DEAD)return CLOSED(reason||'changed');
      if(gateBusy||!finishRequested||!exact(output,['text']))return CLOSED('invalid_run');
      const summary=boundedSummary(output.text);if(!summary)return CLOSED('invalid_run');
      const outcome=lease.finish(round);
      if(!outcome||!lease.trace().length)return CLOSED(reason||'changed');
      emitLast();
      // An observer can synchronously stop or switch account while handling the
      // final receipt. Never reveal the completed child summary after that.
      if(!baseCurrent()||!lease.trace().length)return CLOSED(reason||'changed');
      return fixed({status:'finished',profile:outcome.profile,label:outcome.label,...summary});
    }catch{return CLOSED(reason||'unavailable');}
    finally{
      clearTimeout(timer);lease?.cancel();parentSignal.removeEventListener('abort',parentStop);
      active.delete(win);stopAs('closed');
    }
  })();
  return fixed({stop,done});
}

module.exports=Object.freeze({startProfileChild});
