'use strict';
const test=require('node:test'),assert=require('node:assert/strict'), { mkdtemp,rm,writeFile,readFile,stat,symlink,readdir,realpath }=require('node:fs/promises');
const os=require('node:os'),path=require('node:path');
const { Store,validated,empty }=require('./store.cjs');
const Module=require('node:module');const original=Module._load;Module._load=function(id,...rest){if(id==='vscode')return {};return original.call(this,id,...rest);};
const { Controller,selectionOf }=require('./extension.cjs');Module._load=original;
const tmp=async()=>mkdtemp(path.join(os.tmpdir(),'sleepycode-synthetic-'));
test('old profile data is not read, scanned, overwritten, or migrated',async()=>{
  const d=await tmp();try{await writeFile(path.join(d,'legacy-secret'),'preserve');const store=new Store(d);assert.deepEqual(await store.read(),empty());
    await store.save({entries:[{role:'user',text:'fictional'}],omitted:3});assert.equal((await store.read()).entries[0].text,'fictional');
    assert.equal(await readFile(path.join(d,'legacy-secret'),'utf8'),'preserve');assert.deepEqual((await readdir(d)).sort(),['legacy-secret','rust-conversation-v1.json']);}
  finally{await rm(d,{recursive:true,force:true});}
});
test('snapshots reject unknown roles, oversize encoded text and byte limits',()=>{
  assert(!validated({entries:[{role:'system',text:'x'}]}));assert(!validated({entries:[{role:'user',text:'ব'.repeat(6000)}]}));
  assert(!validated({entries:[{role:'user',text:'\u0001'.repeat(14500)}]}));assert(!validated({entries:Array(33).fill({role:'user',text:'x'})}));
});
test('persisting multiple snapshots keeps latest and ignores symlinks/oversize on restore',async()=>{
  const d=await tmp();try{const store=new Store(d);const state=i=>({entries:[{role:'assistant',text:String(i)}],omitted:0});
    await Promise.all(Array.from({length:20},(_,i)=>store.save(state(i))));assert.equal((await store.read()).entries[0].text,'19');
    await writeFile(store.name,Buffer.alloc(80*1024));assert.deepEqual(await store.read(),empty());
    if(process.platform!=='win32'){const target=path.join(d,'private');await writeFile(target,JSON.stringify(state('must not read')));await rm(store.name);await symlink(target,store.name);assert.deepEqual(await store.read(),empty());await store.save(state(22));assert.equal(JSON.parse(await readFile(target,'utf8')).entries[0].text,'must not read');assert((await stat(store.name)).isFile());}}
  finally{await rm(d,{recursive:true,force:true});}
});
function fixture(){
  const doc={uri:{scheme:'file',path:'/fictional/src/tiny.js'},version:1,isClosed:false,offsetAt:p=>p,getText:r=>'source'.slice(r.start,r.end)};
  const ed={document:doc,selection:{isEmpty:false,start:0,end:6}};let applied=0,confirmation;
  const v={Range:class{constructor(start,end){this.start=start;this.end=end;}},Uri:{parse:s=>({toString:()=>s})},workspace:{isTrusted:true,getWorkspaceFolder:()=>({}),getConfiguration:()=>({get:()=>false})},commands:{executeCommand:async()=>true},window:{activeTextEditor:ed,showInformationMessage:async()=>confirmation?.(),showTextDocument:async()=>ed}};
  ed.edit=async fn=>{fn({replace:(r,t)=>{applied++;assert.equal(t,'new');}});return true;};
  return{v,doc,ed,applied:()=>applied,choose:fn=>{confirmation=fn;},ctx:{secrets:{get:async()=>{throw Error('unexpected');}},globalState:{get:()=>''}}};
}
test('selections require a trusted open workspace/code-file range; no full file reads',()=>{
  const f=fixture();assert.equal(selectionOf(f.v).text,'source');for (const s of ['sleepycode-legacy-readonly','sleepycode-edit-preview','untitled','https']){f.doc.uri.scheme=s;assert.equal(selectionOf(f.v),null);}f.doc.uri.scheme='file';
  for(const n of ['/x/.env','/x/id_rsa','/x/foo.pem','/x/.ssh/sample.js']){f.doc.uri.path=n;assert.equal(selectionOf(f.v),null);}
  f.doc.uri.path='/fictional/safe.js';f.ed.selection.end=17000;f.doc.getText=()=>{throw Error('must reject before reading');};assert.equal(selectionOf(f.v),null);
  f.ed.selection.end=6;f.v.workspace.isTrusted=false;assert.equal(selectionOf(f.v),null);
});
test('selected editing needs same revision, current proposal ID, explicit approval and supports one editor undo',async()=>{
  const f=fixture(),binding={},h=new Controller(f.ctx,f.v,{account:{snapshot:()=>({status:'signedIn',model:'test'}),binding:()=>binding,dispose(){}}});h.account();h.syncPrivacy();const proposal=()=>{h.proposal={id:'example',selection:selectionOf(f.v),text:'new'};};
  proposal();f.choose(()=> 'Apply edit');await h.apply('old');assert.equal(f.applied(),0);
  f.choose(()=> undefined);await h.apply('example');assert.equal(f.applied(),0);
  f.choose(()=> 'Discard');await h.apply('example');assert.equal(f.applied(),0);assert.equal(h.proposal,null);
  f.choose(()=> 'Apply edit');await h.apply('example');assert.equal(f.applied(),0);proposal();
  f.choose(()=>{f.doc.version++;return 'Apply edit';});await h.apply('example');assert.equal(f.applied(),0);
  proposal();f.choose(()=> 'Apply edit');await h.apply('example');assert.equal(f.applied(),1);assert.equal(h.previewTexts.size,0);h.dispose();
});
test('view-scoped shortcut chords forward only known actions to a visible chat view',async()=>{
  const writes=[],view={visible:true,webview:{postMessage:async m=>{writes.push(m);return true;}}};
  const h=new Controller({secrets:{get:async()=>{throw Error('unexpected');}},globalState:{get:()=>''}},{},{});
  h.view=view;
  h.shortcut('stop');h.shortcut('bogus');h.shortcut('');h.shortcut(null);
  h.view.visible=false;for(const a of ['clearComposer','newLine','copyLast','shortcuts'])h.shortcut(a);
  assert.equal(writes.length,0);
  h.view.visible=true;
  for(const action of ['clearComposer','newLine','copyLast','shortcuts']){
    h.shortcut(action);
    assert.deepEqual(writes.at(-1),{type:'shortcut',action,historyViewId:h.historyViewId,historyEpoch:h.historyEpoch});
  }
  assert.equal(writes.length,4);
  h.dispose();h.shortcut('copyLast');assert.equal(writes.length,4);
});
test('Clear Composer empties the unsent draft, selection and reviewed files without touching the transcript',async()=>{
  const writes=[],view={visible:true,webview:{postMessage:async m=>{writes.push(m);return true;}}};
  const h=new Controller({secrets:{get:async()=>{throw Error('unexpected');}},globalState:{get:()=>''}},{},{});
  h.syncPrivacy=()=>false;h.historyMode='private';h.view=view;
  h.draft='unsent text';h.selection={label:'tiny.js · 6 bytes'};
  let cleared=0;h.fileRefs={invalidate(){},summary:()=>null,clear(){cleared++;}};
  h.base={entries:[{role:'user',text:'transcript stays'}],omitted:0,busy:false};
  h.clearComposer();
  assert.equal(h.draft,'');assert.equal(h.selection,null);assert.equal(cleared,1);assert.equal(h.notice,'Composer cleared.');
  assert.equal(h.base.entries[0].text,'transcript stays');
  const state=writes.at(-1);
  assert.equal(state.type,'state');assert.equal(state.draftCleared,undefined);assert.equal(state.draft,'');
  assert.equal(state.draftContext,'');assert.equal(state.fileContext,null);assert.equal(state.entries[0].text,'transcript stays');
  h.dispose();
});
test('New Conversation prompts for a name and creates a named thread beside the prior one, never Clear',async()=>{
  const d=await realpath(await mkdtemp(path.join(os.tmpdir(),'sleepycode-shortcut-')));
  try{
    const scopeId='0f8fad5b-d9cb-469f-a165-70867728950e',binding={},ops=[],writes=[],updates=[];
    let asked=null,given='Fixture thread';
    const book={async call(op,fields){ops.push(op);if(op==='create')return{ok:true,thread:{id:41,name:fields.name,revision:0,count:0},state:{entries:[],omitted:0}};throw Error('unexpected '+op);},dispose(){}};
    const account={ready:async()=>{},historyScope:()=>scopeId,binding:()=>binding,snapshot:()=>({status:'signedIn',model:'fixture-model',method:'account'}),credentials:async()=>{throw Error('unexpected');},dispose(){}};
    const view={visible:true,webview:{postMessage:async m=>{writes.push(m);return true;}}};
    const ctx={storageUri:{scheme:'file',fsPath:d},workspaceState:{get:()=>0,update:async(k,v)=>{updates.push([k,v]);}},secrets:{get:async()=>{throw Error('unexpected');}}};
    const v={env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',toString:()=>'file:///fictional/project'}}]},window:{showInputBox:async opts=>{asked=opts;return given;},showWarningMessage:async()=>undefined}};
    const h=new Controller(ctx,v,{account,threadBookFactory:()=>book});
    h.view=view;h.checkDraft=async()=>false;

    given=undefined;await h.newConversation();
    assert.equal(asked.title,'New local thread');assert.deepEqual(ops,[]);assert.equal(h.named,undefined);

    given='Fixture thread';await h.newConversation();
    assert.deepEqual(ops,['create']);assert.equal(h.named.id,41);assert.equal(h.named.name,'Fixture thread');
    assert.equal(updates.at(-1)[0],'sleepycoderust.private.activeThread.v1.'+scopeId);assert.equal(updates.at(-1)[1],41);
    const state=writes.at(-1);
    assert.equal(state.type,'state');assert.equal(state.threadId,41);assert.equal(state.threadName,'Fixture thread');
    assert.equal(state.draftCleared,true);
    h.dispose();

    const denied=new Controller(ctx,{env:{},workspace:{isTrusted:false},window:{showInputBox:async()=>{throw Error('must not prompt');}}},{account:{...account,snapshot:()=>({status:'signedOut'}),credentials:async()=>{throw Error('unexpected');}}});
    denied.view=view;await denied.newConversation();
    assert.match(denied.notice,/Sign in to SleepyAI/);denied.dispose();
  }finally{await rm(d,{recursive:true,force:true});}
});