'use strict';
// Real Controller, scoped local storage, and native Rust, with only synthetic
// accounts, model responses, source text and VS Code window/SecretStorage APIs.
const assert=require('node:assert/strict');
const {test:nodeTest,after}=require('node:test');
const {setTimeout:wait}=require('node:timers/promises');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const Module=require('node:module');
const test=(name,fn)=>nodeTest(name,{timeout:25000},fn);

const source=path.resolve(__dirname,'../..');
const bin=path.resolve(process.env.SLEEPYCODE_TEST_BINARY||
  path.join(source,'rewrite/core/target/release',process.platform==='win32'?'sleepycore.exe':'sleepycore'));
const load=Module._load;
let Controller;
try{
  Module._load=function(name,...args){return name==='vscode'?{}:load.call(this,name,...args);};
  ({Controller}=require('../host/extension.cjs'));
}finally{Module._load=load;}
const {Store}=require('../host/store.cjs');
const {ThreadBook}=require('../host/threads.cjs');
const bridge=require('../host/bridge.cjs');
const forbidden=()=>assert.fail('Actual secret, browser, account or model access is not allowed in this test.');
const net=[globalThis.fetch,bridge.account,bridge.inference];
globalThis.fetch=bridge.account=bridge.inference=forbidden;
after(()=>{[globalThis.fetch,bridge.account,bridge.inference]=net;});

const A='a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
const B='b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
const DORMANT='d0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0';
const LABEL='Fixture account – identical label';
const MODEL='fixture/scoped';
const TOKEN_A='synthetic_private_account_A_token';
const TOKEN_B='synthetic_private_account_B_token';
const TOKEN_S='synthetic_session_only_token';
const LEGACY='OLD_SHARED_CHAT_ONLY_FIXTURE';
const LEGACY_NAMED='OLD_SHARED_NAMED_ONLY_FIXTURE';
const OTHER='OTHER_VAULT_DORMANT_FIXTURE';
const A_RECENT='PRIVATE_ALPHA_RECENT_FIXTURE';
const A_NAMED='PRIVATE_ALPHA_NAMED_FIXTURE';
const A_DRAFT='PRIVATE_ALPHA_UNSENT_DRAFT_FIXTURE';
const A_PARTIAL='PRIVATE_ALPHA_PROVISIONAL_FIXTURE';
const A_LATE='PRIVATE_ALPHA_DELAYED_FINISH_FIXTURE';
const A_SOURCE='const privateAlphaSelectedSource = "only A";';
const B_FRESH='PRIVATE_BETA_FRESH_FIXTURE';
const SESSION='SESSION_ONLY_LOCAL_FIXTURE';
const TIT='Shared display name ইতিহাস';
const LEGACY_MARK='sleepycoderust.activeThread.v1';
const PRIVATE_BASE='sleepycoderust-private-v1';
const MARK=x=>'sleepycoderust.private.activeThread.v1.'+x;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const BACKTICK=String.fromCharCode(96).repeat(3);
const EXPORT='Export local transcript';
const present=(str,m)=>str.includes(m)||str.includes(JSON.stringify(m).slice(1,-1));
const pathname=u=>u?.toString();
function deferred(){
  let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{resolve,reject,promise};
}
async function until(fn,label,ms=5600){
  const end=performance.now()+ms;
  while(!fn()){
    if(performance.now()>end)throw Error('Timed out: '+label);
    await wait(5);
  }
}
function local(p){return {scheme:'file',authority:'',path:p,fsPath:p,query:'',fragment:'',toString:()=>pathToFileURL(p).href};}
function virtual(v){
  const u=typeof v==='string'?new URL(v):v;
  const scheme=u.scheme||u.protocol.slice(0,-1),p=u.path||u.pathname||'/';
  const query=u.query||u.search?.slice(1)||'';
  return {scheme,path:p,fsPath:p,query,toString:()=>scheme+':'+p+(query?'?'+query:'')};
}
function events(){
  const listeners=new Set();
  return {event(fn){listeners.add(fn);return {dispose(){listeners.delete(fn);}};},
    fire(v){for(const fn of listeners)fn(v);},dispose(){listeners.clear();}};
}
class CancelSource{
  constructor(){this.e=events();this.token={isCancellationRequested:false,onCancellationRequested:this.e.event};}
  cancel(){if(!this.token.isCancellationRequested){this.token.isCancellationRequested=true;this.e.fire();}}
  dispose(){this.e.dispose();}
}
function mockView(){
  let receive,closed,visibility;
  const frames=[];
  const peek=()=>frames.findLast(m=>m.type==='state');
  const view={
    visible:true,
    onDidDispose(fn){closed=fn;return{dispose(){}};},
    onDidChangeVisibility(fn){visibility=fn;return{dispose(){}};},
    webview:{
      cspSource:'https://editor.fixture.invalid',
      asWebviewUri:u=>({toString:()=>'https://editor.fixture.invalid/'+path.basename(u.fsPath)}),
      onDidReceiveMessage(fn){receive=fn;return{dispose(){}};},
      postMessage(m){
        frames.push(structuredClone(m));
        if(m.type==='captureDraft')queueMicrotask(()=>receive({
          type:'draftSnapshot',nonce:m.nonce,threadId:m.threadId,text:'',
          historyViewId:m.historyViewId??peek()?.historyViewId,historyEpoch:m.historyEpoch??peek()?.historyEpoch,
        }));
        return Promise.resolve(true);
      }
    }
  };
  return {
    view,frames,state:peek,
    send(m,s=peek()){
      assert(receive);
      receive({threadId:s?.threadId??0,historyViewId:s?.historyViewId,historyEpoch:s?.historyEpoch,...m});
    },
    raw(m){assert(receive);receive(m);},
    close(){closed?.();},
    hide(){view.visible=false;visibility?.();}
  };
}
function record(text){return {entries:[{role:'user',text}],omitted:0,busy:false};}
async function bytes(p){return fs.readFile(p,'utf8');}
const soon=()=>wait(22);

async function fixture(run,{legacy=false}={}){
  const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'sleepy-private-history-qa-'));
  const workspace=path.join(dir,'workspace'),data=path.join(dir,'profile-storage');
  const privateBase=path.join(data,PRIVATE_BASE),rootOf=id=>path.join(privateBase,id);
  const oldRecent=path.join(data,'rust-conversation-v1.json');
  const oldArchive=path.join(data,'rust-history-archive-v1');
  const exportPath=path.join(workspace,'explicit-export.jsonl');
  await Promise.all([fs.mkdir(workspace),fs.mkdir(data,{mode:0o700})]);

  const stages=[],controllers=[],views=[],native=[],offers=[],dialogs=[],pickers=[],previews=[],registered=[];
  const providers=new Map(),memento=new Map(),closeDocs=events(),workspaceChange=events();
  const tracedFs=[],stores=[],threads=[],markerReads=[],markerWrites=[],access=[],intercept=[],commandAttempts=[],editAttempts=[];
  let c,subject=null,epochKey={}, accountReady=0;
  const active={A:{id:A,token:TOKEN_A},B:{id:B,token:TOKEN_B},session:{id:undefined,token:TOKEN_S}};
  function identity(which){subject=which?active[which]:null;epochKey={};}
  const account={
    async ready(){accountReady++;},
    snapshot:()=>subject?{status:'signedIn',method:'account',model:MODEL,label:LABEL}:{status:'signedOut',method:'account'},
    historyScope:()=>subject?.id,
    binding:()=>subject?epochKey:undefined,
    async credentials(){assert(subject,'mock must not read a token while signed out');access.push(subject.token);return{apiKey:subject.token,model:MODEL};},
    async confirmSignOut(){identity(undefined);},dispose(){}
  };
  const m={
    get(k,d){markerReads.push(k);return memento.has(k)?memento.get(k):d;},
    async update(k,v){markerWrites.push([k,v]);if(v===undefined)memento.delete(k);else memento.set(k,v);}
  };
  const f={
    dir,workspace,data,privateBase,rootOf,oldRecent,oldArchive,exportPath,memento,stages,controllers,views,native,offers,dialogs,
    pickers,previews,registered,tracedFs,stores,threads,markerReads,markerWrites,access,account,commandAttempts,editAttempts,
    get accountReady(){return accountReady;},
    behavior:undefined,onRead:undefined,onSave:undefined,onNative:undefined,onSearchChoice:undefined,
    currentExport:exportPath,searchTerm:A_NAMED,
    async open(who,{waitState=true}={}){
      identity(who);
      const w=mockView();
      c=new Controller(context,sdk,{bin,account,bridge:{
        Bridge:class extends bridge.Bridge {
          constructor(p){assert.equal(p,bin);super(p);native.push(this);}
          async request(op,args){const e={op,args};stages.push(e);e.result=await super.request(op,args);return e.result;}
        },
        async inference(p,payload,signal,partial){
          assert.equal(p,bin);assert(!signal.aborted);
          const call={payload:structuredClone(payload),signal,partial};
          offers.push(call);return f.behavior?f.behavior(call):'Synthetic reply to '+payload.messages.at(-1).content;
        }
      }});
      controllers.push(c);views.push(w);f.c=c;f.w=w;
      c.resolveWebviewView(w.view);w.send({type:'ready'});
      if(waitState)await until(()=>!!w.state(),'initial privacy state');
      return w;
    },
    external(who){
      identity(who);
      // This is the host reaction to a changed real Account snapshot; the
      // Account and its secret service are intentionally replaced in this QA.
      c.syncPrivacy();c.post();
    },
    async signOut(){await c.accountAction('signOut');},
    close(){f.w.close();c.dispose();},
    async send(text,w=f.w){
      const count=offers.length;
      w.send({type:'send',text});
      await until(()=>offers.length>count,'explicit synthetic Send reached the fake model');
      await until(()=>!w.state().busy&&w.state().entries?.some(x=>x.text===text),'completed native chat turn');
      if(c.store?.running)await c.store.running;
      return offers.at(-1);
    },
    async makeNamed(w=f.w){
      assert.equal(await c.switchThread(-1,TIT),true);
      await until(()=>w.state().threadId>0,'named thread created in active scope');
      return w.state().threadId;
    },
    snapshot(w=f.w){return w.state();},
    traceReset(){
      tracedFs.length=0;stores.length=0;threads.length=0;markerReads.length=0;markerWrites.length=0;
    },
    async readTree(base){
      const items=[];
      async function walk(p){
        for(const v of await fs.readdir(p,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return[];throw e;})){
          const x=path.join(p,v.name);
          if(v.isDirectory())await walk(x);
          else if(v.isFile())items.push([path.relative(base,x),await bytes(x)]);
        }
      }
      await walk(base);
      return items.sort((a,b)=>a[0].localeCompare(b[0]));
    }
  };
  const selectionDoc={
    uri:local(path.join(workspace,'fixture-selection.ts')),getText:()=>A_SOURCE,version:1,isClosed:false,
    offsetAt:p=>p.character
  };
  const mockEditor={
    document:selectionDoc,selection:{isEmpty:false,start:{line:0,character:0},end:{line:0,character:A_SOURCE.length}},
    edit:()=>{editAttempts.push('edit');assert.fail('No synthetic edit should be applied by a stale frame.');}
  };
  const sdk=f.sdk={
    CancellationTokenSource:CancelSource,ProgressLocation:{Notification:15},
    Uri:{file:local,parse:virtual,from:virtual,joinPath:(a,...p)=>local(path.join(a.fsPath,...p))},
    Range:class{constructor(start,end){this.start=start;this.end=end;}},
    env:{openExternal:forbidden},
    languages:{async setTextDocumentLanguage(x,l){x.languageId=l;return x;}},
    workspace:{
      isTrusted:true,workspaceFolders:[{uri:local(workspace),name:'Fixture workspace'}],textDocuments:[],
      getWorkspaceFolder(u){
        const r=u?.scheme==='file'&&path.relative(workspace,u.fsPath);
        return r&&!r.startsWith('..'+path.sep)&&r!=='..'&&!path.isAbsolute(r)?{uri:local(workspace)}:undefined;
      },
      getConfiguration:()=>({get:(_k,fallback)=>fallback}),
      onDidChangeWorkspaceFolders:workspaceChange.event,onDidCloseTextDocument:closeDocs.event,
      registerTextDocumentContentProvider(s,p){
        providers.set(s,p);registered.push(s);
        return {dispose(){providers.delete(s);}};
      },
      async openTextDocument(u){
        const p=providers.get(u?.scheme);assert(p,'only open known synthetic virtual text');
        return{uri:u,languageId:'plaintext',isClosed:false,getText:()=>p.provideTextDocumentContent(u)};
      }
    },
    window:{
      activeTextEditor:mockEditor,
      async showInputBox(){return f.searchTerm;},
      async showQuickPick(values,opts){
        const items=await values;pickers.push({items,opts});
        return f.onSearchChoice?f.onSearchChoice(items,opts):items.find(x=>/^(You|SleepyCode) · #/.test(x?.label||''));
      },
      async showSaveDialog(){return local(f.currentExport);},
      async showInformationMessage(...args){dialogs.push(args);},
      async showWarningMessage(...args){dialogs.push(args);return args.find(x=>x===EXPORT||x==='Switch conversation');},
      async showErrorMessage(...args){dialogs.push(args);},
      async showTextDocument(doc){previews.push({doc,text:doc.getText()});return{document:doc};},
      async withProgress(_opts,work){const cancel=new CancelSource();try{return await work({report(){}},cancel.token);}finally{cancel.dispose();}}
    },
    commands:{async executeCommand(cmd){commandAttempts.push(cmd);assert.fail('An obsolete diff cannot launch a command.');}}
  };
  const context={
    extensionUri:local(source),extensionPath:source,storageUri:local(data),workspaceState:m,globalState:m,
    secrets:{get:forbidden,store:forbidden,delete:forbidden}
  };
  try{
    if(legacy){
      await fs.writeFile(oldRecent,JSON.stringify(record(LEGACY)));
      await fs.mkdir(oldArchive);
      await fs.writeFile(path.join(oldArchive,'synthetic-legacy-archive.txt'),LEGACY+' archived');
      const b=new ThreadBook(data,()=>bin);
      try{
        const room=(await b.call('create',{name:TIT})).thread;
        await b.call('complete',{id:room.id,revision:room.revision,user:LEGACY_NAMED,assistant:'Legacy synthetic response.'});
        memento.set(LEGACY_MARK,room.id);
      }finally{b.dispose();}
      await fs.mkdir(rootOf(DORMANT),{recursive:true,mode:0o700});
      await fs.writeFile(path.join(rootOf(DORMANT),'rust-conversation-v1.json'),JSON.stringify(record(OTHER)));
      memento.set(MARK(DORMANT),1);
    }
    for(const op of ['access','lstat','stat','realpath','open','readdir','mkdir','rename','readFile','unlink','writeFile','rm']){
      const original=fs[op];
      fs[op]=function(p,...args){
        if(typeof p==='string'&&(p===data||p.startsWith(data+path.sep)))tracedFs.push({op,path:p});
        return original.call(fs,p,...args);
      };
      intercept.push(()=>{fs[op]=original;});
    }
    const read=Store.prototype.read,save=Store.prototype.save,call=ThreadBook.prototype.call;
    Store.prototype.read=async function(...args){
      const e={op:'read',root:this.root,name:this.name};stores.push(e);
      e.value=await read.apply(this,args);await f.onRead?.(e);return e.value;
    };
    Store.prototype.save=function(s,...args){
      const e={op:'save',root:this.root,name:this.name,value:structuredClone(s)};stores.push(e);
      const waitFor=f.onSave?.(e);
      const work=waitFor?Promise.resolve(waitFor).then(()=>save.call(this,s,...args)):save.call(this,s,...args);
      return Promise.resolve(work).finally(()=>{e.completed=true;});
    };
    ThreadBook.prototype.call=async function(op,fields={},options={}){
      const e={op,root:this.root,fields:structuredClone(fields)};threads.push(e);
      e.value=await call.call(this,op,fields,options);await f.onNative?.(e);return e.value;
    };
    intercept.push(()=>{Store.prototype.read=read;Store.prototype.save=save;ThreadBook.prototype.call=call;});
    await run(f);
  }finally{
    for(const cleanup of intercept.reverse())cleanup();
    for(const w of views)w.close();
    for(const h of controllers)h.dispose();
    for(const r of native)r.close();
    await Promise.all(controllers.map(h=>h.store?.running?.catch(()=>{})));
    closeDocs.dispose();workspaceChange.dispose();
    await fs.rm(dir,{recursive:true,force:true});
  }
}

function scopeState(w) {
  const s=w.state();
  assert.match(s.historyViewId,UUID,'renderer has its own opaque presentation ID');
  assert(Number.isSafeInteger(s.historyEpoch)&&s.historyEpoch>=0,'renderer has a nonnegative history generation');
  return s;
}
function noPrivateSurface(w,from,forbiddenText) {
  for(const frame of w.frames.slice(from)){
    const raw=JSON.stringify(frame);
    for(const key of [...forbiddenText,A,B,DORMANT,TOKEN_A,TOKEN_B,TOKEN_S])
      assert(!present(raw,key),'a raw scope/secret, source or obsolete message crossed into another renderer generation');
  }
}
function noLookupsAt(f,other) {
  assert(f.tracedFs.every(x=>x.path!==other&&!x.path.startsWith(other+path.sep)),'unexpected file operation inside another history scope');
  assert(f.threads.every(x=>x.root!==other&&!x.root?.startsWith(other+path.sep)),'unexpected native lookup in another history scope');
}
function assertNoLegacy(f) {
  assert(!f.markerReads.includes(LEGACY_MARK),'never read the old workspace active-thread marker');
  assert(!f.markerReads.includes(MARK(DORMANT)),'never inspect the dormant namespace marker');
  for(const old of [f.oldRecent,f.oldArchive,f.rootOf(DORMANT)])noLookupsAt(f,old);
  assert(f.threads.every(x=>x.root!==f.data),'never query unscoped named conversations');
}

test('fresh signed-out first paint performs no history, marker or vault access and does not migrate prior data',async()=>{
  await fixture(async f=>{
    const w=await f.open();
    const state=scopeState(w);
    assert.equal(state.auth.status,'signedOut');
    assert.equal(state.historyMode,'locked');
    assert.deepEqual(state.entries,[]);
    assert.equal(state.threadId,0);
    assert.deepEqual(f.tracedFs,[]);
    assert.deepEqual(f.threads,[]);
    assert.deepEqual(f.markerReads,[]);
    assert.deepEqual(f.markerWrites,[]);
    noPrivateSurface(w,0,[LEGACY,LEGACY_NAMED,OTHER,f.data]);
    // Native commands and a late old renderer message must not open a prior
    // named conversation or archive before a valid scope exists.
    w.raw({type:'threadHistory',threadId:1,historyViewId:state.historyViewId});
    await f.c.historyAction('search',1);
    await f.c.historyAction('export',1);
    await f.c.showArchive();
    await soon();
    assert.deepEqual(f.tracedFs,[]);
    assert.deepEqual(f.threads,[]);
    assert.deepEqual(f.markerReads,[]);
    assert.deepEqual(f.markerWrites,[]);
    assert.deepEqual(f.offers,[]);

    f.external('A');
    await until(()=>w.state().auth.status==='signedIn'&&w.state().historyEpoch>state.historyEpoch,'first explicit synthetic private identity');
    assert.deepEqual(w.state().entries,[]);
    assert.equal(w.state().threadId,0);
    assertNoLegacy(f);
    noPrivateSurface(w,0,[LEGACY,LEGACY_NAMED,OTHER,f.data]);
    assert.equal(await bytes(f.oldRecent),JSON.stringify(record(LEGACY)));
    assert.equal(await bytes(path.join(f.oldArchive,'synthetic-legacy-archive.txt')),LEGACY+' archived');
    assert.equal(await bytes(path.join(f.rootOf(DORMANT),'rust-conversation-v1.json')),JSON.stringify(record(OTHER)));
  },{legacy:true});
});

test('remembered A restores its scoped recent and named data; B with the same display label starts empty',async()=>{
  await fixture(async f=>{
    const first=await f.open('A');
    await f.c.ready();
    await f.send(A_RECENT,first);
    const initial=scopeState(first);
    f.close();
    const resumed=await f.open('A');
    await until(()=>resumed.state().entries?.some(x=>x.text===A_RECENT),'real recent file read on restart with the same namespace');
    assert.notEqual(scopeState(resumed).historyViewId,initial.historyViewId,'presentation UUID is not the account vault ID');
    const idA=await f.makeNamed(resumed);
    await f.send(A_NAMED,resumed);
    await f.c.historyAction('search',idA);
    assert(f.previews.at(-1)?.text.includes(A_NAMED),'signed-in scope can search its own named records');
    await f.c.historyAction('export',idA);
    const exported=(await bytes(f.exportPath)).trimEnd().split('\n').map(x=>JSON.parse(x));
    assert.equal(exported[0].thread.id,idA);
    assert(exported.some(x=>x.text===A_NAMED));
    assert(!JSON.stringify(exported).includes(A_RECENT),'named export cannot include the recent workspace chat');
    f.close();
    const w=await f.open('A');
    await until(()=>w.state().threadId===idA&&w.state().entries.some(x=>x.text===A_NAMED),'scoped active marker and named history restore on same-namespace restart');
    assert(f.markerReads.includes(MARK(A)));
    assert(!f.markerReads.includes(LEGACY_MARK));
    await f.c.historyAction('search',idA);
    const openPreview=f.previews.at(-1), oldPreviews=f.previews.length;
    assert(openPreview.doc.getText().includes(A_NAMED),'one live A preview before sign-out');

    f.behavior=()=>BACKTICK+'js\nconst reviewedAlphaReplacement = 1;\n'+BACKTICK;
    w.send({type:'attachSelection'});
    await until(()=>!!w.state().draftContext,'user explicitly selects fixture source');
    await f.send('Approve an Alpha replacement preview.',w);
    await until(()=>!!w.state().proposalId,'native selection proposal stays pending for approval');
    const aStamp=scopeState(w), oldEdit=aStamp.proposalId;
    assert(aStamp.canApply);
    w.send({type:'attachSelection'});
    w.send({type:'draft',text:A_DRAFT});
    await until(()=>f.c.draft===A_DRAFT&&!!w.state().draftContext,'A draft and selection are staged');
    const split=w.frames.length;
    await f.signOut();
    await until(()=>w.state().auth.status==='signedOut'&&w.state().historyEpoch>aStamp.historyEpoch,'sign-out clears the previous generation');
    const off=scopeState(w);
    assert.notEqual(off.historyViewId,aStamp.historyViewId);
    assert.deepEqual(off.entries,[]);
    assert.equal(off.threadId,0);
    assert.equal(off.canApply,false);
    assert.equal(off.historyMode,'locked');
    assert.equal(off.draftContext,'');
    assert(!f.c.draft);
    assert.equal(openPreview.doc.getText(),'','an open local history preview cannot reveal A after sign-out');
    f.traceReset();

    f.external('B');
    await until(()=>w.state().auth.status==='signedIn'&&w.state().historyEpoch>off.historyEpoch,'new B scope appears even with identical label');
    const bFirst=scopeState(w);
    assert.equal(aStamp.auth.label,bFirst.auth.label);
    assert.notEqual(bFirst.historyViewId,aStamp.historyViewId);
    assert.deepEqual(bFirst.entries,[]);
    assert.equal(bFirst.threadId,0);
    assert.equal(bFirst.historyMode,'private');
    assert.equal(bFirst.fileContext,null);
    assert.equal(bFirst.fileProposal,null);
    assert(!bFirst.proposalId&&!bFirst.partial&&!bFirst.draft);
    noPrivateSurface(w,split,[A_RECENT,A_NAMED,A_DRAFT,A_SOURCE,f.data]);
    const before=f.offers.length;
    // Replay an old workspace message (thread 0) as well as the prior named
    // renderer. Thread IDs and display labels alone are not an authorization.
    w.send({type:'send',text:'STALE_ALPHA_SEND',threadId:0},initial);
    w.send({type:'draft',text:A_DRAFT,threadId:0},initial);
    w.send({type:'apply',id:oldEdit,threadId:0},aStamp);
    w.send({type:'reviewFileEdits',id:oldEdit,threadId:0},bFirst);
    w.send({type:'apply',id:oldEdit,threadId:0},bFirst);
    w.send({type:'send',text:'STALE_ALPHA_EPOCH',threadId:0,historyEpoch:aStamp.historyEpoch},bFirst);
    w.raw({type:'send',text:'UNTAGGED_ALPHA_SEND',threadId:0});
    await f.c.historyAction('search',idA);
    await f.c.historyAction('export',idA);
    await soon();
    assert.equal(f.offers.length,before);
    assert.deepEqual(f.commandAttempts,[]);assert.deepEqual(f.editAttempts,[]);
    assert(!f.c.draft);
    assert.equal(f.previews.length,oldPreviews,'foreign search/export did not reveal A');
    noLookupsAt(f,f.rootOf(A));
    assert(f.threads.every(x=>x.root!==f.data));
    f.behavior=()=>B_FRESH+' reply';
    const beta=await f.send(B_FRESH,w);
    assert.equal(beta.payload.api_key,TOKEN_B);
    const response=JSON.stringify(beta.payload.messages);
    for(const m of [A_RECENT,A_NAMED,A_DRAFT,A_SOURCE])assert(!present(response,m),'B prompt contains no A source or chat');
    const idB=await f.makeNamed(w);
    assert.equal(idB,idA,'equal numeric thread IDs in different vaults must not cross scopes');
    w.send({type:'threadHistory',threadId:idB},aStamp);
    w.send({type:'draft',text:A_DRAFT,threadId:idB},aStamp);
    w.send({type:'apply',id:oldEdit,threadId:idB},aStamp);
    await soon();
    assert(!f.c.draft);
    assert.equal(f.previews.length,oldPreviews);
    await f.send('A distinct '+B_FRESH+' named turn.',w);
    f.currentExport=path.join(f.workspace,'only-beta-history.jsonl');
    await f.c.historyAction('export',idB);
    const betaFile=await bytes(f.currentExport);
    assert(betaFile.includes(B_FRESH));assert(!betaFile.includes(A_NAMED));
    noLookupsAt(f,f.rootOf(A));
    noPrivateSurface(w,split,[A_RECENT,A_NAMED,A_DRAFT,A_SOURCE,f.data]);
  });
});

test('session-only principal can chat in memory but never opens old history or writes a marker or vault',async()=>{
  await fixture(async f=>{
    const w=await f.open('session');
    await f.c.ready();
    assert.equal(w.state().auth.status,'signedIn');
    assert.equal(w.state().historyMode,'sessionOnly');
    assert.deepEqual(w.state().entries,[]);
    f.behavior=()=>SESSION+' response';
    await f.send(SESSION,w);
    assert(w.state().entries.some(x=>x.text===SESSION));
    w.send({type:'threadHistory',threadId:0});
    await f.c.historyAction('search',1);
    await f.c.historyAction('export',1);
    await f.c.chooseThread();
    await f.c.showArchive();
    await soon();
    assert.deepEqual(f.tracedFs,[]);
    assert.deepEqual(f.threads,[]);
    assert.deepEqual(f.markerReads,[]);
    assert.deepEqual(f.markerWrites,[]);
    assert(f.stores.every(x=>!x.root),'an in-memory store may not know a filesystem directory');
    assert.equal(f.offers.length,1);
    assert.equal(f.offers[0].payload.api_key,TOKEN_S);
    noPrivateSurface(w,0,[LEGACY,LEGACY_NAMED,OTHER,f.data]);
    f.close();
    const next=await f.open('session');
    assert.deepEqual(next.state().entries,[],'session-only history is not resumed after restart');
    assert.deepEqual(f.tracedFs,[]);
    assert.deepEqual(f.markerReads,[]);
  },{legacy:true});
});

test('late A model chunks and pending A writes cannot run on B or populate B state',async()=>{
  await fixture(async f=>{
    const w=await f.open('A');
    await f.c.ready();
    const deferredReply=deferred(),oldWrite=deferred();
    let outgoing,scheduled=false;
    f.behavior=call=>{
      if(call.payload.api_key===TOKEN_A){outgoing=call;call.partial(A_PARTIAL);return deferredReply.promise;}
      return B_FRESH+' live reply';
    };
    f.onSave=e=>{
      if(!scheduled&&e.root===f.rootOf(A)&&e.value.entries.some(x=>x.text===A_RECENT)){
        scheduled=true;return oldWrite.promise;
      }
    };
    const old=scopeState(w);
    w.send({type:'send',text:A_RECENT});
    await until(()=>outgoing&&scheduled&&w.frames.some(x=>x.partial===A_PARTIAL),'A has a started native turn and a paused scoped save');
    const split=w.frames.length;
    f.external();
    await until(()=>w.state().auth.status==='signedOut'&&w.state().historyEpoch>old.historyEpoch,'switch off A while completion is still pending');
    const off=scopeState(w);
    f.external('B');
    await until(()=>w.state().historyEpoch>off.historyEpoch&&w.state().auth.status==='signedIn','B first state after cancelling A');
    assert(outgoing.signal.aborted);
    const position=w.frames.length;
    const completed=f.send(B_FRESH,w);
    await until(()=>f.offers.length===2,'the real native B context is independent');
    outgoing.partial(A_LATE);deferredReply.resolve(A_LATE);oldWrite.resolve();
    const beta=await completed;
    await until(()=>f.stores.some(e=>e.op==='save'&&e.root===f.rootOf(B)&&e.completed),'scoped B storage updated');
    await until(()=>f.stores.some(e=>e.op==='save'&&e.root===f.rootOf(A)&&e.completed),'the intentionally delayed old write settles against A only');
    await soon();
    assert.equal(beta.payload.api_key,TOKEN_B);
    assert(!JSON.stringify(beta.payload.messages).includes(A_RECENT));
    assert(w.state().entries.some(x=>x.text===B_FRESH));
    assert(w.frames.slice(position).every(x=>x.historyEpoch===undefined||x.historyEpoch>=off.historyEpoch));
    noPrivateSurface(w,split,[A_RECENT,A_PARTIAL,A_LATE,f.data]);
    const saved=JSON.stringify(await f.readTree(f.rootOf(B)));
    assert(saved.includes(B_FRESH)&&!saved.includes(A_RECENT)&&!saved.includes(A_LATE));
    assert(f.stores.filter(e=>e.op==='save'&&e.value?.entries?.some(x=>x.text===A_RECENT)).every(x=>x.root===f.rootOf(A)));
  });
});

test('a late A native load cannot hydrate the B presentation after a restarted window changes scope',async()=>{
  await fixture(async f=>{
    const w=await f.open('A');
    await f.c.ready();
    await f.makeNamed(w);
    await f.send(A_NAMED,w);
    f.close();
    const barrier=deferred();let delayed=false,finished=false;
    f.onNative=async call=>{
      if(!delayed&&call.op==='load'&&call.root===f.rootOf(A)){
        delayed=true;await barrier.promise;finished=true;
      }
    };
    const last=await f.open('A',{waitState:false});
    await until(()=>delayed,'genuine A native restore paused before it can enter the renderer');
    const split=last.frames.length,prior=last.state()?.historyEpoch;
    f.external('B');
    await until(()=>last.state()?.auth.status==='signedIn'&&last.state()?.entries?.length===0&&
      (prior===undefined||last.state().historyEpoch>prior),'fresh B state before delayed A can arrive');
    barrier.resolve();
    await until(()=>finished,'old A restore released');
    await soon();
    assert.deepEqual(last.state().entries,[]);
    assert.equal(last.state().threadId,0);
    noPrivateSurface(last,split,[A_NAMED,f.data]);
  });
});

test('stale native search results and old scope search actions never open a B preview',async()=>{
  await fixture(async f=>{
    const w=await f.open('A');
    await f.c.ready();
    const id=await f.makeNamed(w);
    await f.send(A_NAMED,w);
    const barrier=deferred();let delayed=false,finished=false;
    f.onNative=async x=>{
      if(x.op==='search'&&x.root===f.rootOf(A)){
        delayed=true;await barrier.promise;finished=true;
      }
    };
    const before=scopeState(w),task=f.c.historyAction('search',id);
    await until(()=>delayed,'an approved A search is waiting on its actual native result');
    const split=w.frames.length;
    f.external('B');
    await until(()=>w.state().historyEpoch>before.historyEpoch&&!w.state().historyBusy,'B aborts the old search scope');
    barrier.resolve();
    await until(()=>finished,'old A search released');
    await task;await soon();
    assert.equal(f.pickers.length,0,'late A results never show a B chooser');
    assert.equal(f.previews.length,0,'unselected late result never opens an editor');
    assert.equal(f.threads.filter(x=>x.op==='entry').length,0);
    w.send({type:'threadHistory',threadId:id},before);
    await soon();
    assert.equal(f.threads.filter(x=>x.op==='search').length,1);
    assert.equal(f.offers.length,1,'only the previous explicit A Send consumes a fake inference');
    noPrivateSurface(w,split,[A_NAMED,f.data]);
  });
});
test('a late bounded recent-file read cannot become B state or model context',async()=>{
  await fixture(async f=>{
    const w=await f.open('A');
    await f.c.ready();
    await f.send(A_RECENT,w);
    f.close();
    const barrier=deferred();let delayed=false,finished=false;
    f.onRead=async e=>{
      if(!delayed&&e.root===f.rootOf(A)&&e.value.entries.some(x=>x.text===A_RECENT)){
        delayed=true;await barrier.promise;finished=true;
      }
    };
    const next=await f.open('A',{waitState:false});
    await until(()=>delayed,'actual recent-file result held after its scoped read');
    const split=next.frames.length;
    f.external('B');
    await until(()=>next.state()?.auth.status==='signedIn'&&next.state().historyMode==='private'&&next.state().entries.length===0,'empty B before rehydrating old result');
    barrier.resolve();
    await until(()=>finished,'old A disk result continues');
    await soon();
    assert.deepEqual(next.state().entries,[]);
    f.behavior=()=>B_FRESH+' response';
    const model=await f.send(B_FRESH,next);
    assert.equal(model.payload.api_key,TOKEN_B);
    assert(!JSON.stringify(model.payload.messages).includes(A_RECENT));
    noPrivateSurface(next,split,[A_RECENT,f.data]);
  });
});
