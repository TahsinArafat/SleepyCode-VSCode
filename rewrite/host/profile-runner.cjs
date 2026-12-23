'use strict';
// The user-started child reuses Agent's bounded turn loop. The only context
// available in this increment is the task explicitly entered in the editor.
// No parent history, implicit selection, filesystem scan or edit permission.
const {startProfileChild}=require('./profile-child.cjs');
const {agentTurn}=require('./agent-turn.cjs');
const {LABELS}=require('./workspace-call.cjs');
const TOOL_CEILING=Object.freeze(Object.keys(LABELS));
const NAMES=Object.freeze({plan:'Plan',explore:'Explore',review:'Review'});
const STOP=()=>new Error('The supervised workflow stopped.');
const BASE='https://www.sleepyai.org/api/v1';

function runSpecialist({v,parentSignal,stillCurrent,credentials,model,label,workspace,infer,listLocal,listSearchLocal,readLocal,onStatus,onReceipt}){
  const status=(profile,phase,round)=>onStatus?.({label:NAMES[profile],phase,round});
  return startProfileChild(v,{parentSignal,stillCurrent,capabilities:TOOL_CEILING,
    chooseApprovedContext:({profile,stillCurrent:current})=>{
      if(!Object.hasOwn(NAMES,profile)||!current())return;
      status(profile,'planning',0);
      return {text:'',recheck:({expectedText,stillCurrent:checked})=>expectedText===''&&checked()&&current()};
    },
    runLoop:async({profileId,task,approvedContext,signal,stillCurrent:current,onTrace})=>{
      if(!Object.hasOwn(NAMES,profileId)||approvedContext!==''||!current()||signal.aborted)throw STOP();
      const dest=await credentials();
      if(!current()||signal.aborted||dest?.model!==model||typeof dest.apiKey!=='string'||dest.apiKey.length<4||dest.apiKey.length>8192)throw STOP();
      const request={base_url:BASE,api_key:dest.apiKey,model,messages:[{role:'user',content:task}]};
      let permitted,round;
      const text=await agentTurn({v,abort:signal,stillCurrent:current,
        onStatus:phase=>{if(current())status(profileId,phase||'running',round);},onDelta:()=>{},
        model,label,workspace,listLocal,listSearchLocal,readLocal,
        infer:async (steps,signal,delta)=>{
          const permission=await onTrace({type:'round'});
          if(!permission||!current()||signal.aborted)throw STOP();
          permitted=permission.capabilities;round=permission.toolRound;
          status(profileId,'running',round);
          // Native independently enforces the fixed role. The JS receipt cannot
          // broaden it, and neither role nor tool definitions come from models.
          if(!current()||signal.aborted)throw STOP();
          return infer({request,steps,profile:profileId},signal,delta);
        },
        authorizeTool:async name=>Array.isArray(permitted)&&permitted.includes(name)&&current()&&await onTrace({type:'request',name})===true,
        settleTool:async kind=>current()&&await onTrace({type:'settled',decision:kind==='approved'?'approved':'skipped'})===true,
      });
      if(!current()||await onTrace({type:'finish'})!==true||!current())throw STOP();
      return {text};
    },
    onTrace:receipt=>{if(stillCurrent())onReceipt?.(receipt);}
  });
}
module.exports={runSpecialist};
