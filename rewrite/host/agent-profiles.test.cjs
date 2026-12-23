'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {profiles, selectProfile, createProfileRun} = require('./agent-profiles.cjs');

const all = ['list_workspace_directory','read_workspace_file','search_workspace_text','get_workspace_diagnostics','run_command','delegate','write_file'];
function fx(choose = items => items[0]) {
  const f = {epoch: 0, picks: 0, cancels: 0, disposes: 0, pick: new AbortController(), job: new AbortController()};
  const dir = {scheme:'file', authority:'', fsPath:'/fixture-local-workspace'};
  f.v = {
    workspace:{isTrusted:true, workspaceFolders:[{uri:dir}]}, env:{},
    CancellationTokenSource:class{
      constructor(){this.token={isCancellationRequested:false};}
      cancel(){this.token.isCancellationRequested=true; f.cancels++;}
      dispose(){f.disposes++;}
    },
    window:{showQuickPick(items,opts,token){
      f.picks++; f.items=items; f.opts=opts; f.token=token;
      assert.equal(opts.canPickMany,false);
      return choose(items,opts,token);
    }}
  };
  const epoch = f.epoch;
  f.stillCurrent = () => f.epoch === epoch;
  f.select = () => selectProfile(f.v,{stillCurrent:f.stillCurrent,signal:f.pick.signal});
  f.start = (s,capabilities=all) => createProfileRun(s,{capabilities,stillCurrent:f.stillCurrent,signal:f.job.signal});
  return f;
}
const labels=['Plan','Explore','Review'];
test('native selection offers only three fixed, distinct read-only workflows',async()=>{
  const f=fx(items=>items[1]); const s=await f.select();
  assert.deepEqual(f.items.map(i=>i.label),labels);
  assert.deepEqual(f.items.map(i=>Object.keys(i)),labels.map(()=>['label','detail']));
  assert.equal(f.disposes,1); assert.equal(s.id,'explore'); assert.notEqual(s,profiles.explore);
  assert.ok(Object.isFrozen(s)); assert.ok(Object.isFrozen(s.capabilities));
  assert.notEqual(profiles.plan.instruction,profiles.review.instruction);
  assert.deepEqual(profiles.plan.capabilities,[]);
  assert.deepEqual(profiles.review.capabilities,['read_workspace_file','get_workspace_diagnostics']);
  for(const cap of Object.values(profiles).flatMap(p=>p.capabilities)) assert.ok(all.slice(0,4).includes(cap));
  assert.throws(()=>{profiles.review.capabilities.push('write_file');});
  assert.throws(()=>{s.instruction='custom';}); assert.throws(()=>{profiles.plan=profiles.explore;});
});
test('cancel, typed strings, lookalike objects, arrays and thrown UI errors never select a role',async()=>{
  for (const fn of [()=>undefined,()=>null,()=> 'explore',items=>({...items[1]}),items=>[items[1]],()=>{throw Error('fixture');},
    async()=>{throw Error('fixture');}]) {
    const f=fx(fn); assert.equal(await f.select(),undefined); assert.equal(f.disposes,1);
  }
});
test('unsafe or missing workspace, missing cancellation and stale picker fail before presenting anything',async()=>{
  for (const change of [f=>{f.v.workspace.isTrusted=false;},f=>{f.v.workspace.workspaceFolders=[];},
    f=>{f.v.workspace.workspaceFolders.push(f.v.workspace.workspaceFolders[0]);},f=>{f.v.env.remoteName='ssh';},
    f=>{f.v.workspace.workspaceFolders[0].uri.authority='remote';},f=>{f.v.workspace.workspaceFolders[0].uri.scheme='untitled';},
    f=>{f.v.workspace.workspaceFolders[0].uri.fsPath='';},f=>f.pick.abort(),f=>f.epoch++,f=>{delete f.v.CancellationTokenSource;}]) {
    const f=fx(); change(f); assert.equal(await f.select(),undefined); assert.equal(f.picks,0);
  }
});
test('aborted picker closes, settles even if UI hangs, ignores a late result, and accepts a fresh selection',async()=>{
  let resolve;
  const f=fx(()=>new Promise(r=>{resolve=r;}));
  const picking=f.select(); assert.equal(f.picks,1);
  assert.equal(await f.select(),undefined); assert.equal(f.picks,1);
  f.pick.abort(); assert.equal(await picking,undefined); assert.equal(f.token.isCancellationRequested,true);
  assert.equal(f.disposes,1); resolve(f.items[1]);
  f.pick=new AbortController(); const next=f.select(); resolve(f.items[2]); assert.equal((await next).id,'review');
});
test('account/thread/root/trust changes while picker is open discard selection',async()=>{
  for(const change of [f=>{f.epoch++;},f=>{f.v.workspace.workspaceFolders[0].uri.fsPath='/other';},f=>{f.v.workspace.isTrusted=false;}]) {
    let resolve; const f=fx(()=>new Promise(r=>{resolve=r;}));
    const picking=f.select(); change(f); resolve(f.items[2]); assert.equal(await picking,undefined);
  }
});
test('a selection is one-use, recognized only by identical object and bound to the original picker scope',async()=>{
  const f=fx(items=>items[2]); const s=await f.select();
  assert.equal(f.start({...s}),undefined); assert.equal(f.start(profiles.review),undefined);
  assert.equal(f.start('review'),undefined);
  const run=f.start(s); assert.equal(run.profile,profiles.review); assert.equal(f.start(s),undefined);
  const s2=await f.select(); f.epoch++; assert.equal(f.start(s2),undefined); f.epoch--; assert.equal(f.start(s2),undefined);
  const s3=await f.select(); f.pick.abort(); assert.equal(f.start(s3),undefined);
});
test('missing source-of-truth checks do not default to trust',async()=>{
  const f=fx(); assert.equal(await selectProfile(f.v,{}),undefined);
  const s=await f.select(); assert.equal(createProfileRun(s,{capabilities:all}),undefined);
  const other=await f.select();
  assert.equal(createProfileRun(other,{capabilities:all,signal:f.job.signal,stillCurrent:()=>{throw Error('changed');}}),undefined);
});
test('Plan uses only supplied context, makes no tool request and produces a specifically labeled result',async()=>{
  const f=fx(); const run=f.start(await f.select());
  const round=run.beginRound(); assert.equal(round.toolRound,null); assert.deepEqual(round.capabilities,[]);
  assert.equal(run.requestTool(round,'read_workspace_file'),undefined); assert.equal(run.beginRound(),undefined);
  assert.equal(run.finish({...round}),undefined);
  assert.deepEqual(run.finish(round),{profile:'plan',label:'Implementation plan',action:'finished'});
  assert.equal(run.beginRound(),undefined); assert.equal(run.finish(round),undefined); assert.equal(run.trace().length,1);
});
test('capability ceiling is an immutable snapshot; a parent cannot grant a role more privileges and vice versa',async()=>{
  const f=fx(items=>items[2]), parent=['list_workspace_directory','read_workspace_file','write_file','unknown'];
  const run=f.start(await f.select(),parent); parent.push('get_workspace_diagnostics');
  const round=run.beginRound(); assert.deepEqual(round.capabilities,['read_workspace_file']);
  for(const name of ['get_workspace_diagnostics','list_workspace_directory','delegate','write_file','unknown','__proto__']) {
    assert.equal(run.requestTool(round,name),undefined);
  }
  for(const invalid of [undefined,null,[],['*']]) {
    const sel=await f.select();
    if(!Array.isArray(invalid)) assert.equal(createProfileRun(sel,{capabilities:invalid,signal:f.job.signal,stillCurrent:f.stillCurrent}),undefined);
    else {const no=f.start(sel,invalid);assert.equal(no.beginRound().toolRound,null);}
  }
});
test('three one-tool rounds, one final synthesis, fixed-size trace and no arguments/results in it',async()=>{
  const f=fx(items=>items[1]); const run=f.start(await f.select());
  for (let i=1;i<=3;i++) {
    const rd=run.beginRound(); assert.equal(rd.toolRound,i);
    const name=['search_workspace_text','list_workspace_directory','read_workspace_file'][i-1];
    const req=run.requestTool(rd,name);
    assert.equal(run.requestTool(rd,name),undefined); assert.equal(run.finish(rd),undefined);
    assert.equal(run.settleTool({...req},'approved'),false);
    assert.equal(run.settleTool(req,'/synthetic-secret/123'),false);
    assert.equal(run.settleTool(req,i===2?'skipped':'approved'),true); assert.equal(run.current(req),false);
    assert.equal(run.settleTool(req,'approved'),false); assert.equal(run.requestTool(rd,name),undefined);
  }
  const final=run.beginRound(); assert.equal(final.toolRound,null); assert.deepEqual(final.capabilities,[]);
  assert.equal(run.requestTool(final,'read_workspace_file'),undefined);
  assert.deepEqual(run.finish(final),{profile:'explore',action:'finished',label:'Exploration findings'});
  assert.equal(run.beginRound(),undefined); const trace=run.trace(); assert.equal(trace.length,4);
  assert.deepEqual(trace.map(e=>e.action),['approved','skipped','approved','finished']);
  for(const e of trace){assert.deepEqual(Object.keys(e).sort(),['action','label','profile','round']);assert.ok(e.round>=1&&e.round<=3);assert.ok(Object.isFrozen(e));}
  assert.ok(!JSON.stringify(trace).includes('synthetic-secret'));assert.throws(()=>trace.pop());
});
test('Stop, scope change, or explicit cancel during an approved-read review prevent continuation and late completion',async()=>{
  for (const stop of ['job','picker','epoch','trust','explicit']) {
    const f=fx(items=>items[2]); const run=f.start(await f.select());
    const rd=run.beginRound(), req=run.requestTool(rd,'get_workspace_diagnostics');
    assert.ok(run.current(req));
    if(stop==='job') f.job.abort();if(stop==='picker')f.pick.abort();
    if(stop==='epoch')f.epoch++;if(stop==='trust')f.v.workspace.isTrusted=false;if(stop==='explicit')run.cancel();
    assert.equal(run.current(req),false); assert.equal(run.settleTool(req,'approved'),false); assert.equal(run.finish(rd),undefined);
    if(stop==='epoch')f.epoch--;if(stop==='trust')f.v.workspace.isTrusted=true;
    assert.equal(run.beginRound(),undefined);assert.deepEqual(run.trace(),[]);
  }
});
test('selections, rounds and tool tokens cannot cross runs or windows',async()=>{
  const f=fx(items=>items[2]); const a=f.start(await f.select()), b=f.start(await f.select());
  const ra=a.beginRound(),rb=b.beginRound(),qa=a.requestTool(ra,'read_workspace_file'),qb=b.requestTool(rb,'read_workspace_file');
  assert.equal(a.current(qb),false);assert.equal(b.settleTool(qa,'approved'),false);
  assert.equal(b.finish(ra),undefined);assert.equal(a.requestTool(rb,'read_workspace_file'),undefined);
  assert.equal(b.settleTool(qb,'approved'),true);
  assert.deepEqual(a.trace(),[]);assert.equal(b.trace().length,1);
});
test('finished receipts become and remain invisible once either pinned scope is observed stale',async()=>{
  const f=fx();const run=f.start(await f.select());run.finish(run.beginRound());assert.equal(run.trace().length,1);
  f.epoch++;assert.deepEqual(run.trace(),[]);f.epoch--;assert.deepEqual(run.trace(),[]);
});
test('caller entry contract: native choice → one approved diagnostics step → distinct review result; no automatic sibling work',async()=>{
  const f=fx(items=>items[2]);const log=[];
  // Synthetic transport and native review. No model, file or network is accessed.
  const role=await f.select();const run=f.start(role);
  const first=run.beginRound(); log.push({step:'infer',allowed:first.capabilities});
  const request=run.requestTool(first,'get_workspace_diagnostics');
  assert.ok(request); assert.ok(run.current(request)); log.push({step:'review',label:request.label});
  const explicitlyReviewed=true; assert.ok(explicitlyReviewed && run.current(request));
  assert.ok(run.settleTool(request,'approved')); const next=run.beginRound();
  assert.ok(run.current(next)); log.push({step:'inferAfterReviewedResult',profile:next.profile});
  const result=run.finish(next); log.push({step:'display',label:result.label});
  assert.deepEqual(log,[
    {step:'infer',allowed:['read_workspace_file','get_workspace_diagnostics']},
    {step:'review',label:'Read editor diagnostics'},
    {step:'inferAfterReviewedResult',profile:'review'},
    {step:'display',label:'Review findings'}
  ]);
});
