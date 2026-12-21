'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {FileProposals}=require('./file-proposals.cjs');
const {randomUUID}=require('node:crypto');
// Shape-only invalid sidecar output and stale receipt tests; real guard brands,
// editor APIs and Rust are independently exercised by file-edits-journey.cjs.
function fixture(){
  let binding='account-handle',model='example-model',threadId=0;let prompts=0;
  const destination=()=>({binding,model,threadId});
  const h={v:{workspace:{isTrusted:true},window:{showQuickPick:async()=>{prompts++;return undefined;}}},fileRefs:{destination},post(){}};
  const p=new FileProposals(h);
  function stage(){const id=randomUUID();p.pending={id,dest:destination(),targets:[{index:1,name:'a.txt'},{index:2,name:'b.txt'}]};return id;}
  return{p,h,stage,prompts:()=>prompts,destination,model:v=>{model=v;},binding:v=>{binding=v;},thread:v=>{threadId=v;}};
}
const example=[{file:1,replacement:'first\n'},{file:2,replacement:'second\n'}];
test('a read-only or fake attachment cannot mint an edit receipt',()=>{
 const x=fixture();assert.equal(x.p.prepare({intent:'read',dest:x.destination(),snapshot:{}}),null);
 assert.equal(x.p.prepare({intent:'proposeEdits',dest:x.destination(),snapshot:{}}),null);
 assert.equal(x.p.finish('invented',example),false);assert.equal(x.p.summary(),null);
});
test('only an exact current receipt opens a small metadata-only review group',async()=>{
 const x=fixture(),id=x.stage();assert.equal(x.p.finish(randomUUID(),example),false);assert.equal(x.p.finish(id,example),true);
 const s=x.p.summary();assert.deepEqual(Object.keys(s).sort(),['count','id','names']);assert.deepEqual(s.names,['a.txt','b.txt']);assert.ok(!JSON.stringify(s).includes('first'));
 assert.equal(x.p.finish(id,example),false);await x.p.review(id);assert.equal(x.prompts(),0);await x.p.review(s.id);assert.equal(x.prompts(),1);
});
test('structurally invalid model output is rejected as a whole',()=>{
 for(const rows of [null,[],[...example,example[0]],[example[0],example[0]],[{file:0,replacement:'x'}],[{file:3,replacement:'x'}],[{file:'1',replacement:'x'}],
   [{file:1,replacement:' ' }],[{file:1,replacement:'x',path:'a.txt'}],[{file:1,replacement:'\u0000x'}],[{file:1,replacement:'\udc00x'}],[{file:1,replacement:'x\u202e'}],[{file:1,replacement:'a\r\nb\nc'}],[{file:1,replacement:'a\rb'}],[{file:1,replacement:'a\u206b'}],
   [{file:1,replacement:'a'.repeat(16385)}],[{file:1,replacement:'x'.repeat(9000)},{file:2,replacement:'x'.repeat(9000)}]]){
    const x=fixture(),id=x.stage();assert.equal(x.p.finish(id,rows),false);assert.equal(x.p.summary(),null);assert.equal(x.p.pending,null);
 }
});
test('UTF-8 replacement cap accepts benign Unicode/CRLF without any editor IO',()=>{
 const x=fixture(),id=x.stage();assert.equal(x.p.finish(id,[{file:1,replacement:'👋 বাংলা\r\n'}]),true);assert.equal(x.prompts(),0);
});
test('account, model and conversation changes revoke both pending and finished review',()=>{
 for(const kind of ['binding','model','thread'])for(const phase of ['pending','completed']){
   const x=fixture(),id=x.stage();if(phase==='completed')assert.equal(x.p.finish(id,example),true);
   x[kind](kind==='thread'?1:'different');assert.equal(x.p.summary(),null);assert.equal(x.p.finish(id,example),false);
 }
});
test('clear invalidates current/pending work and aborts one active diff',()=>{
 const x=fixture(),id=x.stage();assert.equal(x.p.finish(id,example),true);const abort=x.p.group.abort,head=x.p.summary().id;
 x.p.clear();assert.equal(abort.signal.aborted,true);assert.equal(x.p.summary(),null);assert.notEqual(x.stage(),head);
});
