'use strict';
const test=require('node:test'),assert=require('node:assert/strict'), { mkdtemp,rm,writeFile,readFile,stat,symlink,readdir }=require('node:fs/promises');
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
