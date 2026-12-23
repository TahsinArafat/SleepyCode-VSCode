'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os'),fs=require('node:fs/promises');
const {EventEmitter}=require('node:events'),{PassThrough}=require('node:stream');
const {ThreadBook,viewMessage}=require('./threads.cjs');
const M=require('node:module'),old=M._load;
let Controller;try{M._load=function(n,...args){return n==='vscode'?{}:old.call(this,n,...args);};({Controller}=require('./extension.cjs'));}finally{M._load=old;}
const noop=()=>{};
const uri=s=>({scheme:s.startsWith('file:')?'file':s.split(':')[0],toString:()=>s});
function fixture(){
 let reqs=0,picks=0,secrets=0;const u=uri('file:///fictional/project');
 const v={env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:u}]},window:{showQuickPick:async()=>{picks++;return undefined;},showInformationMessage:noop}};
 const book={call(){reqs++;throw Error('unexpected local data read');}},c={storageUri:{scheme:'file',fsPath:path.join(os.tmpdir(),'fictional-store')},workspaceState:{get:()=>undefined}};
 const fixedBinding={};const h=new Controller(c,v,{threadBookFactory:()=>book,account:{ready:async()=>{},historyScope:()=>'d995350d-5159-4f14-8d31-c824180ad970',binding:()=>fixedBinding,snapshot:()=>({status:'signedIn'}),credentials(){secrets++;throw Error('no credentials');},dispose:noop}});
 h.account();h.syncPrivacy();h.loaded=Promise.resolve();h.named={id:3,revision:4,count:8,name:'Fixture'};
 return {h,v,counts:()=>({reqs,picks,secrets})};
}
test('a wrong conversation or remote/untrusted workspace starts no search, no chooser and no account access',async()=>{
 const {h,v,counts}=fixture();await h.historyAction('choose',2);
 v.env.remoteName='ssh-remote';await h.historyAction('choose',3);v.env.remoteName=undefined;
 v.workspace.isTrusted=false;await h.historyAction('search',3);v.workspace.isTrusted=true;
 v.workspace.workspaceFolders[0].uri=uri('vscode-remote://fictional');await h.historyAction('export',3);
 assert.deepEqual(counts(),{reqs:0,picks:0,secrets:0});h.dispose();
});
test('opening the native history menu and dismissing it does not read a message page',async()=>{
 const {h,counts}=fixture();await h.historyAction('choose',3);assert.deepEqual(counts(),{reqs:0,picks:1,secrets:0});assert.equal(h.historyRun,null);h.dispose();
});
test('cancelled native read is killed immediately; no extra page, no live worker',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sleepy-history-control-'));
 try{
  let spawned=0,killed=0,started;
  const ready=new Promise(r=>started=r),book=new ThreadBook(root,()=>'/never-executed',{spawn:()=>{
   spawned++;const c=new EventEmitter();c.stdout=new PassThrough();c.stdin=new PassThrough();c.kill=()=>{killed++;return true;};started();return c;
  }});
  const stop=new AbortController();const p=book.call('search',{id:3,revision:4,query:'fictional'},{signal:stop.signal});await ready;stop.abort();
  await assert.rejects(p,e=>e.code==='cancelled');assert.equal(killed,1);assert.equal(book.children.size,0);assert.equal(spawned,1);
  await assert.rejects(book.call('entry',{id:3,revision:4,seq:1},{signal:stop.signal}),e=>e.code==='cancelled');assert.equal(spawned,1);book.dispose();
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
test('late message-open completion after cancellation never shows a stale search hit',async()=>{
 const stop=new AbortController();let release,start,shown=0,provider,disposed=0;
 const entered=new Promise(r=>start=r),docPromise=new Promise(r=>release=r);
 const sdk={Uri:{parse:uri},workspace:{
  registerTextDocumentContentProvider(_s,p){provider=p;return{dispose(){disposed++;}};},
  openTextDocument:async u=>{start(u);return docPromise;},
  onDidCloseTextDocument:()=>({dispose:noop})},window:{showTextDocument(){shown++;}}};
 const task=viewMessage(sdk,'sample',{signal:stop.signal,stillCurrent:()=>true}),u=await entered;
 assert.equal(provider.provideTextDocumentContent(u),'sample');stop.abort();release({uri:u,languageId:'plaintext',isClosed:false});
 await assert.rejects(task,e=>e.code==='conflict');assert.equal(shown,0);assert.equal(disposed,1);assert.equal(provider.provideTextDocumentContent(u),'');
});

test('sign-out is delivered even when the previous private frame has not acknowledged',async()=>{
 const binding={},auth={status:'signedIn',model:'fixture-model'},a={snapshot:()=>auth,binding:()=>binding,historyScope:()=>'de42e62c-c3f8-4dc5-8d71-0ec93ad77561',dispose(){}};
 const {h}=fixture();h.deps.account=a;h.accountInstance=a;h.syncPrivacy();
 const privateWord='private frame fixture',frames=[];let acknowledge;
 h.view={visible:true,webview:{postMessage:x=>{frames.push(x);return frames.length===1?new Promise(r=>acknowledge=r):Promise.resolve(true);}}};
 h.base={entries:[{role:'user',text:privateWord}],omitted:0,busy:false};h.draft=privateWord;h.post();
 const first=frames[0];assert.equal(first.entries[0].text,privateWord);assert.equal(first.historyMode,'private');
 h.post({recoverDraft:privateWord});auth.status='signedOut';h.post();
 assert.equal(frames[1].historyMode,'locked');assert.notEqual(frames[1].historyViewId,first.historyViewId);assert.ok(frames[1].historyEpoch>first.historyEpoch);
 assert(!JSON.stringify(frames[1]).includes(privateWord));
 acknowledge(true);await new Promise(resolve=>setImmediate(resolve));
 assert(!frames.slice(1).some(f=>JSON.stringify(f).includes(privateWord)));
 h.dispose();
});

test('a noncanonical extension storage location remains a stable temporary chat, never a fallback filesystem path',()=>{
 const {h}=fixture();h.c.storageUri={scheme:'file',fsPath:'/synthetic/../not-a-canonical-folder'};
 h.syncPrivacy();assert.equal(h.historyMode,'sessionOnly');assert.equal(h.space,undefined);
 const id=h.historyViewId,epoch=h.historyEpoch;h.draft='temporary only';
 for(let n=0;n<4;n++){assert.equal(h.syncPrivacy(),false);assert.equal(h.historyViewId,id);assert.equal(h.historyEpoch,epoch);assert.equal(h.draft,'temporary only');}
 assert.equal(h.store.name,undefined);h.dispose();
});
