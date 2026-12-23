'use strict';
// Real Controller, file guards, proposal review and native Rust chat. Only
// disposable fixture files and fixed synthetic VS Code/model/account objects.
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');

const root = path.resolve(__dirname,'../..');
const bin = path.resolve(process.env.SLEEPYCODE_TEST_BINARY ||
  path.join(root,'rewrite/core/target/release',process.platform === 'win32' ? 'sleepycore.exe' : 'sleepycore'));
const load = Module._load;
let Controller;
try {
  Module._load = function (name,...args) {return name === 'vscode' ? {} : load.call(this,name,...args);};
  ({Controller} = require('../host/extension.cjs'));
} finally {Module._load=load;}
const bridge = require('../host/bridge.cjs');
const {PrivateSpace} = require('../host/private-space.cjs');
const fixtureRead = fs.readFile;
const fetchWas = globalThis.fetch, accountWas = bridge.account, inferWas = bridge.inference;
const networkForbidden = () => assert.fail('A real service, account or browser is outside this test.');
globalThis.fetch = bridge.account = bridge.inference = networkForbidden;
after(() => {globalThis.fetch=fetchWas; bridge.account=accountWas; bridge.inference=inferWas;});

const VAULT_A = 'da000000-aaaa-4bbb-8ccc-000000000001';
const VAULT_B = 'db000000-aaaa-4bbb-9ccc-000000000002';
const RECENT = 'rust-conversation-v1.json';
const OLD_MARKER = 'sleepycoderust.activeThread.v1';
const OLD_THREAD = 79;
const LEGACY = 'FICTIONAL_SHARED_EDIT_CHAT';
const ORIGINAL_A = 'export const alphaQaPrior = "বাংলা";\n';
const ORIGINAL_B = 'export const betaQaPrior = 20;\n';
const NEW_A = 'export const alphaQaApproved = "পরীক্ষা";\n';
const NEW_B = 'export const betaQaApproved = 21;\n';
const MANUAL = 'export const manuallyChangedAfterDiffQa = 93;\n';
const SCHEMA = 'sleepycode.file-edits.v1';
const JSON_EDITS = JSON.stringify({schema:SCHEMA,edits:[
  {file:1,replacement:NEW_A},
  {file:2,replacement:NEW_B}
]});
const BASE = 'https://www.sleepyai.org/api/v1';
const MODEL = 'fixture/editor';
const TOKEN = 'synthetic_once_reviewed_edits_account';
const FILE_REVIEW = 'sleepycoderust-attachment-review';
const DIFF_REVIEW = 'sleepycoderust-edit-review';
const PROPOSE = 'Request edit proposals';
const ATTACH = 'Attach these files';
const CONTINUE = 'Continue to confirmation';
const APPLY = 'Apply this file';
const DISCARD = 'Discard';
const PROMPT = 'Suggest one simple change to each of these synthetic files.';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fixtureNil = '00000000-1111-4222-8333-444444444444';
const isTitle = (x,text) => typeof x === 'string' ? x===text : x?.title===text;
const contains = (s,value) => s.includes(value) || s.includes(JSON.stringify(value).slice(1,-1));

async function until(fn,name,ms=4500) {
  const end=performance.now()+ms;
  while(!fn()) {
    if(performance.now()>end)throw Error('Timed out: '+name);
    await wait(5);
  }
}
function deferred() {
  let resolve;const promise=new Promise(fn=>{resolve=fn;});
  return {resolve,promise};
}
function events() {
  const subs=new Set();
  return {event(fn){subs.add(fn);return{dispose(){subs.delete(fn);}};},
    fire(value){for(const fn of subs)fn(value);},dispose(){subs.clear();}};
}
function file(p) {
  return {scheme:'file',fsPath:p,path:p,authority:'',query:'',fragment:'',toString:()=>pathToFileURL(p).href};
}
function virtual(arg) {
  const v=typeof arg==='string'?new URL(arg):arg;
  const scheme=v.scheme||v.protocol.slice(0,-1),p=v.path||v.pathname||'/';
  const authority=v.authority||v.host||'',query=v.query||v.search?.slice(1)||'',fragment=v.fragment||v.hash?.slice(1)||'';
  return {scheme,path:p,fsPath:p,authority,query,fragment,
    toString:()=>scheme+':'+(authority?'//'+authority:'')+p+(query?'?'+query:'')+(fragment?'#'+fragment:'')};
}
class Position {
  constructor(line,character){this.line=line;this.character=character;}
  isEqual(other){return this.line===other?.line&&this.character===other?.character;}
  translate(line=0,character=0){return new Position(this.line+line,this.character+character);}
}
class Range {
  constructor(a,b,c,d){
    this.start=typeof a==='number'?new Position(a,b):a;
    this.end=typeof a==='number'?new Position(c,d):b;
  }
  get isEmpty(){return this.start.isEqual(this.end);}
}
class TabInputText {constructor(uri){this.uri=uri;}}
class TabInputTextDiff {constructor(original,modified){this.original=original;this.modified=modified;}}
function fakeDoc(uri,data) {
  const body=()=>typeof data==='function'?data():data;
  return {
    uri,isDirty:false,isClosed:false,eol:1,languageId:'plaintext',version:1,
    setBody(text,dirty){data=text;this.isDirty=dirty;this.version++;},
    get lineCount(){return body().split('\n').length;},
    getText(r){return r?body().slice(this.offsetAt(r.start),this.offsetAt(r.end)):body();},
    positionAt(offset){
      const left=body().slice(0,offset).split('\n');
      return new Position(left.length-1,left.at(-1).length);
    },
    offsetAt(p){
      const lines=body().split('\n');
      return lines.slice(0,p.line).reduce((a,s)=>a+s.length+1,0)+p.character;
    },
    lineAt(i){const text=body().split('\n')[i];return {text,range:new Range(i,0,i,text.length)};},
    async save(){assert.fail('Extension must not save synthetic editor documents.');}
  };
}
function makeView() {
  let receive,disposal,visibility;
  const frames=[];
  const state=()=>frames.findLast(p=>p.type==='state');
  const view={
    visible:true,
    onDidDispose(fn){disposal=fn;return{dispose(){}};},
    onDidChangeVisibility(fn){visibility=fn;return{dispose(){}};},
    webview:{
      cspSource:'https://editor.fixture.invalid',
      asWebviewUri:u=>({toString:()=>'https://editor.fixture.invalid/'+path.basename(u.fsPath)}),
      onDidReceiveMessage(fn){receive=fn;return{dispose(){}};},
      postMessage(m){
        frames.push(structuredClone(m));
        if(m.type==='captureDraft')queueMicrotask(()=>{
          const live=state();
          if(view.visible&&m.historyViewId===live?.historyViewId&&m.historyEpoch===live?.historyEpoch&&m.threadId===live?.threadId)
            receive?.({type:'draftSnapshot',nonce:m.nonce,threadId:m.threadId,historyViewId:live.historyViewId,historyEpoch:live.historyEpoch,text:''});
        });
        return Promise.resolve(true);
      }
    }
  };
  return {view,frames,state,send(m,stamp=state()){
    assert(receive);
    receive({threadId:stamp?.threadId??0,historyViewId:stamp?.historyViewId,historyEpoch:stamp?.historyEpoch,...m});
  },
    hide(){view.visible=false;visibility?.();},close(){disposal?.();}};
}

async function withFixture(run) {
  const temp=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'sleepy-edit-qa-'));
  const project=path.join(temp,'workspace'),storage=path.join(temp,'storage');
  const vaults=[new PrivateSpace(storage,VAULT_A),new PrivateSpace(storage,VAULT_B)];
  const oldPath=path.join(storage,RECENT), oldAccess=[], undoProbe=[];
  const oldRecord=JSON.stringify({entries:[{role:'user',text:LEGACY}],omitted:0,busy:false});
  const paths={alpha:path.join(project,'alpha.ts'),beta:path.join(project,'beta.ts'),other:path.join(project,'other.ts')};
  await Promise.all([fs.mkdir(project,{recursive:true}),fs.mkdir(storage,{mode:0o700})]);
  await fs.writeFile(oldPath,oldRecord,{mode:0o600});
  await Promise.all([fs.writeFile(paths.alpha,ORIGINAL_A),fs.writeFile(paths.beta,ORIGINAL_B),fs.writeFile(paths.other,'// Unrelated synthetic file.\n')]);
  const docs=new Map(Object.entries(paths).map(([k,p])=>{
    const text=k==='alpha'?ORIGINAL_A:k==='beta'?ORIGINAL_B:'// Unrelated synthetic file.\n';
    return [file(p).toString(),fakeDoc(file(p),text)];
  }));
  const backing=Object.fromEntries(Object.keys(paths).map(k=>[k,docs.get(file(paths[k]).toString())]));
  const providers=new Map(),memento=new Map(),views=[],workers=[];
  const pickers=[],consents=[],previews=[],diffs=[],openedEditors=[],editorChanges=[],upstream=[],requests=[],menus=[],closed=[],attempts=[];
  const sourceEvent=events(),tabsEvent=events(),tabs=[{input:new TabInputText(file(paths.other))}],unrelated=tabs[0];
  let c, binding={}, scope=VAULT_A, model=MODEL, signed=true, cred=0;
  memento.set(OLD_MARKER,OLD_THREAD);
  const selected=()=>['alpha','beta'].map(k=>file(paths[k]));
  const account={
    async ready(){},snapshot:()=>signed?{status:'signedIn',method:'account',model,label:'Fixture account'}:{status:'signedOut',method:'account'},
    historyScope:()=>signed?scope:undefined,
    binding:()=>signed?binding:undefined,
    async credentials(){assert(signed);cred++;return {apiKey:TOKEN,model};},dispose(){}
  };
  function buff(doc){return {document:doc,selection:{isEmpty:true},async edit(build,opts){
    attempts.push(doc);
    assert.equal(f.sdk.window.activeTextEditor,this,'only the currently focused target editor may receive a replacement');
    const before=doc.getText(), actions=[];
    build({replace:(range,text)=>actions.push({range,text})});
    assert.equal(actions.length,1,'exactly one full-file text replacement');
    const {range,text}=actions[0];
    const start=doc.offsetAt(range.start),end=doc.offsetAt(range.end);
    assert.equal(start,0);assert.equal(end,before.length);
    assert.deepEqual(opts,{undoStopBefore:true,undoStopAfter:true});
    editorChanges.push({doc,before,text,opts});
    doc.setBody(text,true);return true;
  }};}
  const f={
    paths,temp,project,storage,vaults,files:backing,account,tabs,unrelated,closed,pickers,consents,previews,diffs,openedEditors,editorChanges,upstream,requests,menus,attempts,
    autoSave:new Map(),afterOpenTarget:undefined,
    response:JSON_EDITS, resetStreaming:false, picked:selected(), chooserName:'alpha.ts',
    beforeDiff:undefined,beforeFinal:undefined,prepareDecision:undefined,
    get credentials(){return cred;},
    changeModel(){model='fixture/changed-model';},
    changeAccount(){scope=VAULT_B;binding={};c.post();},
    signOut(){signed=false;binding={};c.post();},
    async createView(){
      const w=makeView();views.push(w);c.resolveWebviewView(w.view);w.send({type:'ready'});
      await until(()=>w.state()?.historyMode==='private'&&!!w.state().historyViewId,'fresh private fake sidebar');
      assert(![VAULT_A,VAULT_B].includes(w.state().historyViewId),'renderer receipt is not the grant UUID');
      return w;
    },
    async idle(){
      await until(()=>!c.job&&!c.attaching&&!c.applying&&!c.reviewingEdits&&!c.fileRefs?.operation,'controller leaves its busy state');
      await wait(18);
    },
    async prepare(w,op='prepareFileEdits'){
      const n=pickers.length;
      w.send({type:op,threadId:w.state().threadId});
      await until(()=>pickers.length>n,'new explicit file picker');
      await until(()=>!!w.state().fileContext?.id,'new reviewed scope visible in state');
      await f.idle(); return w.state().fileContext;
    },
    async propose(w){
      const ref=await f.prepare(w);
      assert.equal(ref.intent,'proposeEdits');
      w.send({type:'send',text:PROMPT,fileId:ref.id,threadId:w.state().threadId});
      await until(()=>!!w.state().fileProposal?.id&&!w.state().busy,'native accepted proposal',7000);
      return w.state().fileProposal;
    },
    async stored(){
      const parts=[];
      for(const vault of vaults) {
        try { parts.push(await fixtureRead(path.join(vault.path,RECENT),'utf8')); }
        catch(e) { if(e.code!=='ENOENT')throw e; }
      }
      return parts.join('\n');
    },
    async noPrivateProposal(w){
      await c.store?.running;
      const state=JSON.stringify(w.frames), disk=await f.stored();
      for(const marker of [VAULT_A,VAULT_B,LEGACY])assert(!state.includes(marker),'grant or old shared chat reached sidebar state');
      assert(!JSON.stringify(upstream).includes(LEGACY),'old shared chat reached the model');
      assert.deepEqual(oldAccess,[],'Controller never opened or inspected the old shared data file');
      assert.equal(await fixtureRead(oldPath,'utf8'),oldRecord,'old shared file remains untouched');
      assert.equal(memento.get(OLD_MARKER),OLD_THREAD,'old thread marker remains untouched');
      for(const value of [ORIGINAL_A,ORIGINAL_B,NEW_A,NEW_B,SCHEMA,JSON_EDITS,TOKEN,project]){
        assert(!contains(state,value),'raw or partial proposal, source, absolute path or token reached sidebar state');
        assert(!contains(disk,value),'raw proposal, source, absolute path or token reached chat history');
      }
    },
    async noDiskEdit(){
      assert.equal(await fs.readFile(paths.alpha,'utf8'),ORIGINAL_A);
      assert.equal(await fs.readFile(paths.beta,'utf8'),ORIGINAL_B);
    },
    undo(){
      assert.equal(editorChanges.length,1,'Undo should target exactly this isolated editor operation');
      const {doc,before}=editorChanges[0];
      assert.equal(f.sdk.window.activeTextEditor.document,doc);
      doc.setBody(before,false);
    }
  };
  async function prompt(args) {
    consents.push(args);
    if(args.some(x=>isTitle(x,PROPOSE)||isTitle(x,ATTACH))){
      assert(previews.length,'explicit native preview is visible before attaching');
      return f.prepareDecision ?? (args.some(x=>isTitle(x,PROPOSE))?PROPOSE:ATTACH);
    }
    if(args.some(x=>isTitle(x,CONTINUE))){
      assert(diffs.length,'native diff opened before Continue');
      const options=args.find(x=>x&&typeof x==='object'&&Object.hasOwn(x,'modal'));
      assert.notEqual(options?.modal,true,'preapproval confirmation is nonmodal so the diff may be scrolled');
      return f.beforeDiff? f.beforeDiff(args):CONTINUE;
    }
    if(args.some(x=>isTitle(x,APPLY))){
      assert(diffs.length,'open the native diff before the write decision');
      const options=args.find(x=>x&&typeof x==='object'&&Object.hasOwn(x,'modal'));
      assert.equal(options?.modal,true,'the actual write needs a distinct explicit confirmation');
      return f.beforeFinal ? f.beforeFinal(args) : DISCARD;
    }
  }
  const sdk=f.sdk={
    EventEmitter:class{constructor(){Object.assign(this,events());}},
    Position,Range,TabInputText,TabInputTextDiff,EndOfLine:{LF:1,CRLF:2},
    Uri:{file,parse:virtual,from:virtual,joinPath:(u,...bits)=>file(path.join(u.fsPath,...bits))},
    env:{openExternal:networkForbidden},
    languages:{async setTextDocumentLanguage(doc,id){doc.languageId=id;return doc;}},
    workspace:{
      isTrusted:true,workspaceFolders:[{uri:file(project),name:'fixture'}],
      get textDocuments(){return [...docs.values()];},
      getConfiguration:(section,doc)=>({get:(k,d)=>section==='files'&&k==='autoSave' ? f.autoSave.get(doc?.uri?.toString()) || 'off' : d}),
      getWorkspaceFolder(u){
        const r=u?.scheme==='file'&&path.relative(project,u.fsPath);
        return r&&!r.startsWith('..'+path.sep)&&r!=='..'&&!path.isAbsolute(r)?{uri:file(project),name:'fixture'}:undefined;
      },
      onDidCloseTextDocument:sourceEvent.event,
      registerTextDocumentContentProvider(s,p){
        assert([FILE_REVIEW,DIFF_REVIEW,'sleepycode-edit-preview'].includes(s),'only allowed virtual review schemes');
        providers.set(s,p);return{dispose(){providers.delete(s);}};
      },
      async openTextDocument(u){
        if(u?.scheme==='file'){
          const known=docs.get(u.toString());assert(known,'open only a synthetic named file');return known;
        }
        const p=providers.get(u?.scheme);
        assert(p,'preview handled by the expected native document provider');
        return fakeDoc(u,()=>p.provideTextDocumentContent(u));
      },
      async applyEdit(){assert.fail('No bulk workspace edits permitted.');},
      async saveAll(){assert.fail('No save permitted.');}
    },
    window:{
      activeTextEditor:buff(backing.other),
      tabGroups:{
        get all(){return[{tabs}];},onDidChangeTabs:tabsEvent.event,
        async close(t){
          const remove=Array.isArray(t)?t:[t];
          for(const item of remove){
            const i=tabs.indexOf(item);
            assert(i>=0 && item!==unrelated,'only review-owned tabs close');
            tabs.splice(i,1);closed.push(item);
          }
          tabsEvent.fire({closed:remove,opened:[],changed:[]});return true;
        }
      },
      async showOpenDialog(options){pickers.push(options);return f.picked;},
      async showQuickPick(items,options){
        const choices=await items;menus.push({choices,options});
        return choices.find(x=>x?.label===f.chooserName);
      },
      showInformationMessage:(...args)=>prompt(args),
      showWarningMessage:(...args)=>prompt(args),
      showErrorMessage:async(...args)=>{consents.push(args);},
      async showTextDocument(doc,options){
        if(doc.uri.scheme===FILE_REVIEW){
          tabs.push({input:new TabInputText(doc.uri)});
          previews.push({text:doc.getText(),title:doc.uri.path,options});
          return buff(doc);
        }
        assert.equal(doc.uri.scheme,'file','file editor applies only to a real local document');
        assert(docs.has(doc.uri.toString()));
        const ed=buff(doc);this.activeTextEditor=ed;openedEditors.push({doc,options});
        f.afterOpenTarget?.(doc);
        return ed;
      }
    },
    commands:{async executeCommand(cmd,before,after,title,opts){
      assert.equal(cmd,'vscode.diff','no task, terminal or other workspace action');
      assert.equal(before.scheme,DIFF_REVIEW);assert.equal(after.scheme,DIFF_REVIEW);
      assert.notEqual(before.toString(),after.toString());
      const a=await sdk.workspace.openTextDocument(before),b=await sdk.workspace.openTextDocument(after);
      assert.equal(a.languageId,'plaintext');assert.equal(b.languageId,'plaintext');
      const tab={input:new TabInputTextDiff(before,after)};
      tabs.push(tab);diffs.push({before:a.getText(),after:b.getText(),title,opts,tab});
      tabsEvent.fire({closed:[],opened:[tab],changed:[]});
    }}
  };
  const m={get:(k,x)=>memento.has(k)?memento.get(k):x,async update(k,x){if(x===undefined)memento.delete(k);else memento.set(k,x);}};
  const context={extensionUri:file(root),extensionPath:root,storageUri:file(storage),globalState:m,workspaceState:m,
    secrets:{async get(){assert.fail('Use the supplied synthetic account only.');}}};
  for(const op of ['lstat','stat','open','readFile','realpath']) {
    const original=fs[op];
    fs[op]=function(p,...args) {
      if(p===oldPath)oldAccess.push(op);
      return original.call(fs,p,...args);
    };
    undoProbe.push(()=>{fs[op]=original;});
  }
  try {
    c=f.controller=new Controller(context,sdk,{
      bin,account,bridge:{
        Bridge:class extends bridge.Bridge{
          constructor(p){assert.equal(p,bin);super(p);workers.push(this);}
          async request(op,args){const entry={op,args};requests.push(entry);entry.result=await super.request(op,args);return entry.result;}
        },
        async inference(p,payload,signal,partial){
          assert.equal(p,bin);assert(!signal.aborted);
          assert.equal(payload.base_url,BASE);assert.equal(payload.api_key,TOKEN);assert.equal(payload.model,MODEL);
          upstream.push(structuredClone(payload));
          if(!f.resetStreaming&&typeof partial==='function'){partial(f.response.slice(0,75));await wait(8);partial(f.response.slice(75));await wait(8);}
          return f.response;
        }
      }
    });
    await run(f,await f.createView());
  }finally{
    for(const restore of undoProbe)restore();
    for(const w of views)w.close();c?.dispose();for(const b of workers)b.close();
    await c?.store?.running?.catch(()=>{});
    await fs.rm(temp,{recursive:true,force:true});
  }
}

test('read-only attachment and model JSON cannot become an editable proposal',async()=>{
  await withFixture(async(f,w)=>{
    const read=await f.prepare(w,'attachFiles');
    assert.equal(read.intent,'read');
    assert.equal(f.credentials,0);assert.deepEqual(f.upstream,[]);
    w.send({type:'send',fileId:read.id,text:PROMPT,threadId:0});
    await until(()=>f.upstream.length===1&&!w.state().busy,'ordinary read-only context completes',6500);
    assert(!w.state().fileProposal?.id);
    const begin=f.requests.find(x=>x.op==='begin');
    assert.equal(typeof begin.args.read_only_context,'string');
    assert(!Object.hasOwn(begin.args,'edit_files_context'));
    assert(!Object.hasOwn(f.requests.find(x=>x.op==='finish').result,'fileEdits'));
    w.send({type:'reviewFileEdits',id:fixtureNil,threadId:0});
    await f.idle();
    assert.deepEqual(f.diffs,[]);assert.deepEqual(f.editorChanges,[]);
    await f.noDiskEdit();
  });
});

test('fresh proposal consent, two target diffs, one explicit unsaved edit, separate undo and discard',async()=>{
  await withFixture(async(f,w)=>{
    const read=await f.prepare(w,'attachFiles');
    assert.equal(read.intent,'read');
    const approved=await f.prepare(w);
    assert.notEqual(approved.id,read.id,'read-only approval cannot be silently upgraded');
    assert.equal(f.pickers.length,2,'edit mode always uses a new native picker');
    assert.equal(approved.intent,'proposeEdits');
    const preview=f.previews.at(-1);
    for(const value of [ORIGINAL_A,ORIGINAL_B,BASE+'/chat/completions',MODEL,'Mode: Edit proposals only','alpha.ts','beta.ts'])
      assert(preview.text.includes(value),'intent preview omits '+value);
    assert(!preview.text.includes(f.project));
    assert(f.consents.some(a=>a.includes(PROPOSE)));
    assert.deepEqual(f.upstream,[]);assert.equal(f.credentials,0);
    assert.deepEqual(f.editorChanges,[]);assert.deepEqual(f.diffs,[]);
    await f.noDiskEdit();

    w.send({type:'send',fileId:read.id,text:PROMPT,threadId:0});
    await f.idle();assert.deepEqual(f.upstream,[],'stale approval cannot send');
    w.send({type:'send',fileId:approved.id,text:PROMPT,threadId:0});
    await until(()=>!!w.state().fileProposal?.id&&!w.state().busy,'proposal parsed through native child',7000);
    assert.equal(f.upstream.length,1);assert.equal(f.credentials,1);
    const begin=f.requests.find(x=>x.op==='begin');
    assert.equal(begin.args.edit_file_count,2);
    assert(preview.text.endsWith(begin.args.edit_files_context),'the exact file context from the native scope review reached Rust');
    assert(!Object.hasOwn(begin.args,'read_only_context')&&!Object.hasOwn(begin.args,'context'));
    const parsed=f.requests.find(x=>x.op==='finish').result;
    assert.deepEqual(parsed.fileEdits,JSON.parse(JSON_EDITS).edits,'native parser returns only valid target-indexed replacements');
    assert(!contains(parsed.displayReply,SCHEMA),'native history summary contains no structured proposal');
    const messages=JSON.stringify(f.upstream[0].messages);
    assert(contains(messages,ORIGINAL_A)&&contains(messages,ORIGINAL_B));
    assert(!messages.includes(f.project));
    assert(!w.state().fileContext?.id);
    const proposal=w.state().fileProposal;
    assert.match(proposal.id,UUID);assert.equal(proposal.count,2);
    assert.deepEqual(Object.keys(proposal).sort(),['count','id','names']);
    assert.deepEqual([...proposal.names].sort(),['alpha.ts','beta.ts']);
    await f.noPrivateProposal(w);
    assert.deepEqual(f.editorChanges,[]);
    await f.noDiskEdit();

    w.send({type:'reviewFileEdits',id:fixtureNil,threadId:0});
    w.send({type:'reviewFileEdits',id:proposal.id,threadId:32});
    await f.idle();assert.deepEqual(f.diffs,[],'stale ID and wrong thread cannot open a diff');
    const approval=deferred();f.beforeFinal=()=>approval.promise;
    w.send({type:'reviewFileEdits',id:proposal.id,threadId:0});
    await until(()=>f.consents.some(a=>a.includes(APPLY)),'explicit single-file confirmation');
    assert.equal(f.menus.length,1);assert.notEqual(f.menus[0].options?.canPickMany,true);
    assert(f.menus[0].choices.some(x=>x.label==='alpha.ts'));
    assert(f.menus[0].choices.some(x=>x.label==='beta.ts'));
    assert.equal(f.diffs.length,1);
    assert.equal(f.diffs[0].before,ORIGINAL_A);assert.equal(f.diffs[0].after,NEW_A);
    assert.deepEqual(f.editorChanges,[],'preview and first consent do not modify the editor');
    assert.equal(f.files.alpha.getText(),ORIGINAL_A);
    assert.equal(f.files.beta.getText(),ORIGINAL_B);
    await f.noDiskEdit();
    approval.resolve(APPLY);
    await until(()=>f.editorChanges.length===1 && w.state().fileProposal?.count===1,'apply one pending file only');
    assert.equal(f.files.alpha.getText(),NEW_A);
    assert.equal(f.files.alpha.isDirty,true);
    assert.equal(f.files.beta.getText(),ORIGINAL_B,'sibling not written');
    assert.equal(f.sdk.window.activeTextEditor.document,f.files.alpha);
    assert.equal(f.tabs[0],f.unrelated,'previously open unrelated tab not closed');
    await f.noDiskEdit();

    const n=f.menus.length, remaining=w.state().fileProposal;
    assert.notEqual(remaining.id,proposal.id,'stale review buttons cannot acquire rights to the remaining file');
    w.send({type:'reviewFileEdits',id:proposal.id,threadId:0});await f.idle();
    assert.equal(f.diffs.length,1,'previous ID cannot open the second diff');
    f.beforeFinal=()=>DISCARD;
    w.send({type:'reviewFileEdits',id:remaining.id,threadId:0});
    await until(()=>f.diffs.length===2&&!w.state().fileProposal?.id,'discard other file after seeing its diff');
    assert.equal(f.menus.length,n,'single remaining file goes straight to diff');
    assert.equal(f.diffs[1].before,ORIGINAL_B);assert.equal(f.diffs[1].after,NEW_B);
    assert.equal(f.editorChanges.length,1);assert.equal(f.files.beta.getText(),ORIGINAL_B);
    await f.noDiskEdit();
    // Fake undo only consumes the one editor edit with both actual undo-stop
    // flags; here no keyboard or undo in the user's VS Code is used.
    f.undo();
    assert.equal(f.files.alpha.getText(),ORIGINAL_A);
    assert.equal(f.files.beta.getText(),ORIGINAL_B);
    f.response='Follow-up answer from a synthetic provider.';f.resetStreaming=true;
    w.send({type:'send',text:'Give a brief follow-up.',threadId:0});
    await until(()=>f.upstream.length===2&&!w.state().busy,'normal follow-up');
    const second=JSON.stringify(f.upstream[1].messages);
    for(const value of [ORIGINAL_A,ORIGINAL_B,NEW_A,NEW_B,SCHEMA])
      assert(!contains(second,value),'no stale proposal or file data on a later model request');
    await f.noPrivateProposal(w);
    assert((await f.stored()).includes('Follow-up answer from a synthetic provider.'),'ordinary chat persisted inside the private fixture vault');
  });
});

test('cancelling proposal intent and withholding trust do not authorize anything',async()=>{
  await withFixture(async(f,w)=>{
    const trusted=w.state();
    f.sdk.workspace.isTrusted=false;
    w.send({type:'prepareFileEdits',threadId:0},trusted);
    await until(()=>w.state().historyMode==='sessionOnly'&&w.state().historyEpoch>trusted.historyEpoch,'renderer automatically follows trust loss');
    assert.notEqual(w.state().historyViewId,trusted.historyViewId);
    assert.deepEqual(f.pickers,[]);
    const untrusted=w.state();
    f.sdk.workspace.isTrusted=true;
    f.prepareDecision='Cancel';
    // No ready/reset message: the obsolete action is rejected, but its scope
    // check must still give the existing renderer a usable replacement state.
    w.send({type:'prepareFileEdits',threadId:0},untrusted);
    await until(()=>w.state().historyMode==='private'&&w.state().historyEpoch>untrusted.historyEpoch,'renderer automatically follows restored trust');
    assert.notEqual(w.state().historyViewId,untrusted.historyViewId);
    assert.notEqual(w.state().historyViewId,trusted.historyViewId);
    assert.deepEqual(f.pickers,[],'the rejected scope-change action was never replayed');
    w.send({type:'prepareFileEdits',threadId:0},trusted); await f.idle();
    assert.deepEqual(f.pickers,[],'the reclaimed grant never makes its old presentation valid again');
    w.send({type:'prepareFileEdits',threadId:0});
    await until(()=>f.previews.length===1,'explicit scope preview opened');
    await f.idle();assert(!w.state().fileContext?.id);
    assert(!w.state().fileProposal?.id);assert.equal(f.credentials,0);
    assert.deepEqual(f.upstream,[]);assert.deepEqual(f.editorChanges,[]);
    await f.noDiskEdit();
  });
});

test('invalid model target is not a proposal and does not persist the raw reply',async()=>{
  await withFixture(async(f,w)=>{
    f.response=JSON.stringify({schema:SCHEMA,edits:[{file:3,replacement:'const wrongTargetQa = 1;\n'}]});
    const grant=await f.prepare(w);
    w.send({type:'send',fileId:grant.id,text:PROMPT,threadId:0});
    await until(()=>f.upstream.length===1&&!w.state().busy,'reject proposed target outside user-approved set',7000);
    assert(!w.state().fileProposal?.id);
    assert.deepEqual(f.diffs,[]);assert.deepEqual(f.editorChanges,[]);
    await f.noDiskEdit();
    await f.noPrivateProposal(w);
    assert(!contains(await f.stored(),'wrongTargetQa'));
  });
});

for(const [change,act,alphaDisk] of [
  ['saved file changes',async f=>fs.writeFile(f.paths.alpha,MANUAL),MANUAL],
  ['buffer becomes dirty',async f=>f.files.alpha.setBody(MANUAL,true),ORIGINAL_A],
  ['model changes',async f=>f.changeModel(),ORIGINAL_A],
  ['account changes',async f=>f.changeAccount(),ORIGINAL_A],
  ['sign out',async f=>f.signOut(),ORIGINAL_A],
  ['view is hidden',async (_f,w)=>w.hide(),ORIGINAL_A],
  ['workspace trust is lost',async f=>{f.sdk.workspace.isTrusted=false;},ORIGINAL_A]
]){
  test('a pending Apply cannot write if '+change,async()=>{
    await withFixture(async(f,w)=>{
      const proposal=await f.propose(w);
      const approval=deferred();f.beforeFinal=()=>approval.promise;
      w.send({type:'reviewFileEdits',id:proposal.id,threadId:0});
      await until(()=>f.consents.some(a=>a.includes(APPLY)),'confirmation waits before local write');
      await act(f,w);
      approval.resolve(APPLY);
      await f.idle();
      assert.deepEqual(f.attempts,[],'revoked or stale confirmation must not attempt an editor mutation');
      assert.deepEqual(f.editorChanges,[],'revoked or stale confirmation cannot modify any editor buffer');
      assert.equal(await fs.readFile(f.paths.alpha,'utf8'),alphaDisk);
      assert.equal(await fs.readFile(f.paths.beta,'utf8'),ORIGINAL_B);
      assert.equal(f.upstream.length,1,'never issue extra model calls during file review');
      await f.noPrivateProposal(w);
    });
  });
}
test('effective Auto Save blocks target or unrelated dirty editor review without changing settings',async()=>{
  for(const file of ['alpha','other']){
    await withFixture(async(f,w)=>{
      const proposal=await f.propose(w);
      // Only a currently dirty unrelated editor risks Auto Save when focus moves.
      if(file==='other')f.files.other.setBody('// Unsaved synthetic unrelated buffer.\n',true);
      f.autoSave.set(f.files[file].uri.toString(),'onFocusChange');
      f.beforeFinal=()=>assert.fail('An unsafe editor must not get a write confirmation.');
      w.send({type:'reviewFileEdits',id:proposal.id,threadId:0});
      await until(()=>/auto save/i.test(w.state().notice||''),'review safely refused with Auto Save');
      await f.idle();
      assert.deepEqual(f.diffs,[]);
      assert.deepEqual(f.attempts,[]);
      await f.noDiskEdit();
      assert.equal(f.autoSave.get(f.files[file].uri.toString()),'onFocusChange');
    });
  }
});

test('focus leaving the chosen editor before the final check blocks the edit',async()=>{
  await withFixture(async(f,w)=>{
    const p=await f.propose(w);
    const original=f.sdk.window.activeTextEditor;
    f.beforeFinal=()=>APPLY;
    f.afterOpenTarget=()=>queueMicrotask(()=>{f.sdk.window.activeTextEditor=original;});
    w.send({type:'reviewFileEdits',id:p.id,threadId:0});
    await until(()=>f.openedEditors.length===1,'approved target opened before focus changed');
    await f.idle();
    assert.equal(f.sdk.window.activeTextEditor,original);
    assert.deepEqual(f.attempts,[],'must stop before attempting to edit a background editor');
    await f.noDiskEdit();
  });
});
test('real named-thread storage persists only the proposal summary, not proposal JSON or source',async()=>{
  await withFixture(async(f,w)=>{
    assert.equal(await f.controller.switchThread(-1,'Synthetic reviewed-edit thread'),true);
    await until(()=>w.state().threadId>0,'native named thread opened');
    const id=w.state().threadId;
    const p=await f.propose(w);
    assert.equal(p.count,2);
    const stored=await f.controller.book().call('load',{id});
    assert.equal(f.controller.c.workspaceState.get(f.vaults[0].markerKey),id,'the chosen thread marker belongs only to the current vault');
    assert.equal(f.controller.space.path,f.vaults[0].path);
    const entries=stored.state.entries;
    assert.equal(entries.at(0).text,PROMPT);
    assert.match(entries.at(-1).text,/proposed changes to 2 files/i);
    for(const v of [SCHEMA,ORIGINAL_A,ORIGINAL_B,NEW_A,NEW_B])assert(!contains(JSON.stringify(entries),v));
    assert.deepEqual(f.attempts,[]);
    await f.noDiskEdit();
    await f.noPrivateProposal(w);
  });
});
