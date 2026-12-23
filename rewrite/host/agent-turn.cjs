'use strict';
// Only this turn owns tool state. It is neither a saved conversation nor a
// persisted approval/cache. Native preview text is kept outside the sidebar.
const MAX_STEPS=3, MAX_RESULT=16*1024, MAX_REPLY=24*1024, DEADLINE_MS=150000;
const {LABELS,validCall,LIST,SEARCH,DIAGNOSTICS}=require('./workspace-call.cjs');
class AgentStop extends Error {
  constructor(message='The request stopped before another model round.'){
    super(message);this.name='AgentStop';
  }
}
function whileActive(signal, action) {
  if(signal.aborted)return Promise.resolve(undefined);
  return new Promise((resolve,reject)=>{
    const stop=()=>finish(resolve,undefined);
    let closed=false;
    const finish=(fn,value)=>{if(closed)return;closed=true;signal.removeEventListener('abort',stop);fn(value);};
    signal.addEventListener('abort',stop,{once:true});
    if(signal.aborted){stop();return;}
    try{Promise.resolve(action()).then(v=>finish(resolve,v),e=>finish(reject,e));}
    catch(e){finish(reject,e);}
  });
}
async function tool(v, t, {alive,signal,status,model,label,workspace,listLocal,listSearchLocal,readLocal}){
  const api=require('./attachments.cjs');
  const listing=t.name===LIST,search=t.name===SEARCH,diagnostics=t.name===DIAGNOSTICS,queryTool=search||diagnostics,title=LABELS[t.name];
  let r;
  // Resolve and brand the relative path before offering a choice. This stage
  // reads no file or directory contents. A bad path never reaches a picker.
  try{
    r=api.agentPath(v,t.path,listing||search);
    if(r.rootId!==workspace||(queryTool&&!require('./workspace-query.cjs').canQuery(v,t)))throw new Error();
  }catch{throw new AgentStop('The request stopped because the model requested unavailable workspace input.');}
  if(!alive())throw new AgentStop();
  const prompt=search?'SleepyCode wants to search saved text under one workspace folder.':
    diagnostics?'SleepyCode wants to inspect diagnostics already cached for one saved file.':
    listing?'SleepyCode wants to list one workspace directory.':'SleepyCode wants to read one saved workspace file.';
  const detail='Workspace-relative path: '+JSON.stringify(r.name)+(search?
    '\nLiteral, case-sensitive term: '+JSON.stringify(t.query)+
    '\nOnly eligible saved files below this folder, up to 384 entries, 512 KiB read or 2.5 seconds.':
    diagnostics?'\nPreview also reads this saved file locally to check the diagnostic locations and file identity. Only the diagnostic result is shown for sharing.':'');
  status('awaitingApproval',title);
  const choice=await whileActive(signal,()=>v.window.showWarningMessage(
    prompt,
    {modal:true,detail:detail+
      '\n\nPreview locally does not send any data. You will see the exact result and separately choose whether to share it with the selected SleepyAI model.'},
    'Preview locally','Skip tool'
  ));
  if(!alive())throw new AgentStop();
  if(choice==='Skip tool')return {status:'denied'};
  if(choice!=='Preview locally')throw new AgentStop();
  status('running',title);
  let snapshot;
  try{snapshot=await api.snapshotAgentResult(v,r,{signal,listLocal,readLocal,
    ...(queryTool?{queryCall:t,listSearchLocal,stillCurrent:alive}:{})});}
  catch{if(!alive())throw new AgentStop();return {status:'unavailable'};}
  if(!alive()||!snapshot)throw new AgentStop();
  status('awaitingApproval',title);
  const approved=await api.reviewFiles(v,snapshot,{intent:'agent-result',model,label,signal});
  if(!alive()||!approved)throw new AgentStop();
  status('running',title);
  if(!await api.recheckAgentResult(v,snapshot,{signal})){
    if(!alive())throw new AgentStop();
    return {status:'unavailable'};
  }
  if(!alive())throw new AgentStop();
  if(typeof snapshot.text!=='string'||!snapshot.text||Buffer.byteLength(snapshot.text)>MAX_RESULT)throw new AgentStop();
  return {status:'approved',text:snapshot.text};
}
async function agentTurn({v,abort,stillCurrent,onStatus,onDelta,model,label,workspace,infer,listLocal,listSearchLocal,readLocal,authorizeTool,settleTool}){
  const timeout=AbortSignal.timeout(DEADLINE_MS);
  const signal=AbortSignal.any([abort,timeout]);
  const alive=()=>!signal.aborted&&stillCurrent();
  const failWhenStale=()=>{if(!alive())throw new AgentStop(timeout.aborted?'The request timed out.':'The request stopped before another model round.');};
  const steps=[], ids=new Set(), paths=new Set();
  try{
    for(let i=0;i<=MAX_STEPS;i++){
      failWhenStale();
      const next=await infer(steps.slice(),signal,text=>{if(alive())onDelta(text);});
      failWhenStale();
      if(next&&Object.keys(next).length===1&&typeof next.text==='string'&&next.text.trim()&&Buffer.byteLength(next.text)<=MAX_REPLY)return next.text;
      if(!next||Object.keys(next).length!==1||!validCall(next.tool))throw Error('Invalid provider tool response.');
      if(i===MAX_STEPS)throw new AgentStop('The request reached the workspace tool limit before the model finished.');
      const {id,name,path,query}=next.tool;
      const t=Object.freeze({id,name,path,...(name===SEARCH?{query}:{})});
      const scoped=t.name+'\n'+t.path;
      if(ids.has(t.id)||paths.has(scoped))throw new AgentStop('The provider repeated a tool request. The repeated action was not run.');
      if(authorizeTool&&await authorizeTool(t.name)!==true)throw new AgentStop('The request stopped because this workflow does not permit the requested tool.');
      failWhenStale();
      ids.add(t.id);paths.add(scoped);
      const result=await tool(v,t,{alive,signal,status:onStatus,model,label,workspace,listLocal,listSearchLocal,readLocal});
      failWhenStale();
      if(settleTool&&await settleTool(result.status)!==true)throw new AgentStop();
      failWhenStale();
      steps.push(Object.freeze({call:t,result:Object.freeze(result)}));
      onStatus(undefined);
    }
  }finally{steps.length=0;ids.clear();paths.clear();}
}
module.exports={agentTurn,AgentStop};
