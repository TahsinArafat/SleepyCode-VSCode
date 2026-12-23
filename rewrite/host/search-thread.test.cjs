'use strict';
// Synthetic VS Code and in-memory paging only. No profile, credentials,
// local database, worker process, filesystem API, or model is used here.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {searchThread}=require('./search-thread.cjs');

const pick=(list,label)=>list.find(i=>i.label===label);
const older=list=>pick(list,'Search older messages');
const fresh=list=>pick(list,'New search…');
const done=list=>pick(list,'Done');
const hit=(seq,excerpt='a safe excerpt')=>({seq,role:seq%2?'user':'assistant',excerpt});
function deferred(){
  let resolve,reject;
  const promise=new Promise((a,b)=>{resolve=a;reject=b;});
  return {promise,resolve,reject};
}
async function until(fn){
  for(let i=0;i<80;i++){if(fn())return;await new Promise(r=>setImmediate(r));}
  assert.fail('fake VS Code did not reach the expected state');
}
function fixture(changes={}){
  const f={thread:{id:17,revision:8,name:'Working notes',count:2,...changes},
    abort:new AbortController(),cancelled:0,disposed:0,inputs:[],pickers:[],bookCalls:[],opened:[],active:true,queries:['literal query']};
  f.page=(hits=[],examined=f.thread.count,before=null,thread=f.thread)=>({ok:true,thread:{...thread},hits,before,examined});
  f.entry=(seq=2,text='Full saved message,\nwith all original details.',thread=f.thread)=>({
    ok:true,thread:{...thread},entry:{seq,text,role:seq%2?'user':'assistant'},
  });
  f.v={
    CancellationTokenSource:class {
      constructor(){this.token={cancelled:false};}
      cancel(){this.token.cancelled=true;f.cancelled++;}
      dispose(){f.disposed++;}
    },
    window:{
      showInputBox:(opts,t)=>{
        f.inputs.push({opts,t});
        assert.equal(opts.title,'Search this local thread');
        assert.equal(opts.ignoreFocusOut,true);
        assert.ok(t);
        return f.hookInput?f.hookInput(opts):f.queries.shift();
      },
      showQuickPick:(items,opts,t)=>{
        f.pickers.push({items,opts,t});
        assert.ok(t);assert.equal(opts.canPickMany,false);
        return f.hookPick?f.hookPick(items,opts):done(items);
      },
    },
  };
  f.book={
    call:(op,fields,opts)=>{
      assert.equal(opts?.signal,f.abort.signal,'native read receives the same cancellation signal');
      f.bookCalls.push([op,fields]);
      assert.ok(['search','entry'].includes(op),'manual search can never create or mutate history');
      return f.hookCall?f.hookCall(op,fields):op==='search'?f.page([hit(2)]):f.entry(fields.seq);
    },
  };
  f.run=()=>searchThread(f.v,f.book,f.thread,{
    signal:f.abort.signal,stillCurrent:()=>f.active,preview:text=>{
      f.opened.push(text);return f.hookPreview?.(text);
    },
  });
  return f;
}

test('no store read until an affirmative native input, and raw Unicode is kept literal',async()=>{
  const f=fixture({name:'Draft $(tag) \u202eName'}),input=deferred();
  const q='  [A-Z]+ বাংলা Ω  ';
  f.hookInput=()=>input.promise;
  f.hookCall=(op,fields)=>op==='search'
    ?f.page([hit(2,'🔎 $(warning)\u202egood\n\t \u2067preview https://example.invalid')])
    :f.entry(fields.seq,'Exact original\nnot a suggestion or an attachment');
  f.hookPick=items=>pick(items,'SleepyCode · #2');
  const p=f.run();
  await until(()=>f.inputs.length===1);
  assert.deepEqual(f.bookCalls,[]);assert.equal(f.inputs[0].opts.validateInput(q),undefined);
  input.resolve(q);
  assert.deepEqual(await p,{status:'viewed'});
  assert.deepEqual(f.bookCalls,[['search',{id:17,revision:8,query:q}],['entry',{id:17,revision:8,seq:2}]]);
  const {items,opts}=f.pickers[0];
  assert.equal(opts.title,'Search local thread: Draft ＄(tag) Name');
  assert.equal(items[0].description,'🔎 ＄(warning) good preview https://example.invalid');
  assert.deepEqual(Object.keys(items[0]),['label','description']);
  assert.ok(!JSON.stringify(f.pickers).includes(q));
  assert.deepEqual(f.opened,['Exact original\nnot a suggestion or an attachment']);
  assert.equal(f.disposed,1);
});
test('invalid UTF-8 width, controls, surrogate, and dismissal do not read history',async()=>{
  for(const q of ['',undefined,'বাংলা'.repeat(20),'a'.repeat(129),'a\0b','a\nb','a\ud811']){
    const f=fixture();f.queries=[q];
    assert.deepEqual(await f.run(),{status:q===undefined?'cancelled':'unavailable'});
    assert.equal(f.bookCalls.length,0);assert.equal(f.opened.length,0);
  }
  for(const q of [' ','🙂'.repeat(32),'a'.repeat(128)]){
    const f=fixture();f.queries=[q];
    assert.deepEqual(await f.run(),{status:'done'});
    assert.equal(f.bookCalls[0][1].query,q);
  }
});
test('scans no older page until choice; a sparse page offers continuation, not false exhaustion',async()=>{
  const f=fixture({count:66}),menu=deferred();
  f.hookCall=(op,data)=>op==='entry'?f.entry(data.seq):
    data.before===undefined?f.page([],64,3):f.page([hit(2,'older result')],2);
  f.hookPick=(items,opts)=>f.pickers.length===1?menu.promise:pick(items,'SleepyCode · #2');
  const p=f.run();await until(()=>f.pickers.length===1);
  assert.deepEqual(f.bookCalls,[['search',{id:17,revision:8,query:'literal query'}]]);
  assert.equal(f.pickers[0].opts.placeHolder,'No matches on this page. Search older messages to continue.');
  assert.notEqual(older(f.pickers[0].items),undefined);
  menu.resolve(older(f.pickers[0].items));
  assert.deepEqual(await p,{status:'viewed'});
  assert.deepEqual(f.bookCalls.slice(1),[
    ['search',{id:17,revision:8,query:'literal query',before:3}],['entry',{id:17,revision:8,seq:2}],
  ]);
});
test('exhaustion, including zero records, never offers an older action or a full-text read',async()=>{
  const a=fixture({count:0});
  a.hookCall=()=>a.page([],0);
  assert.deepEqual(await a.run(),{status:'done'});
  assert.equal(a.pickers[0].opts.placeHolder,'No matching messages in this thread.');
  assert.equal(older(a.pickers[0].items),undefined);
  const b=fixture({count:66});
  b.hookCall=(op,fields)=>fields.before===undefined?b.page([],64,3):b.page([],2);
  b.hookPick=items=>older(items)||done(items);
  assert.deepEqual(await b.run(),{status:'done'});
  assert.match(b.pickers[1].opts.placeHolder,/End of thread/);
  assert.equal(older(b.pickers[1].items),undefined);
  assert.equal(b.bookCalls.length,2);assert.deepEqual(b.opened,[]);
});
test('new search solicits fresh native input and starts from newest without a default query',async()=>{
  const f=fixture({count:66});
  f.queries=['first needle','second literal'];
  f.hookCall=()=>f.page([hit(66)],64,3);
  f.hookPick=items=>f.pickers.length===1?fresh(items):done(items);
  assert.deepEqual(await f.run(),{status:'done'});
  assert.deepEqual(f.bookCalls.map(([,fields])=>fields),[
    {id:17,revision:8,query:'first needle'},{id:17,revision:8,query:'second literal'},
  ]);
  assert.ok(f.inputs.every(({opts})=>!Object.hasOwn(opts,'value')));
  assert.ok(!JSON.stringify(f.pickers).includes('first needle'));
});
test('search AGAIN is bounded but not performed without deliberate new inputs',async()=>{
  const f=fixture();
  f.queries=Array(30).fill('bounded');
  f.hookPick=items=>fresh(items)||done(items);
  assert.deepEqual(await f.run(),{status:'done'});
  assert.equal(f.bookCalls.length,16);assert.equal(f.inputs.length,16);
  assert.deepEqual(f.opened,[]);
});
test('editor no-selection exits and fabricated equal-looking items cannot dispatch a read',async()=>{
  const a=fixture();a.hookPick=()=>undefined;
  assert.deepEqual(await a.run(),{status:'cancelled'});assert.equal(a.bookCalls.length,1);
  const b=fixture();b.hookPick=items=>({...items[0]});
  assert.deepEqual(await b.run(),{status:'unavailable'});
  assert.equal(b.bookCalls.length,1);assert.deepEqual(b.opened,[]);
});
test('wrong or malformed metadata never renders results, and changed revision is explicit',async()=>{
  const invalid=fixture({name:'unexpected\nnew line'});
  assert.deepEqual(await invalid.run(),{status:'unavailable'});assert.equal(invalid.inputs.length,0);
  for(const [t,result] of [
    [{revision:9},'changed'],[{id:18},'unavailable'],[{count:4},'unavailable'],
    [{name:'Different'},'unavailable'],[{name:'x'.repeat(130)},'unavailable'],
  ]){
    const f=fixture();f.hookCall=()=>f.page([],2,null,{...f.thread,...t});
    assert.deepEqual(await f.run(),{status:result});
    assert.equal(f.pickers.length,0);assert.deepEqual(f.opened,[]);
  }
});
test('reject malformed counts, oversized snippets, nondecreasing order, and invalid roles',async()=>{
  for(const changes of [
    {before:0}, {before:undefined}, {examined:65}, {examined:1},
    {hits:Array.from({length:9},(_,i)=>hit(i+1))},
    {hits:[hit(1),hit(2)]}, {hits:[hit(2),hit(2)]},
    {hits:[{seq:2,role:'user',excerpt:'wrong role'}]},
    {hits:[{seq:2,role:'system',excerpt:'not a history role'}]},
    {hits:[hit(2,'é'.repeat(129))]}, {hits:[hit(2,'bad\ud800')]},
    {hits:[hit(Number.MAX_SAFE_INTEGER+1)]}, {hits:[null]},
  ]){
    const f=fixture();f.hookCall=()=>({...f.page([hit(2)]),...changes});
    assert.deepEqual(await f.run(),{status:'unavailable'});
    assert.equal(f.pickers.length,0);assert.deepEqual(f.opened,[]);
  }
});
test('an inclusive hit on the page boundary is legal, but replaying a cursor is not',async()=>{
  const f=fixture({count:130});
  // Newest 64 records span [67,130]. Search older uses before=67, not 66.
  f.hookCall=(op,fields)=>fields.before===undefined
    ?f.page([hit(67)],64,67)
    :f.page([hit(65)],16,67);
  f.hookPick=items=>older(items);
  assert.deepEqual(await f.run(),{status:'unavailable'});
  assert.equal(f.pickers.length,1);assert.equal(f.bookCalls[1][1].before,67);
  assert.deepEqual(f.opened,[]);
});
test('entry must be one selected sequence and role at exactly the pinned revision',async()=>{
  for(const [mode,want] of [['revision','changed'],['wrong thread','unavailable'],['seq','unavailable'],
    ['role','unavailable'],['large','unavailable'],['blank','unavailable'],['sensitive-error','unavailable']]){
    const f=fixture();
    f.hookPick=items=>items[0];
    f.hookCall=(op,data)=>{
      if(op==='search')return f.page([hit(2)]);
      if(mode==='sensitive-error')throw new Error('fixture private details');
      const r=f.entry(data.seq);
      if(mode==='revision')r.thread.revision++;
      if(mode==='wrong thread')r.thread.id++;
      if(mode==='seq')r.entry.seq=1;
      if(mode==='role')r.entry.role='user';
      if(mode==='large')r.entry.text='z'.repeat(24*1024+1);
      if(mode==='blank')r.entry.text=' \n ';
      return r;
    };
    assert.deepEqual(await f.run(),{status:want});assert.deepEqual(f.opened,[]);
  }
});
test('known native conflicts and missing thread produce a fixed changed status',async()=>{
  for(const code of ['conflict','not_found','invalid_cursor','damaged','storage']){
    const f=fixture();
    f.hookCall=()=>{throw Object.assign(new Error('fixture not displayed'),{code});};
    assert.deepEqual(await f.run(),{status:['conflict','not_found'].includes(code)?'changed':'unavailable'});
    assert.equal(f.pickers.length,0);
  }
});
test('context changes while awaiting query, page, picker, entry, or preview are honored',async()=>{
  for(const step of ['query','page','picker','entry','preview']){
    const f=fixture(),gate=deferred();let resolve,expectedCalls=0;
    if(step==='query'){
      f.hookInput=()=>gate.promise;
      resolve=()=>gate.resolve('future query');
    }
    if(step==='page'){
      f.hookCall=()=>gate.promise;expectedCalls=1;
      resolve=()=>gate.resolve(f.page([hit(2)]));
    }
    if(step==='picker'){
      f.hookPick=()=>gate.promise;expectedCalls=1;
      resolve=()=>gate.resolve(f.pickers[0].items[0]);
    }
    if(step==='entry'||step==='preview'){
      f.hookPick=items=>items[0];expectedCalls=2;
      if(step==='entry'){
        f.hookCall=op=>op==='entry'?gate.promise:f.page([hit(2)]);
        resolve=()=>gate.resolve(f.entry());
      }else{
        f.hookPreview=()=>gate.promise;
        resolve=()=>gate.resolve(false);
      }
    }
    const p=f.run();
    await until(()=>step==='query'?f.inputs.length>0:step==='page'?f.bookCalls.length>0:
      step==='picker'?f.pickers.length>0:step==='entry'?f.bookCalls.length===2:f.opened.length>0);
    f.active=false;resolve();
    assert.deepEqual(await p,{status:'changed'});
    assert.equal(f.bookCalls.length,expectedCalls);
    assert.equal(f.opened.length,step==='preview'?1:0);
  }
});
test('AbortSignal closes the prompt; late input, page and entry replies cannot reopen UI',async()=>{
  for(const phase of ['query','page','picker','entry']){
    const f=fixture(),gate=deferred();let respond;
    if(phase==='query'){f.hookInput=()=>gate.promise;respond=()=>gate.resolve('late');}
    if(phase==='page'){f.hookCall=()=>gate.promise;respond=()=>gate.resolve(f.page([hit(2)]));}
    if(phase==='picker'){f.hookPick=()=>gate.promise;respond=()=>gate.resolve(f.pickers[0].items[0]);}
    if(phase==='entry'){
      f.hookPick=items=>items[0];f.hookCall=op=>op==='entry'?gate.promise:f.page([hit(2)]);
      respond=()=>gate.resolve(f.entry());
    }
    const p=f.run();
    await until(()=>phase==='query'?f.inputs.length>0:phase==='page'?f.bookCalls.length>0:
      phase==='picker'?f.pickers.length>0:f.bookCalls.length===2);
    const counts=[f.inputs.length,f.pickers.length,f.bookCalls.length];
    f.abort.abort();
    assert.deepEqual(await p,{status:'cancelled'});
    assert.equal(f.cancelled,1);assert.equal(f.disposed,1);
    respond();await new Promise(r=>setImmediate(r));
    assert.deepEqual([f.inputs.length,f.pickers.length,f.bookCalls.length],counts);
    assert.deepEqual(f.opened,[]);
  }
});
test('page display truncates by Unicode scalar, neutralizes controls, and never retains whole history',async()=>{
  const f=fixture();
  f.hookCall=()=>f.page([hit(2,'\u202e'+'é'.repeat(124)+'🙂')]);
  assert.deepEqual(await f.run(),{status:'done'});
  const desc=f.pickers[0].items[0].description;
  assert.equal([...desc].length,120);assert.ok(desc.endsWith('…'));assert.ok(!desc.includes('\u202e'));
  assert.equal(f.bookCalls.length,1);assert.deepEqual(f.opened,[]);
});
