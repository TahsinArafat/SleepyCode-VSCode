'use strict';
// Real Controller -> JS ThreadBook -> native stores/processes, with a disposable
// synthetic workspace and mock editor dialogs. No browser, account or model.
const assert = require('node:assert/strict');
const { test:nodeTest, after } = require('node:test');
const test=(name,fn)=>nodeTest(name,{timeout:20000},fn);
const { setTimeout: wait } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');

const root = path.resolve(__dirname,'../..');
const bin = path.resolve(process.env.SLEEPYCODE_TEST_BINARY ||
  path.join(root,'rewrite/core/target/release',process.platform==='win32'?'sleepycore.exe':'sleepycore'));
const load = Module._load;
let Controller;
try {
  Module._load = function(name,...args){return name==='vscode'?{}:load.call(this,name,...args);};
  ({Controller}=require('../host/extension.cjs'));
} finally {Module._load=load;}
const {ThreadBook}=require('../host/threads.cjs');
const bridge=require('../host/bridge.cjs');
const fetch=globalThis.fetch,nativeAccount=bridge.account,nativeInference=bridge.inference;
const noNetwork=()=>assert.fail('A real account, model or network call is not part of local history QA.');
globalThis.fetch=bridge.account=bridge.inference=noNetwork;
after(()=>{globalThis.fetch=fetch;bridge.account=nativeAccount;bridge.inference=nativeInference;});

const TITLE='Fixture same-name ইতিহাস';
const QUERY='বাংলা [ক].* 🫧';
const NONMATCH='বাংলা ক কলম 🫧';
const PRIVATE_OLD='qa_old_body_never_in_sidebar_or_model';
const PRIVATE_OTHER='qa_same_title_different_thread';
const OLD_NAME='qa_old_named_thread_record';
const SCOPE_A='f1234567-1234-41ab-8123-1234567890ab';
const SCOPE_B='f1234567-1234-42ab-8123-1234567890ab';
const MARKER=s=>'sleepycoderust.private.activeThread.v1.'+s;
const OLD_LIMIT=8;
const SCAN_LIMIT=64;
const DEFAULT_PAIRS=6;
const DEEP_PAIRS=52;
const DESTINATION_CONFIRM='Export local transcript';
const SEARCH_OLDER='Search older messages';
const SEARCH_TITLE='Search this local thread';
const STATE_LIMIT=64*1024+4096;
const NATIVE_LIMIT=80*1024;
const compact=message=>Buffer.byteLength(JSON.stringify(message));
const appears=(where,what)=>where.includes(what)||where.includes(JSON.stringify(what).slice(1,-1));
function uri(absolute) {
  return {scheme:'file',authority:'',fsPath:absolute,path:absolute,query:'',fragment:'',
    toString:()=>pathToFileURL(absolute).href};
}
function virtual(input){
  const u=typeof input==='string'?new URL(input):input;
  const scheme=u.scheme||u.protocol.slice(0,-1),p=u.path||u.pathname||'/';
  const query=u.query||u.search?.slice(1)||'',fragment=u.fragment||u.hash?.slice(1)||'';
  const authority=u.authority||u.host||'';
  return {scheme,authority,path:p,fsPath:p,query,fragment,
    toString:()=>scheme+':'+(authority?'//'+authority:'')+p+(query?'?'+query:'')+(fragment?'#'+fragment:'')};
}
function events(){
  const listeners=new Set();
  return {event(fn){listeners.add(fn);return{dispose(){listeners.delete(fn);}};},
    fire(data){for(const f of listeners)f(data);},dispose(){listeners.clear();}};
}
class CancelSource{
  constructor(){
    this.changed=events(); const owner=this;
    this.token={get isCancellationRequested(){return owner.cancelled===true;},
      onCancellationRequested:this.changed.event};
  }
  cancel(){if(this.cancelled)return;this.cancelled=true;this.changed.fire();}
  dispose(){this.changed.dispose();}
}
function deferred(){
  let resolve;const promise=new Promise(fn=>{resolve=fn;});return {resolve,promise};
}
async function until(fn,label,max=4500){
  const end=performance.now()+max;
  while(!fn()){
    if(performance.now()>end)throw Error('Timed out: '+label);
    await wait(5);
  }
}
function mockView(){
  let receive,close;
  const frames=[];
  const view={
    visible:true,
    onDidDispose(fn){close=fn;return{dispose(){}};},
    onDidChangeVisibility(){return{dispose(){}};},
    webview:{
      cspSource:'https://editor.fixture.invalid',
      asWebviewUri:u=>({toString:()=>'https://editor.fixture.invalid/'+path.basename(u.fsPath)}),
      onDidReceiveMessage(fn){receive=fn;return{dispose(){}};},
      postMessage(m){
        frames.push(structuredClone(m));
        if(m.type==='captureDraft')queueMicrotask(()=>receive({type:'draftSnapshot',nonce:m.nonce,threadId:m.threadId,text:'',
          historyViewId:m.historyViewId??frames.findLast(x=>x.type==='state')?.historyViewId,
          historyEpoch:m.historyEpoch??frames.findLast(x=>x.type==='state')?.historyEpoch}));
        return Promise.resolve(true);
      }
    }
  };
  const state=()=>frames.findLast(x=>x.type==='state');
  return {view,frames,state,send(m){assert(receive);const s=state();receive({historyViewId:s?.historyViewId,historyEpoch:s?.historyEpoch,...m});},close(){close?.();}};
}
function formatRow(role,i){
  if(i<6)return QUERY+' · '+OLD_NAME+' · '+role+' '+i+
    '\n'+PRIVATE_OLD+' '+('older exact synthetic text "line" \\\t বাংলা '.repeat(10));
  return i===6?NONMATCH+' · false literal candidate '+role:'A more recent synthetic '+role+' '+i+'.';
}
function nameOf(x){return typeof x==='string'?x:x?.label;}
const titleOf=x=>typeof x==='string'?x:x?.title;
const HISTORY_OPS=/^(?:search|entry|export|export_page|exportpage)$/i;
const temporaryFile=async p=>fs.readFile(p,'utf8');
async function missing(p){await assert.rejects(fs.lstat(p),{code:'ENOENT'});}
async function withFixture(run,{pairs=DEFAULT_PAIRS}={}){
  const d=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'sleepy-history-qa-'));
  const place=path.join(d,'workspace'),storage=path.join(d,'private-store'),outside=path.join(d,'outside');
  const vault=id=>path.join(storage,'sleepycoderust-private-v1',id);
  const outputs={
    valid:path.join(place,'data','chosen-thread.jsonl'),
    existing:path.join(place,'data','existing.jsonl'),
    cancelled:path.join(place,'data','cancelled.jsonl'),
    stale:path.join(place,'data','stale.jsonl'),
    badExtension:path.join(place,'data','not-history.txt'),
    foreign:path.join(outside,'outside.jsonl'),
    pathRace:path.join(place,'data','race-existing.jsonl'),
  };
  await Promise.all([fs.mkdir(path.join(place,'data'),{recursive:true}),fs.mkdir(outside),fs.mkdir(vault(SCOPE_A),{recursive:true,mode:0o700})]);
  await fs.writeFile(outputs.existing,'original synthetic destination bytes\n');
  const stored=[],peers=[],controllers=[],views=[],menus=[],inputs=[],dialogs=[],previews=[],saves=[],progress=[],prompts=[],closes=[];
  const providerDocs=new Map(),memento=new Map(),closeDocs=events(),workspaceChange=events();
  let scopeWatchers=0;
  let authLabel='Fixture account', namespace=SCOPE_A,binding={};
  let accountTouches=0, credentialTouches=0, fakeWorkspaces=[{name:'Fixture project',uri:uri(place)}];
  class TracedBook extends ThreadBook {
    async call(op,fields={},options={}){
      const event={op,fields:structuredClone(fields),signal:options.signal,root:this.root};
      stored.push(event);
      try{
        const result=await super.call(op,fields,options);
        event.result=result;event.wire=compact(result)+1;
        assert(event.wire<=NATIVE_LIMIT,'a native store response cannot exceed its process frame cap');
        if(f.onStorage)await f.onStorage(event);
        return result;
      }catch(e){event.failure=e.code||'fixture_error';throw e;}
    }
  }
  function book(directory=vault(SCOPE_A)){const instance=new TracedBook(directory,()=>bin);peers.push(instance);return instance;}
  const account={
    async ready(){accountTouches++;},
    snapshot:()=>authLabel?{status:'signedIn',method:'account',model:'fixture/model',label:authLabel}:{status:'signedOut',method:'account'},
    binding:()=>authLabel?binding:undefined,historyScope:()=>authLabel?namespace:undefined,
    async credentials(){credentialTouches++;noNetwork();},
    dispose(){}
  };
  const f={
    d,place,storage,outside,outputs,stored,menus,inputs,dialogs,previews,saves,progress,prompts,closes,
    get scopeWatchers(){return scopeWatchers;},
    exportPath:outputs.valid,input:QUERY,menuMode:'search',pickInner:undefined,confirmExport:true,
    onStorage:undefined,onSave:undefined,onPrompt:undefined,onProgress:undefined,
    get accountTouches(){return accountTouches;},get credentialTouches(){return credentialTouches;},
    commands:[],fixtureRows:[],
    historyCalls:()=>stored.filter(x=>HISTORY_OPS.test(x.op)),
    setPrincipal(name,id=SCOPE_B){authLabel=name;namespace=id;binding={};},
    changeWorkspace(p){fakeWorkspaces=[{name:'Other fixture project',uri:uri(p)}];workspaceChange.fire({});},
    closePreview(doc){doc.isClosed=true;closeDocs.fire(doc);},
    async start(id,retain=false){
      if(!retain){if(id===undefined)memento.delete(MARKER(namespace));else memento.set(MARKER(namespace),id);}
      const w=mockView(),child=new Controller(context,sdk,{
        bin,account,threadBookFactory:directory=>book(directory),
        bridge:{
          Bridge:class extends bridge.Bridge{
            async request(op,args){
              const result=await super.request(op,args);
              prompts.push({op,args,result});return result;
            }
          },
          inference:noNetwork
        }
      });
      controllers.push(child);views.push(w);f.c=child;f.w=w;
      child.resolveWebviewView(w.view);w.send({type:'ready'});
      await until(()=>!!w.state(),'first sidebar state');
      if(id!==undefined)await until(()=>w.state().threadId===id,'current named conversation restored');
      return w;
    },
    async reattach(){
      const w=mockView();views.push(w);f.w=w;
      f.c.resolveWebviewView(w.view);w.send({type:'ready'});
      await until(()=>!!w.state(),'reopened same controller renderer');
      return w;
    },
    async clearObservations(){await wait(4);stored.length=0;},
    boundedState(w=f.w){
      const states=w.frames.filter(x=>x.type==='state');
      assert(states.every(m=>compact(m)<=STATE_LIMIT),'each sidebar frame must stay in the ordinary bounded window');
      return JSON.stringify(states);
    },
    expectLocalOnly(){
      assert.equal(f.credentialTouches,0);
      assert.deepEqual(f.commands,[]);
    },
    async checkPrompt(){
      // This is NOT Send. Boot the same native session the Controller would use,
      // restore its ordinary bounded window, then inspect one local begin result.
      const h=f.c,worker=await h.boot();
      try{
        const projected=await worker.request('begin',{text:'Continue with this synthetic user prompt.'});
        assert.equal(projected.messages.at(-1).content,'Continue with this synthetic user prompt.');
        const wire=JSON.stringify(projected.messages);
        for(const old of [PRIVATE_OLD,PRIVATE_OTHER,QUERY,outputs.valid,storage])
          assert(!appears(wire,old),'search/export-only material does not enter the model prompt');
      }finally{h.killCore();}
    }
  };
  const sdk=f.sdk={
    CancellationTokenSource:CancelSource,ProgressLocation:{Notification:15,Window:10},
    Uri:{file:uri,parse:virtual,from:virtual,joinPath:(base,...p)=>uri(path.join(base.fsPath,...p))},
    env:{openExternal:noNetwork},
    languages:{async setTextDocumentLanguage(d,lan){d.languageId=lan;return d;}},
    workspace:{
      isTrusted:true,
      get workspaceFolders(){return fakeWorkspaces;},
      getConfiguration:()=>({get:(_k,d)=>d}),
      getWorkspaceFolder(u){
        if(u?.scheme!=='file')return;
        return fakeWorkspaces.find(w=>{
          const r=path.relative(w.uri.fsPath,u.fsPath);
          return r&&!r.startsWith('..'+path.sep)&&r!=='..'&&!path.isAbsolute(r);
        });
      },
      registerTextDocumentContentProvider(s,p){
        assert.equal(s,'sleepycoderust-thread-message');
        providerDocs.set(s,p);return {dispose(){providerDocs.delete(s);}};
      },
      onDidCloseTextDocument:closeDocs.event,
      onDidChangeWorkspaceFolders(fn){scopeWatchers++;const sub=workspaceChange.event(fn);return {dispose(){scopeWatchers--;sub.dispose();}};},
      async openTextDocument(u){
        assert.equal(u?.scheme,'sleepycoderust-thread-message','history opens only an inert local virtual document');
        const p=providerDocs.get(u.scheme);
        assert(p,'local virtual preview uses its registered provider');
        return {uri:u,isClosed:false,languageId:'plaintext',getText:()=>p.provideTextDocumentContent(u)};
      }
    },
    window:{
      async showQuickPick(values,options,token){
        const items=await values; menus.push({items,options,token,previewCount:previews.length});
        const action=items.find(x=>x?.action===f.menuMode);
        if(items.some(x=>x?.action==='search')&&items.some(x=>x?.action==='export'))return action;
        return f.pickInner?.(items,options,token);
      },
      async showInputBox(options,token){inputs.push({options,token});return typeof f.input==='function'?f.input(options,token):f.input;},
      async showSaveDialog(options){
        saves.push(options);return f.onSave ? f.onSave(options) : f.exportPath?uri(f.exportPath):undefined;
      },
      async showTextDocument(doc,options){
        assert.equal(doc.uri?.scheme,'sleepycoderust-thread-message');
        assert.equal(doc.languageId,'plaintext');
        previews.push({doc,options,text:doc.getText()}); return {document:doc};
      },
      async withProgress(options,task){
        const s=new CancelSource(),info={options,values:[],s};
        progress.push(info);
        f.onProgress?.(info);
        try{return await task({report(value){info.values.push(value);}},s.token);}
        finally{s.dispose();}
      },
      async showInformationMessage(...msg){return prompt(msg);},
      async showWarningMessage(...msg){return prompt(msg);},
      async showErrorMessage(...msg){dialogs.push(msg);}
    },
    commands:{async executeCommand(command){f.commands.push(command);assert.fail('No editor command or external action in local history QA.');}}
  };
  const m={get:(k,x)=>memento.has(k)?memento.get(k):x,async update(k,x){if(x===undefined)memento.delete(k);else memento.set(k,x);}};
  const context={extensionUri:uri(root),extensionPath:root,storageUri:uri(storage),workspaceState:m,globalState:m,
    secrets:{async get(){noNetwork();},async store(){noNetwork();},async delete(){noNetwork();}}};
  async function prompt(args){
    dialogs.push(args);
    if(args.some(x=>titleOf(x)===DESTINATION_CONFIRM)){
      if(f.onPrompt)return f.onPrompt(args);
      return f.confirmExport?args.find(x=>titleOf(x)===DESTINATION_CONFIRM):undefined;
    }
    return undefined;
  }
  try{
    const seed=book();
    let a=(await seed.call('create',{name:TITLE})).thread;
    let b=(await seed.call('create',{name:TITLE})).thread;
    for(let i=0;i<pairs;i++){
      const user=formatRow('user',i),assistant=formatRow('assistant',i);
      a=(await seed.call('complete',{id:a.id,revision:a.revision,user,assistant})).thread;
      f.fixtureRows.push({seq:i*2+1,role:'user',text:user},{seq:i*2+2,role:'assistant',text:assistant});
    }
    b=(await seed.call('complete',{id:b.id,revision:b.revision,user:QUERY+' '+PRIVATE_OTHER,assistant:PRIVATE_OTHER+' reply'})).thread;
    f.a=a;f.b=b;
    assert.notEqual(a.id,b.id);assert.equal(a.name,b.name);
    await f.clearObservations();
    return await run(f);
  }finally{
    for(const w of views)w.close();
    for(const c of controllers)c.dispose();
    for(const p of peers)p.dispose();
    closeDocs.dispose();workspaceChange.dispose();
    await fs.rm(d,{force:true,recursive:true});
  }
}

function parts(items){
  return {
    more:items.find(x=>nameOf(x)===SEARCH_OLDER),
    results:items.filter(x=>/^(?:You|SleepyCode) · #\d+$/.test(nameOf(x)||''))
  };
}
function number(entry){return Number(nameOf(entry).match(/#(\d+)$/)?.[1]);}

test('private history is opt-in and Unicode search pages only when asked',async()=>{
  await withFixture(async f=>{
    const w=await f.start();
    assert.equal(w.state().auth.status,'signedIn');
    assert.deepEqual(f.stored,[],'ordinary unopened history does not start native scans');
    const baseline=f.scopeWatchers;
    assert.equal(baseline,1,'a signed-in view has one lightweight workspace identity observer, not a file watcher');
    assert.strictEqual(await f.c.switchThread(f.a.id),true);
    await until(()=>w.state().threadId===f.a.id,'explicit switch before history');
    assert.equal(f.historyCalls().length,0,'switch restores the bounded active chat, not its older history');
    assert(!appears(f.boundedState(),PRIVATE_OLD));
    assert(!appears(f.boundedState(),PRIVATE_OTHER));
    await f.clearObservations();

    // From the webview action, dismiss the first result page; no auto-page,
    // even when the current page has no matches and older history exists.
    f.menuMode='search';
    f.pickInner=items=>{
      const {more,results}=parts(items);
      assert.equal(f.previews.length,0);
      assert.equal(results.length,0);
      assert(more,'bounded empty page offers an explicit continuation');
      return undefined;
    };
    w.send({type:'threadHistory',threadId:f.a.id});
    await until(()=>f.historyCalls().some(x=>x.op==='search'&&x.result),'first exact native scan');
    await until(()=>f.menus.length===2&&!w.state().historyBusy,'return after dismiss');
    assert.equal(f.inputs.length,1);
    assert.equal(f.inputs[0].options.title,SEARCH_TITLE);
    assert.equal(f.historyCalls().filter(x=>x.op==='search').length,1,'no implicit scan of older pages');
    assert.equal(f.previews.length,0);
    assert.equal(f.menus[0].items.some(x=>x.action==='search'),true);
    assert.equal(f.menus[0].items.some(x=>x.action==='export'),true);

    const scopes=[];
    f.pickInner=items=>{
      const p=parts(items);scopes.push(p.results.map(number));
      assert(p.results.length<=OLD_LIMIT,'one QuickPick page must have at most eight hits');
      assert.equal(f.scopeWatchers,baseline+1,'only the active search adds a second workspace-scope observer');
      for(const row of p.results){
        assert(Buffer.byteLength(row.description||'')<=256+4,'match descriptions are bounded');
        assert(!JSON.stringify(row).includes(PRIVATE_OTHER),'never search adjacent same-title thread');
      }
      assert.equal(f.previews.length,0,'a full entry is only read after selection');
      const first=p.results.find(x=>number(x)===1);
      if(first)return first;
      assert(p.more,'older literal results remain reachable');
      return p.more;
    };
    const n=f.historyCalls().length;
    await f.c.historyAction('search',f.a.id);
    assert(scopes.some(x=>x.length===OLD_LIMIT),'eight-hit cap reached');
    assert(scopes.some(x=>x.length<OLD_LIMIT&&x.includes(1)),'older literal target reached on a later page');
    const scans=f.historyCalls().slice(n).filter(x=>x.op==='search');
    assert.equal(scans.length,scopes.length);
    assert(scans.length>=2);
    const hitIds=scopes.flat();
    assert.equal(new Set(hitIds).size,hitIds.length,'manual continuation cannot repeat searched hits');
    assert.deepEqual([...hitIds].sort((a,b)=>a-b),Array.from({length:12},(_,i)=>i+1),'only literal matches, not the wildcard-looking distractor, in all pages');
    for(const scan of scans){
      assert.equal(scan.fields.id,f.a.id);
      assert.equal(typeof scan.signal?.addEventListener,'function');
      assert.equal(scan.fields.query,QUERY);
      assert(scan.result.hits.length<=OLD_LIMIT);
      assert(scan.result.hits.every(h=>Buffer.byteLength(h.excerpt)<=256));
      assert(scan.result.examined<=SCAN_LIMIT);
    }
    assert.equal(scans[0].result.examined,SCAN_LIMIT,'the first sparse window really reaches the examined-record bound');
    assert.equal(scans.reduce((n,x)=>n+x.result.examined,0),f.a.count);
    const entry=f.historyCalls().filter(x=>x.op==='entry');
    assert.equal(entry.length,1);
    assert.equal(entry[0].fields.id,f.a.id);
    assert.equal(entry[0].fields.seq,1);
    assert.equal(f.previews.length,1);assert.equal(f.previews[0].text,formatRow('user',0));
    assert(!f.previews[0].doc.uri.toString().includes(QUERY));
    assert(!f.previews[0].doc.uri.toString().includes(f.place));
    assert.equal(f.previews[0].doc.languageId,'plaintext');
    f.closePreview(f.previews[0].doc);
    assert.equal(f.previews[0].doc.getText(),'','closing the read-only view empties its text provider');
    assert.equal(f.scopeWatchers,baseline,'finishing the operation removes its observer, not the live view identity guard');
    assert(!appears(f.boundedState(),PRIVATE_OLD));
    assert(!appears(f.boundedState(),PRIVATE_OTHER));
    assert(!appearSearchOps(f.boundedState()),'no search query or older content in the sidebar');
    f.expectLocalOnly();
    await f.checkPrompt();
  },{pairs:DEEP_PAIRS});
});

function appearSearchOps(sidebar){return appears(sidebar,QUERY)||appears(sidebar,OLD_NAME);}

test('explicit export writes ordered JSONL for only the current named thread',async()=>{
  await withFixture(async f=>{
    const w=await f.start(f.a.id);
    assert.equal(w.state().auth.status,'signedIn');
    await f.clearObservations();
    f.menuMode='export';
    const save=deferred(),consent=deferred();
    f.onSave=()=>save.promise; f.onPrompt=()=>consent.promise;
    w.send({type:'threadHistory',threadId:f.a.id});
    await until(()=>f.saves.length===1,'native Save As opened');
    assert.equal(f.saves[0].title,'Export local transcript');
    assert.deepEqual(Object.values(f.saves[0].filters).flat(),['jsonl']);
    assert.equal(f.historyCalls().filter(x=>/^export/i.test(x.op)).length,0,'no transcript read while choosing a file');
    await missing(f.outputs.valid);
    assert.equal(f.progress.length,0);
    save.resolve(uri(f.outputs.valid));
    await until(()=>f.dialogs.some(x=>x.some(y=>titleOf(y)===DESTINATION_CONFIRM)),'separate affirmative export prompt');
    const confirm=f.dialogs.find(x=>x.some(y=>titleOf(y)===DESTINATION_CONFIRM));
    assert(confirm.some(a=>a?.modal===true),'file creation needs the affirmative decision independently of Save As');
    assert(appears(JSON.stringify(confirm),path.basename(f.outputs.valid)),'confirm the chosen destination');
    assert(appears(JSON.stringify(confirm),TITLE),'confirm the current named thread');
    assert.equal(f.historyCalls().filter(x=>/^export/i.test(x.op)).length,0);
    await missing(f.outputs.valid);
    consent.resolve(DESTINATION_CONFIRM);
    await until(()=>f.progress.length===1&&!w.state().historyBusy,'known export completed',9000);

    const raw=await temporaryFile(f.outputs.valid);
    assert(raw.endsWith('\n'),'valid JSON Lines output');
    const rows=raw.trimEnd().split('\n').map(x=>JSON.parse(x));
    assert.deepEqual(rows[0],{type:'sleepycode.named-thread',version:1,thread:f.a});
    assert.deepEqual(rows.slice(1),f.fixtureRows.map(m=>({type:'message',...m})));
    const fileStat=await fs.stat(f.outputs.valid);
    assert(fileStat.isFile());
    if(process.platform!=='win32')assert.equal(fileStat.mode&0o777,0o600,'new local export private by default');
    assert(!appears(raw,PRIVATE_OTHER),'another same-name thread is not exported');
    assert(!appears(raw,f.storage),'no private storage paths exported');
    assert.deepEqual(await fs.readdir(path.dirname(f.outputs.valid)),['chosen-thread.jsonl','existing.jsonl'],'no stray staging files');
    const pages=f.stored.filter(x=>x.op==='export_page');
    assert.ok(pages.length>1,'export must actually page large histories');
    for(const p of pages){
      assert.equal(p.fields.id,f.a.id);
      assert.equal(typeof p.signal?.addEventListener,'function');
      assert.equal(p.fields.revision,f.a.revision);
      assert(p.wire<=72*1024,'export frames remain bounded');
      assert(!appears(JSON.stringify(p.fields),f.outputs.valid),'do not send a user file path into the native history reader');
    }
    assert(f.stored.some(x=>x.op==='check'&&x.fields.id===f.a.id&&x.fields.revision===f.a.revision),'verify pinned source revision before publishing');
    assert.equal(w.state().threadId,f.a.id);
    assert.equal(w.state().threadName,TITLE);
    assert(!appears(f.boundedState(),PRIVATE_OLD));
    assert(!appears(f.boundedState(),PRIVATE_OTHER));
    assert.equal(f.previews.length,0,'export is not automatically opened');
    f.expectLocalOnly();
    await f.checkPrompt();
  },{pairs:DEEP_PAIRS});
});

test('cancel, mismatched thread, existing destination, outside and untrusted scope do not write or read a transcript',async()=>{
  await withFixture(async f=>{
    await f.start(f.a.id);const w=f.w;
    await f.clearObservations();
    w.send({type:'threadHistory',threadId:f.b.id});await wait(18);
    await f.c.historyAction('search',f.b.id);
    await f.c.historyAction('export',f.b.id);
    assert.deepEqual(f.menus,[]);
    assert.deepEqual(f.saves,[]);
    assert.deepEqual(f.inputs,[]);
    assert.deepEqual(f.historyCalls(),[]);

    f.sdk.workspace.isTrusted=false;
    await f.c.historyAction('search',f.a.id);
    await f.c.historyAction('export',f.a.id);
    assert.deepEqual(f.saves,[]);
    assert.deepEqual(f.inputs,[]);
    assert.deepEqual(f.historyCalls(),[]);
    f.sdk.workspace.isTrusted=true;
    f.exportPath=undefined;
    await f.c.historyAction('export',f.a.id);
    assert.equal(f.saves.length,1);
    assert.deepEqual(f.progress,[]);
    assert.deepEqual(f.historyCalls(),[]);
    f.exportPath=f.outputs.cancelled;f.confirmExport=false;
    await f.c.historyAction('export',f.a.id);
    assert(f.dialogs.some(x=>x.some(y=>titleOf(y)===DESTINATION_CONFIRM)));
    await missing(f.outputs.cancelled);
    assert.deepEqual(f.progress,[]);
    assert.deepEqual(f.historyCalls(),[]);
    f.confirmExport=true;
    for(const dest of [f.outputs.existing,f.outputs.foreign,f.outputs.badExtension]){
      f.exportPath=dest;
      await f.c.historyAction('export',f.a.id);
      assert(!f.historyCalls().some(c=>c.op==='export_page'));
    }
    await missing(f.outputs.foreign);
    await missing(f.outputs.badExtension);
    assert.equal(await temporaryFile(f.outputs.existing),'original synthetic destination bytes\n');
    f.expectLocalOnly();
  });
});

test('revoked workspace scope and a destination that appears late both leave files untouched',async()=>{
  await withFixture(async f=>{
    await f.start(f.a.id);
    await f.clearObservations();
    f.exportPath=f.outputs.stale; const pending=deferred();f.onPrompt=()=>pending.promise;
    const task=f.c.historyAction('export',f.a.id);
    await until(()=>f.dialogs.some(v=>v.some(x=>titleOf(x)===DESTINATION_CONFIRM)),'waiting for export consent');
    f.changeWorkspace(f.outside);
    pending.resolve(DESTINATION_CONFIRM);
    await task;
    await missing(f.outputs.stale);
    assert(!f.historyCalls().some(x=>x.op==='export_page'),'scope change before approval keeps message pages unread');
  });
  await withFixture(async f=>{
    await f.start(f.a.id);
    await f.clearObservations();
    f.exportPath=f.outputs.pathRace;
    f.onPrompt=async()=>{
      await fs.writeFile(f.outputs.pathRace,'a different synthetic writer won the path\n',{flag:'wx'});
      return DESTINATION_CONFIRM;
    };
    await f.c.historyAction('export',f.a.id);
    assert.equal(await temporaryFile(f.outputs.pathRace),'a different synthetic writer won the path\n');
    assert(!f.historyCalls().some(x=>x.op==='export_page'));
  });
});

test('a thread revision change between export pages leaves no partial published transcript',async()=>{
  await withFixture(async f=>{
    await f.start(f.a.id);
    await f.clearObservations();
    let modified=false;
    f.onStorage=async event=>{
      if(event.op!=='export_page'||modified)return;
      modified=true;
      await f.c.book().call('complete',{id:f.a.id,revision:f.a.revision,user:'Generated sibling-window turn.',assistant:'A synthetic concurrent completion.'});
    };
    await f.c.historyAction('export',f.a.id);
    assert(modified,'exercise a true native history revision change');
    await missing(f.outputs.valid);
    assert.deepEqual(await fs.readdir(path.dirname(f.outputs.valid)),['existing.jsonl'],'cancellation deletes any private staging file');
    const actual=await f.c.book().call('load',{id:f.a.id});
    assert.equal(actual.thread.count,f.a.count+2);
    assert.equal(actual.thread.revision,f.a.revision+1);
  },{pairs:DEEP_PAIRS});
});

test('an active private namespace owns the named history even with identical display names',async()=>{
  await withFixture(async f=>{
    const w=await f.start(f.a.id);
    assert.equal(w.state().auth.status,'signedIn');
    const firstLabel=w.state().auth.label;
    f.pickInner=items=>parts(items).results[0];
    await f.c.historyAction('search',f.a.id);
    assert.equal(f.previews.length,1);
    assert(f.previews[0].text.includes(OLD_NAME));
    w.close();f.c.dispose();

    f.setPrincipal(firstLabel,SCOPE_B);
    const second=await f.start(undefined,true);
    assert.equal(second.state().auth.label,firstLabel);
    assert.equal(second.state().threadId,0);
    assert.deepEqual(second.state().entries,[]);
    await f.clearObservations();
    await f.c.historyAction('search',f.a.id);
    await f.c.historyAction('export',f.a.id);
    assert.equal(f.previews.length,1,'same account label must not expose the previous scope');
    assert.deepEqual(f.historyCalls(),[]);
    assert(f.stored.every(x=>x.root!==vaultPath(f.storage,SCOPE_A)));
    assert.equal(f.credentialTouches,0);
  });
});
function vaultPath(root,id){return path.join(root,'sleepycoderust-private-v1',id);}

test('cancelled pagination and cancelled export never read another history page',async()=>{
  await withFixture(async f=>{
    await f.start(f.a.id);
    await f.clearObservations();
    f.input=undefined;
    await f.c.historyAction('search',f.a.id);
    assert.deepEqual(f.historyCalls(),[],'dismissing the search box reads no records');
    f.input=()=>'배'.repeat(100);
    await f.c.historyAction('search',f.a.id);
    assert.deepEqual(f.historyCalls(),[],'over-limit local search text never reaches native storage');
    const pending=deferred();
    f.input=QUERY;f.pickInner=()=>pending.promise;
    const operation=f.c.historyAction('search',f.a.id);
    await until(()=>f.menus.length===1,'one ordered QuickPick page is waiting');
    const older=parts(f.menus[0].items).more;
    assert(older);
    f.w.close();
    await operation;
    pending.resolve(older);
    await wait(18);
    assert.equal(f.historyCalls().filter(r=>r.op==='search').length,1);
    assert.equal(f.historyCalls().filter(r=>r.op==='entry').length,0);
    assert.equal(f.previews.length,0);
    assert.equal(f.scopeWatchers,0,'closing the view removes both search and view identity observers');

    const priorCalls=f.stored.length;
    f.changeWorkspace(f.outside);
    await wait(20);
    assert.equal(f.stored.length,priorCalls,'a closed renderer performs no background read on workspace change');
    f.changeWorkspace(f.place);
    const reopened=await f.reattach();
    assert.equal(f.scopeWatchers,1,'reopening the same private controller rebinds only its view identity observer');
    const epoch=reopened.state().historyEpoch;
    f.changeWorkspace(f.outside);
    await until(()=>reopened.state().historyEpoch>epoch,'open private renderer proactively follows a workspace identity change');
  },{pairs:DEEP_PAIRS});
  await withFixture(async f=>{
    await f.start(f.a.id);
    await f.clearObservations();
    f.onStorage=event=>{if(event.op==='export_page')f.progress[0].s.cancel();};
    await f.c.historyAction('export',f.a.id);
    assert.equal(f.historyCalls().filter(r=>r.op==='export_page').length,1);
    assert.equal(f.progress.length,1);
    assert.equal(f.progress[0].s.cancelled,true);
    await missing(f.outputs.valid);
    assert.deepEqual(await fs.readdir(path.dirname(f.outputs.valid)),['existing.jsonl'],'cancel cleans up the private new stage in the chosen workspace folder');
    assert.equal(f.historyCalls().find(r=>r.op==='export_page').signal?.aborted,true,'export cancellation reaches the real native peer');
  });
});
