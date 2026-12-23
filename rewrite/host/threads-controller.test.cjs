'use strict';
// Full editor controller + real Rust serve and named-thread storage; only the
// desktop UI SDK and provider are fakes. All disk writes use temporary fixtures.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const Module=require('node:module'),old=Module._load;Module._load=function(n,...other){return n==='vscode'?{}:old.call(this,n,...other);};
const {Controller}=require('./extension.cjs');Module._load=old;
const {ThreadBook}=require('./threads.cjs'),real=require('./bridge.cjs');
const bin=process.env.SLEEPYCODE_TEST_BINARY || path.resolve(__dirname,'../core/target/release/sleepycore'+(process.platform==='win32'?'.exe':''));
const scope='961b592b-0191-459f-b52c-a53b2a37e217',binding={};
function make(d,marker,book,provider){
  const sdk={workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',toString:()=>'file:///fictional/project'}}],getConfiguration:()=>({get:()=>true})},window:{showWarningMessage:async()=>undefined}};
  const c={storageUri:{fsPath:d},extensionPath:path.dirname(bin),globalState:{get:(_key,def)=>def},secrets:{get:async()=>{throw Error('Real SecretStorage not in this fixture');}},workspaceState:{get:(k,def)=>{assert.equal(k,'sleepycoderust.private.activeThread.v1.'+scope);return marker.id||def;},update:async(k,v)=>{assert.equal(k,'sleepycoderust.private.activeThread.v1.'+scope);marker.id=v;}}};
  const account={historyScope:()=>scope,binding:()=>binding,snapshot:()=>({status:'signedIn',model:'fixture-model',method:'account'}),ready:async()=>{},dispose(){},credentials:async()=>({apiKey:'fake-fixture-account-token',model:'fixture-model'})};
  const h=new Controller(c,sdk,{account,bin,threadBookFactory:root=>{assert.equal(book.root,root);return{call:(...a)=>book.call(...a),dispose(){}};},bridge:{...real,inference:provider}});return h;
}
async function withFixture(fn){
  const d=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'sleepy-thread-qa-')));const marker={id:0},book=new ThreadBook(new (require('./private-space.cjs').PrivateSpace)(d,scope).path,()=>bin),workers=[];
  function create(provider){const h=make(d,marker,book,provider);workers.push(h);return h;}
  try{await fn({d,marker,book,create});}finally{
    for(const h of workers)h.dispose();book.dispose();await fs.rm(d,{force:true,recursive:true});
  }
}
const later=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check){for(let i=0;i<120;i++){if(check())return;await later(10);}throw Error('Timed out waiting for mock turn');}
test('separate new threads, local restart, old window and opt-in archive are not overwritten',async()=>{
  await withFixture(async({d,marker,book,create})=>{
    const h=create(async(_bin,payload)=>'reply: '+payload.messages.at(-1).content);
    await h.load();assert.equal(h.named,undefined);assert.deepEqual(await fs.readdir(d),[]);
    await h.switchThread(-1,'First');const first=h.named.id;
    await h.send('first fictional message',first);assert.equal(h.named.count,2);
    assert.equal(h.base.entries.at(-1).text,'reply: first fictional message');
    assert.equal((await fs.readdir(book.root)).includes('rust-conversation-v1.json'),false);
    assert.equal((await fs.readdir(book.root)).includes('rust-history-archive-v1'),false);
    h.v.window.showInputBox=async opts=>{assert.match(opts.prompt,/Previous conversations are kept/);return ' Second ';};
    assert.equal(await h.chooseThread(true),true);const second=h.named.id;assert.notEqual(first,second);assert.equal(h.base.entries.length,0);
    await h.send('second fictional message',second);
    const next=create(async()=> 'unused');await next.ready();
    assert.equal(next.named.id,second);assert.equal(next.base.entries[0].text,'second fictional message');assert.equal(next.worker,undefined);
    await next.switchThread(first);assert.equal(next.base.entries[0].text,'first fictional message');
    await next.switchThread(0);assert.equal(next.named,undefined);assert.equal(next.base.entries.length,0);assert.equal(marker.id,undefined);
    assert.equal((await book.call('load',{id:first})).thread.count,2);
  });
});
test('conflict before a send never reaches provider; missing acknowledgments are not replayed',async()=>{
  await withFixture(async({book,create})=>{
    let calls=0;const h=create(async()=>{calls++;return 'synthetic answer';});
    await h.load();await h.switchThread(-1,'Shared');const id=h.named.id,rev=h.named.revision;
    await book.call('complete',{id,revision:rev,user:'from other window',assistant:'existing'});
    await h.send('do not send',id);assert.equal(calls,0);assert.match(h.error,/another window/);assert.equal(h.base.entries.length,2);
    h.deps.bridge.inference=async()=>{
      calls++;await book.call('complete',{id,revision:h.named.revision,user:'concurrent edit',assistant:'other reply'});return 'do not commit this over someone else';
    };
    await h.send('this conflicted',id);assert.equal(calls,1);assert.match(h.error,/another window/);
    assert.equal((await book.call('load',{id})).thread.count,4);assert.equal(h.draft,'this conflicted');
    assert(!h.base.entries.some(e=>e.text.includes('do not commit')));
  });
});
test('stop discards unfinished named pair, restores intent, old thread ID cannot send',async()=>{
  await withFixture(async({book,create})=>{
    let finish,calls=0;const h=create(async()=>{calls++;return new Promise(r=>finish=r);});
    await h.load();await h.switchThread(-1,'A');const a=h.named.id;
    const promise=h.send('unfinished',a);await until(()=>finish);
    assert.equal(await h.switchThread(-1,'cannot switch'),false);
    h.cancel();finish('late');await promise;assert.equal((await book.call('load',{id:a})).thread.count,0);
    assert.equal(h.draft,'unfinished');assert.equal(h.base.entries.length,0);
    await h.switchThread(-1,'disallowed dismissal');assert.equal(h.named.id,a);
    h.v.window.showInputBox=async()=> 'B';
    const prior=await book.call('list');
    assert.equal(await h.chooseThread(true),false);assert.equal(h.draft,'unfinished');
    assert.deepEqual(await book.call('list'),prior);
    assert.equal(h.named.id,a);
    h.v.window.showWarningMessage=async()=> 'Switch conversation';
    assert.equal(await h.chooseThread(true),true);assert.notEqual(h.named.id,a);assert.equal(h.draft,'');
    await h.send('stale UI input',a);assert.equal(calls,1);assert.match(h.error,/changed/);
    assert.equal((await book.call('load',{id:h.named.id})).thread.count,0);
  });
});
test('failed previous named restoration blocks implicit fallback to ordinary chat',async()=>{
  await withFixture(async({marker,create})=>{
    marker.id=219991;let calls=0;const h=create(async()=>{calls++;});await h.load();
    assert(h.failedRestore);assert.equal(h.named.id,marker.id);await h.send('should not be billed',marker.id);assert.equal(calls,0);
    await h.switchThread(0);assert.equal(h.named,undefined);assert.equal(h.failedRestore,false);
  });
});

test('known named-thread quota exhaustion blocks a provider call and account credential access before billing',async()=>{
  await withFixture(async({book,create})=>{
    let calls=0,secrets=0;const h=create(async()=>{calls++;});h.deps.account.credentials=async()=>{secrets++;throw Error('Unexpected account credential access');};
    await h.load();await h.switchThread(-1,'Limited');const oldCall=book.call.bind(book);
    book.call=async(op,field)=>{const v=await oldCall(op,field);if(op==='load')v.capacity={recordsRemaining:1,bytesRemaining:4096};return v;};
    await h.send('not sent',h.named.id);assert.equal(calls,0);assert.equal(secrets,0);assert.match(h.error,/No model request/);
  });
});
