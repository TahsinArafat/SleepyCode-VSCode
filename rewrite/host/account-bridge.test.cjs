'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {account}=require('./bridge.cjs');
function fixture(run){
  let child,spawned=0,killed=0,input;
  const create=(bin,cmd)=>{
    assert.equal(bin,'test-binary');assert.equal(cmd,'account');spawned++;
    child=new EventEmitter();child.stdout=new EventEmitter();child.stdin=new EventEmitter();
    child.stdin.end=b=>{input=Buffer.from(b).toString();queueMicrotask(()=>run?.(child));};
    child.stdin.destroy=()=>{};child.kill=()=>{killed++;};return child;
  };
  return{create,get spawned(){return spawned;},get killed(){return killed;},get input(){return input;}};
}
function send(c,obj){c.stdout.emit('data',Buffer.from(JSON.stringify(obj)+'\n'));c.emit('close',0);}
test('one official operation per native process; tokens travel on stdin only, never in argv or global options',async()=>{
  const f=fixture(c=>send(c,{ok:true,models:[{id:'my-chat'}]}));
  const r=await account('test-binary','models',{accessToken:'fixture-access-A'},new AbortController().signal,f.create);
  assert.deepEqual(r,{models:[{id:'my-chat'}]});
  assert.deepEqual(JSON.parse(f.input),{op:'models',accessToken:'fixture-access-A'});assert(f.input.endsWith('\n'));
  assert.equal(f.spawned,1);assert.equal(f.killed,1);
});
test('unknown operation, service override and credential shape rejected before spawning',async()=>{
  const f=fixture();
  for(const [op,field] of [['transact',{}],['start',{url:'x'}],['poll',{}],['poll',{deviceCode:''}],['refresh',{refreshToken:'a'.repeat(9000)}],['models',{accessToken:'token',op:'start'}]]){
    await assert.rejects(account('test-binary',op,field,undefined,f.create),e=>e.code==='invalid');
  }
  assert.equal(f.spawned,0);
});
test('no externally supplied error is ever reported through the account bridge',async()=>{
  for(const error of ['network','unauthorized','unavailable','invalid','external fixture-access-secret in body']){
    const f=fixture(c=>send(c,{ok:false,error}));
    await assert.rejects(account('test-binary','start',{},undefined,f.create),e=>e.code===(error.startsWith('external')?'invalid':error)&&!e.message.includes('fixture-access-secret'));
  }
});
test('unframed, duplicate, oversized, rejected and aborted responses leave no orphan',async()=>{
  const cases=[c=>{c.stdout.emit('data',Buffer.from('{"ok":true}'));c.emit('close',0);},c=>{c.stdout.emit('data',Buffer.from('{"ok":true}\n{"ok":true}\n'));c.emit('close',0);},
  c=>c.stdout.emit('data',Buffer.alloc(65537)),c=>{c.stdout.emit('data',Buffer.from('{"ok":true}\n'));c.emit('close',1);},
  c=>c.emit('error',new Error('fixture secret must not escape'))];
  for(const gen of cases){const f=fixture(gen);await assert.rejects(account('test-binary','start',{},undefined,f.create),e=>['invalid','unavailable'].includes(e.code));assert.equal(f.killed,1);}
  const c=new AbortController(),f=fixture();const p=account('test-binary','start',{},c.signal,f.create);c.abort();await assert.rejects(p,e=>e.code==='cancelled');assert.equal(f.killed,1);
  const x=fixture();await assert.rejects(account('test-binary','start',{},c.signal,x.create),e=>e.code==='cancelled');assert.equal(x.spawned,0);
});
