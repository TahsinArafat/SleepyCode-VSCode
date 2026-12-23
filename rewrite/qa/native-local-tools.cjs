'use strict';
// Tests actual Rust helper processes against disposable files, using the same
// host bridge and bounded snapshot/share-recheck path as Agent. The editor is a
// fixture. No model, browser, user account, or regular project is accessed.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {agentPath,snapshotAgentResult,reviewFiles,recheckAgentResult}=require('../host/attachments.cjs');
const bridge=require('../host/bridge.cjs');
const bin=process.env.SLEEPYCODE_TEST_BINARY;
if(!bin||!path.isAbsolute(bin))throw Error('Set SLEEPYCODE_TEST_BINARY to an absolute native executable.');
const uri=(p,options={})=>({scheme:options.scheme??'file',fsPath:p,path:p,authority:'',query:options.query??'',fragment:'',
  toString(){return this.scheme+'://'+p+'?'+this.query;}});
async function fixture(t){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'sleepy-native-tools-'))),u=uri(root);
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const folder={uri:u},tabs=[],provs=new Map(),shown=[],reads=[],lists=[],counts=[];
  const f={root,shown,reads,lists,counts,answer:'Share and continue'};
  const v=f.v={env:{},Uri:{file:uri,from:o=>uri(o.path,o)},
    EventEmitter:class{constructor(){this.event=()=>({dispose(){}});}fire(){}dispose(){}},
    workspace:{workspaceFolders:[folder],isTrusted:true,textDocuments:[],getWorkspaceFolder:()=>folder,
      registerTextDocumentContentProvider:(scheme,p)=>{provs.set(scheme,p);return {dispose:()=>provs.delete(scheme)};},
      openTextDocument:async u=>{assert(provs.has(u.scheme));return {uri:u,languageId:'plaintext',isClosed:false};}},
    window:{tabGroups:{all:[{tabs}],close:async s=>{for(const x of s)tabs.splice(tabs.indexOf(x),1);return true;}},
      showTextDocument:async doc=>{tabs.push({input:{uri:doc.uri}});shown.push(provs.get(doc.uri.scheme).provideTextDocumentContent(doc.uri));},
      showWarningMessage:async(title,_opts,...choices)=>{assert(choices.includes('Share and continue'));counts.push([reads.length,lists.length]);return f.answer;}
    }
  };
  const options=f.options={readLocal:(p,facts,sig)=>{reads.push(p);return bridge.readLocal(bin,p,facts,sig);},
    listLocal:(p,dev,ino,sig)=>{lists.push(p);return bridge.listLocal(bin,p,dev,ino,sig);}};
  f.snap=(p,dir=false)=>snapshotAgentResult(v,agentPath(v,p,dir),options);
  f.review=s=>reviewFiles(v,s,{intent:'agent-result',model:'fixture/model'});
  f.recheck=s=>recheckAgentResult(v,s);
  return f;
}
test('pinned native file read through host preview/share and recheck preserves exact UTF-8 + CRLF',async t=>{
  const f=await fixture(t),dir=path.join(f.root,'src'),p=path.join(dir,'demo.txt');
  const body='আমার test!\r\n';await fs.mkdir(dir);await fs.writeFile(p,body);
  const s=await f.snap('src/demo.txt');
  assert.equal(await f.recheck(s),false);assert.deepEqual(f.reads,[p]);
  assert.equal(await f.review(s),true);assert(f.shown[0].endsWith(s.text));assert(s.text.includes(body));
  assert.deepEqual(f.counts,[[1,0]]);assert.equal(await f.recheck(s),true);assert.deepEqual(f.reads,[p,p]);
  assert.equal(await fs.readFile(p,'utf8'),body);
});
test('reviewed file replacement or dirty buffer never becomes outbound',async t=>{
  const f=await fixture(t),p=path.join(f.root,'s.txt');
  await fs.writeFile(p,'alpha\n');
  const s=await f.snap('s.txt');assert.equal(await f.review(s),true);
  await fs.writeFile(p,'bravo\n');assert.equal(await f.recheck(s),false);
  const next=await f.snap('s.txt');assert.equal(await f.review(next),true);
  f.v.workspace.textDocuments=[{uri:uri(p),isDirty:true}];assert.equal(await f.recheck(next),false);
});
test('list helper returns a bounded nonrecursive list with unsupported names, linked files and secrets filtered',async t=>{
  const f=await fixture(t),base=path.join(f.root,'src'),sub=path.join(base,'sub'),p=path.join(sub,'inside.txt');
  await fs.mkdir(sub,{recursive:true});await fs.writeFile(p,'synthetic');
  await fs.writeFile(path.join(base,'keep.txt'),'ok');await fs.writeFile(path.join(base,'.hidden'),'private');
  await fs.writeFile(path.join(base,'credentials.json'),'{}');await fs.link(p,path.join(base,'two.txt'));
  await fs.symlink(p,path.join(base,'alias.txt'));
  const s=await f.snap('src',true);assert(s.text.includes('keep.txt'));assert(s.text.includes('"sub"/'));
  for(const n of ['.hidden','inside.txt','two.txt','alias.txt','credentials.json'])assert(!s.text.includes(n));
  assert.deepEqual(f.reads,[]);assert.deepEqual(f.lists,[base]);assert.equal(await f.review(s),true);
  assert.equal(await f.recheck(s),true);
  for(let i=0;i<110;i++)await fs.writeFile(path.join(base,'item'+i+'.txt'),'ok');
  const truncated=await f.snap('src',true);assert(truncated.text.includes('[Listing limited;'));assert.deepEqual(f.reads,[]);
});

test('native search directory budget counts filtered entries, rejects mismatched ancestor, and preserves old list protocol',async t=>{
  const f=await fixture(t),parent=path.join(f.root,'source'),p=path.join(parent,'nested');
  await fs.mkdir(p,{recursive:true});
  for(let i=0;i<12;i++)await fs.writeFile(path.join(p,'.hidden'+i),'fixture');
  const pins=await Promise.all([f.root,parent,p].map(async p=>{
    const s=await fs.lstat(p,{bigint:true});return {depth:p.slice(1).split('/').length,dev:String(s.dev),ino:String(s.ino)};
  }));
  const result=await bridge.listSearchLocal(bin,p,pins,4);
  assert.deepEqual(result,{entries:[],complete:false,visited:4});
  const enough=await bridge.listSearchLocal(bin,p,pins,32);
  assert(enough.complete&&enough.visited===14&&enough.entries.length===0);
  const wrong=[{...pins[0],ino:String(BigInt(pins[0].ino)+1n)},pins[1],pins[2]];
  await assert.rejects(bridge.listSearchLocal(bin,p,wrong,4));
  await assert.rejects(bridge.listSearchLocal(bin,p,pins,97));
  const legacy=await bridge.listLocal(bin,p,pins[2].dev,pins[2].ino);
  assert.deepEqual(legacy,{entries:[],complete:true});
});
