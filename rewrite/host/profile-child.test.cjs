'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {startProfileChild}=require('./profile-child.cjs');

const all=['read_workspace_file','list_workspace_directory','search_workspace_text','get_workspace_diagnostics','delegate','run_command'];
const dfr=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const ok=()=>true;
const next=()=>new Promise(r=>setImmediate(r));
function setup(role='review') {
  const f={live:true,actions:[],public:[],parent:new AbortController()};
  const v={workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:'/test'}}]},env:{},
    CancellationTokenSource:class {
      constructor(){this.token={isCancellationRequested:false};}
      cancel(){this.token.isCancellationRequested=true;}dispose(){}
    },
    window:{
      showQuickPick(items,opts){f.actions.push('pick'); return items.find(x=>x.label.toLowerCase()===role);},
      showInputBox(opts){f.actions.push('task');assert.match(opts.prompt,/selected SleepyAI model/);
        assert.equal(opts.validateInput(''), 'Enter one line of up to 4 KiB.');return 'Review null handling';}
    }};
  const base={parentSignal:f.parent.signal,stillCurrent:()=>f.live,capabilities:all,
    chooseApprovedContext(o){f.actions.push('context');f.contextArgs=o;return {text:'reviewed fixture',recheck:({expectedText,stillCurrent})=>{
      f.actions.push('verify');return expectedText==='reviewed fixture'&&stillCurrent();}};},
    async runLoop(o){f.actions.push('run');f.config=o;const r=await o.onTrace({type:'round'});assert.ok(r);
      assert.ok(o.stillCurrent());assert.equal(await o.onTrace({type:'finish'}),true);return {text:'Final check'};},
    onTrace(e){f.public.push(e);}};
  f.start=(extra={})=>startProfileChild(v,{...base,...extra});f.v=v;return f;
}
test('native user chooses role and confirms one task; isolated config includes only approved context and fixed responsibilities',async()=>{
  const f=setup('plan');const h=f.start({initialTask:'Draft task',parentHistory:'never sent',token:'never sent'});
  const result=await h.done;
  assert.deepEqual(result,{status:'finished',profile:'plan',label:'Implementation plan',text:'Final check',truncated:false});
  assert.deepEqual(f.actions,['pick','task','context','verify','run','verify']);
  assert.deepEqual(Object.keys(f.config).sort(),['approvedContext','capabilities','instruction','onTrace','profileId','signal','stillCurrent','task'].sort());
  assert.equal(f.config.task,'Review null handling');assert.equal(f.config.approvedContext,'reviewed fixture');
  assert.deepEqual(f.config.capabilities,[]);assert.ok(!f.config.instruction.includes('Review null handling'));
  assert.equal(f.config.stillCurrent(),false);assert.deepEqual(f.public,[{profile:'plan',label:'Implementation plan',action:'finished',round:1}]);
  assert.equal(f.parent.signal.aborted,false);
});
test('typed model read from the injected shared loop → native approval → single correlated result → independent review summary',async()=>{
  const f=setup(), evidence='stale descriptor fixture',calls=[],consent=[];
  const responses=[{tool:{id:'call_1',name:'read_workspace_file',path:'sample.ts'}},{text:'Add an empty-input test.'}];
  const result=await f.start({async runLoop(o){
    const steps=[];
    for(const reply of responses){
      const permit=await o.onTrace({type:'round'});assert.ok(permit);assert.ok(o.stillCurrent());
      assert.deepEqual(permit.capabilities,['read_workspace_file','get_workspace_diagnostics']);calls.push([...steps]);
      if(reply.tool){
        const t=reply.tool;
        assert.equal(await o.onTrace({type:'request',name:t.name}),true);
        // Synthetic native chooser; the actual shared turn binds file snapshot
        // and separately approves exact outgoing evidence before continuation.
        consent.push([t.path,evidence]);assert.ok(o.stillCurrent());
        assert.equal(await o.onTrace({type:'settled',decision:'approved'}),true);
        steps.push({tool_call_id:t.id,content:evidence}); continue;
      }
      assert.equal(await o.onTrace({type:'finish'}),true);return {text:reply.text};
    }
  }}).done;
  assert.deepEqual(consent,[['sample.ts',evidence]]);
  assert.deepEqual(calls,[[],[{tool_call_id:'call_1',content:evidence}]]);
  assert.equal(result.status,'finished');assert.equal(result.profile,'review');assert.equal(result.label,'Review findings');
  assert.deepEqual(f.public.map(e=>[e.round,e.action,e.label]),[[1,'approved','Read a file'],[2,'finished','Review findings']]);
  assert.ok(!JSON.stringify(f.public).includes('sample.ts')&&!JSON.stringify(f.public).includes('call_1'));
});
test('declined child selection or task opens nothing downstream; preliminary choices are not Send',async()=>{
  for(const where of ['role','task','context']){
    const f=setup();if(where==='role')f.v.window.showQuickPick=()=>undefined;
    if(where==='task')f.v.window.showInputBox=()=>undefined;
    const result=await f.start(where==='context'?{chooseApprovedContext:()=>undefined}:{}).done;
    assert.deepEqual(result,{status:'cancelled'});assert.ok(!f.actions.includes('run'));assert.deepEqual(f.public,[]);
  }
});
test('invalid input or context cannot silently broaden, truncate or fall back to the parent transcript',async()=>{
  for(const bad of [' ', 'one\ntwo','\u202e','😀'.repeat(1025)]){
    const f=setup();f.v.window.showInputBox=()=>bad;assert.equal((await f.start().done).status,'cancelled');assert.ok(!f.actions.includes('context'));
  }
  for(const rec of [{text:'a'.repeat(16385),recheck:ok},{text:'x\u0000',recheck:ok},{text:'ok'},'fixture']){
    const f=setup();assert.equal((await f.start({chooseApprovedContext:()=>rec}).done).status,'unavailable');assert.ok(!f.actions.includes('run'));
  }
  const f=setup();assert.equal((await f.start({chooseApprovedContext:()=>({text:'',recheck:ok})}).done).status,'finished');
  assert.equal(f.config.approvedContext,'');
});
test('rechecks exact snapshot before every send, including before the second model sees approved tool results',async()=>{
  const f=setup();let checks=0, sends=0;
  const r=await f.start({
    chooseApprovedContext:()=>({text:'one',recheck:({expectedText})=> (++checks<3 && expectedText==='one')}),
    async runLoop(o){if(await o.onTrace({type:'round'}))sends++;
      assert.ok(await o.onTrace({type:'request',name:'read_workspace_file'}));
      assert.ok(await o.onTrace({type:'settled',decision:'approved'}));
      if(await o.onTrace({type:'round'}))sends++;
      return {text:'must not reach view'};}
  }).done;
  assert.equal(r.status,'changed');assert.equal(sends,1);assert.equal(checks,3);
  assert.ok(!JSON.stringify(r).includes('must'));
});
test('missing/rejected context recheck never calls runtime, errors cannot leak raw host messages',async()=>{
  for(const chk of [()=>false,()=>42,()=>{throw Error('SECRET')},async()=>{throw Error('SECRET')}]){
    const f=setup();const r=await f.start({chooseApprovedContext:()=>({text:'pin',recheck:chk})}).done;
    assert.ok(['changed','unavailable'].includes(r.status));assert.ok(!f.actions.includes('run'));assert.ok(!JSON.stringify(r).includes('SECRET'));
  }
});
test('when role lacks authorization, shared loop cannot request a forbidden tool (even if a parent tool exists)',async()=>{
  for(const [role,name] of [['plan','read_workspace_file'],['explore','get_workspace_diagnostics'],['review','list_workspace_directory'],
    ['review','run_command'],['explore','delegate']]){
    const f=setup(role);const r=await f.start({async runLoop(o){const round=await o.onTrace({type:'round'});assert.ok(round);
      assert.ok(!round.capabilities.includes(name)); assert.equal(await o.onTrace({type:'request',name}),false);
      assert.equal(o.stillCurrent(),false);return {text:'forbidden'};}}).done;
    assert.equal(r.status,'invalid_run');assert.deepEqual(f.public,[]);
  }
});
test('no unbounded rounds, duplicate groups, controller impersonation or implicit finish',async()=>{
  const f=setup('explore'),sends=[];
  const r=await f.start({async runLoop(o){
    for(let i=1;i<=4;i++){
      const gate=await o.onTrace({type:'round'});assert.ok(gate);sends.push(gate);
      if(i===4)break;
      assert.ok(await o.onTrace({type:'request',name:'read_workspace_file'}));
      assert.ok(await o.onTrace({type:'settled',decision:'skipped'}));
    }
    assert.deepEqual(sends.at(-1).capabilities,[]);assert.equal(await o.onTrace({type:'request',name:'read_workspace_file'}),false);
    return {text:'extra'};
  }}).done;
  assert.equal(sends.length,4);assert.equal(r.status,'invalid_run');assert.equal(f.public.length,3);
  for(const events of [[],[{type:'finish'}],[{type:'round'},{type:'round'}],[{type:'round'},{type:'finish',path:'secret'}],
    [{type:'round'},{type:'request',name:'read_workspace_file'},{type:'finish'}]]){
    const f=setup();const r=await f.start({async runLoop(o){
      for(const e of events)await o.onTrace(e);return {text:'unvalidated'};}}).done;
    assert.equal(r.status,'invalid_run');assert.ok(!f.public.some(e=>e.action==='finished'));
  }
});
test('only one child per window; nested starts cannot capture the parent or start a second model',async()=>{
  const f=setup(),pend=dfr(),begun=dfr();
  const a=f.start({async runLoop(o){begun.resolve(o);return pend.promise;}}); const opts=await begun.promise;
  const b=await f.start().done;assert.deepEqual(b,{status:'busy'}); assert.equal(f.actions.filter(x=>x==='pick').length,1);
  a.stop();assert.deepEqual(await a.done,{status:'stopped'});assert.equal(opts.signal.aborted,true);assert.equal(f.parent.signal.aborted,false);
  assert.equal(await opts.onTrace({type:'round'}),false);pend.resolve({text:'stale'});assert.equal((await f.start().done).status,'finished');
});
test('parent stop closes native task input and suppresses late actions; child never aborts parent',async()=>{
  const f=setup(),shown=dfr(),late=dfr();
  f.v.window.showInputBox=(_,token)=>{shown.resolve(token);return late.promise;};
  const h=f.start();const token=await shown.promise;f.parent.abort();assert.equal((await h.done).status,'stopped');
  assert.equal(token.isCancellationRequested,true);late.resolve('late task');await next();assert.ok(!f.actions.includes('context'));
});
test('stale scope before a queued provider reply prevents final summary and finished receipt',async()=>{
  const f=setup(),ready=dfr(),reply=dfr();
  const h=f.start({async runLoop(o){await o.onTrace({type:'round'});await o.onTrace({type:'finish'});ready.resolve();return reply.promise;}});
  await ready.promise;f.live=false;reply.resolve({text:'private output'});const r=await h.done;
  assert.deepEqual(r,{status:'changed'});assert.deepEqual(f.public,[]);
});
test('scope changes inside the public receipt observer abort local summary disclosure, including on finish',async()=>{
  const f=setup();const r=await f.start({onTrace:()=>{f.live=false;}}).done;assert.deepEqual(r,{status:'changed'});
});
test('Stop before result recheck finishes is prompt, cannot authorize a late action or a second provider call',async()=>{
  const f=setup();let count=0,sends=0;const wait=dfr(),blocked=dfr();
  const h=f.start({chooseApprovedContext:()=>({text:'test',recheck:async()=>{if(++count===2){blocked.resolve();return wait.promise;}return true;}}),
    async runLoop(o){if(await o.onTrace({type:'round'}))sends++;return {text:'x'};}});
  await blocked.promise;h.stop();assert.equal((await h.done).status,'stopped');wait.resolve(true);await next();
  assert.equal(sends,0);assert.equal(f.parent.signal.aborted,false);
});
test('simultaneous round attempts fail closed before either reaches provider',async()=>{
  const f=setup();let checked=0,sends=0;const first=dfr(),pending=dfr();
  const out=await f.start({chooseApprovedContext:()=>({text:'',recheck:async()=>{if(++checked===2){first.resolve();return pending.promise;}return true;}}),
    async runLoop(o){const p=o.onTrace({type:'round'});await first.promise;
      if(await o.onTrace({type:'round'}))sends++;if(await p)sends++;return {text:'overlap'};}}).done;
  pending.resolve(true);await next();assert.equal(sends,0);assert.equal(out.status,'invalid_run');
});
test('result caps preserve UTF-8 scalars and label truncation; reject malformed final output or leaked metadata',async()=>{
  async function finishWith(out){const f=setup();return f.start({async runLoop(o){
    await o.onTrace({type:'round'});await o.onTrace({type:'finish'});return out;}}).done;}
  const r=await finishWith({text:'🙂'.repeat(3000)});assert.equal(r.status,'finished');assert.equal(r.truncated,true);
  assert.ok(Buffer.byteLength(r.text)<=8192);assert.ok(!/[\ud800-\udfff]/u.test(r.text));assert.match(r.text,/shortened/);
  for(const out of [{text:'x'.repeat(24577)},{text:''},{text:'debug\u0000'},{text:'x',history:['secret']},null,{}]){
    const r=await finishWith(out);assert.deepEqual(r,{status:'invalid_run'});
  }
});
test('no startup action or call on invalid callbacks, invalid signal, unsupported workspace, or oversized unapproved draft',async()=>{
  for(const opts of [{capabilities:'*'},{initialTask:'a'.repeat(4097)},{runLoop:null},{stillCurrent:null},{onTrace:'fn'},{parentSignal:null}]){
    const f=setup();assert.equal((await f.start(opts).done).status,'unavailable');assert.deepEqual(f.actions,[]);
  }
  const f=setup();f.v.workspace.isTrusted=false;assert.equal((await f.start().done).status,'cancelled');assert.deepEqual(f.actions,[]);
});
