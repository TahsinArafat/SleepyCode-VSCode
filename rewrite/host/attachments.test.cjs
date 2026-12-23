'use strict';
// Only synthetic temporary workspace files. Native VS Code APIs are fixtures;
// no real GUI, open project, secret, browser, provider, or account is used.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {execFileSync}=require('node:child_process');
const {pickFiles,reviewFiles,recheckFiles,editTargets,verifyEditTarget,AttachmentError}=require('./attachments.cjs');
const SCHEME='sleepycoderust-attachment-review';
const model='fixture/model';
const label='fixture@example.invalid';
const approve='Attach these files';
const propose='Request edit proposals';
const editing={intent:'propose-edits'};

function uri(p,options={}) {
  const {scheme='file',query='',authority='',fragment=''}=options;
  return {scheme,fsPath:p,path:p,query,authority,fragment,toString:()=>scheme+'://'+authority+p+(query?'?'+query:'')+(fragment?'#'+fragment:'')};
}
function deferred() {let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
async function until(f) {
  for(let i=0;i<120;i++){if(f())return;await new Promise(r=>setImmediate(r));}
  assert.fail('synthetic action did not reach the expected checkpoint');
}
async function workspace(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sleepy-attachments-test-'));
  const root=await fs.realpath(dir);
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const unrelated={input:{uri:uri(path.join(root,'unrelated-editor.txt'))}};
  const f={root,unrelated,previewDoc:null,selected:[],picks:[],prompts:[],providers:[],opened:[],shown:[],closed:[],providerDisposals:0,eventsDisposed:0,fire:[],hooks:{},closeEvents:new Set()};
  f.tabs=[unrelated];f.contextRoot=root;
  const v={
    Uri:{from:o=>uri(o.path,o),file:p=>uri(p)},
    EventEmitter:class {
      constructor(){this.callbacks=new Set();this.event=fn=>{this.callbacks.add(fn);return {dispose:()=>this.callbacks.delete(fn)};};}
      fire(u){for(const callback of this.callbacks)callback(u);f.fire.push(u);}
      dispose(){this.callbacks.clear();f.eventsDisposed++;}
    },
    env:{openExternal:()=>assert.fail('No browser or egress belongs to the attachment guard')},
    workspace:{
      isTrusted:true,workspaceFolders:[{uri:uri(root)}],textDocuments:[],
      getWorkspaceFolder:()=>f.contextRoot&&{uri:uri(f.contextRoot)},
      registerTextDocumentContentProvider:(scheme,p)=>{
        assert.equal(scheme,SCHEME);f.providers.push(p);
        const sub=p.onDidChange(u=>{
          if(f.previewDoc?.uri.toString()===u.toString())f.previewDoc.body=p.provideTextDocumentContent(u);
        });
        return {dispose:()=>{sub.dispose();f.providerDisposals++;if(f.hooks.dispose)f.hooks.dispose();}};
      },
      openTextDocument:async u=>{
        assert.equal(u.scheme,SCHEME,'the source must never be opened as a native editable buffer');
        f.opened.push(u);
        const p=f.providers.at(-1),doc={uri:u,languageId:'test-default',isClosed:false,body:p.provideTextDocumentContent(u)};
        f.previewDoc=doc;return doc;
      },
      onDidCloseTextDocument:fn=>{f.closeEvents.add(fn);return {dispose:()=>f.closeEvents.delete(fn)};},
    },
    languages:{setTextDocumentLanguage:async(doc,name)=>{doc.languageId=name;return doc;}},
    window:{
      showOpenDialog:async opts=>{f.picks.push(opts);return f.hooks.pick?f.hooks.pick():f.selected;},
      showTextDocument:async(doc,opts)=>{
        f.shown.push({doc,opts,body:doc.body});
        f.tabs.push({input:{uri:doc.uri}});
        if(f.hooks.show)await f.hooks.show(doc,opts);
        return {document:doc};
      },
      showWarningMessage:async(...values)=>{
        f.prompts.push(values);
        return f.hooks.prompt?f.hooks.prompt():approve;
      },
      tabGroups:{
        all:[{tabs:f.tabs}],
        close:async(tabs,preserveFocus)=>{
          assert.ok(preserveFocus);f.closed.push(...tabs);
          assert.ok(tabs.every(t=>t.input.uri.scheme===SCHEME));
          if(f.hooks.close&&!(await f.hooks.close(tabs)))return false;
          for(const tab of tabs){
            assert.notEqual(tab,f.unrelated);
            f.tabs.splice(f.tabs.indexOf(tab),1);
          }
          if(f.previewDoc){f.previewDoc.isClosed=true;for(const fn of f.closeEvents)fn(f.previewDoc);}
          return true;
        },
      },
    },
    commands:{executeCommand:()=>assert.fail('Must not run a global close command')},
  };
  f.v=v;
  f.make=async(p,text)=>{
    const name=path.join(root,p);await fs.mkdir(path.dirname(name),{recursive:true});
    await fs.writeFile(name,text);return uri(name);
  };
  f.pick=async list=>{f.selected=list;return pickFiles(v);};
  f.review=(snap,opts={})=>reviewFiles(v,snap,{model,label,...opts});
  return f;
}
async function rejectSafe(task,code,canary='fixture-private-bytes') {
  await assert.rejects(task,e=>e instanceof AttachmentError&&e.code===code&&!e.message.includes(canary)&&e.cause===undefined);
}
function payloadExpected(u,n,i,body) {
  return '--- File '+i+': '+JSON.stringify(u)+' ('+n+' bytes) ---\n'+body+'\n--- End file '+i+' ---\n';
}
test('explicit local chooser builds exact Unicode/line-ending payload with only relative metadata',async t=>{
  const f=await workspace(t);
  const a='const message = "প্রথম 🌙";\r\n';
  const b='const o={apiKey: options.apiKey};\n';
  const items=[await f.make('src/auth/entry.ts',a),await f.make('বাংলা নোট.md',b)];
  const snap=await f.pick(items);
  assert.equal(f.picks.length,1);
  assert.deepEqual(f.picks[0],{canSelectFiles:true,canSelectFolders:false,canSelectMany:true,openLabel:'Review selected files',defaultUri:f.v.workspace.workspaceFolders[0].uri});
  assert.deepEqual(Object.keys(snap).sort(),['files','text']);
  assert.deepEqual(snap.files,[{name:'src/auth/entry.ts',bytes:Buffer.byteLength(a)},{name:'বাংলা নোট.md',bytes:Buffer.byteLength(b)}]);
  assert.equal(snap.text,payloadExpected('src/auth/entry.ts',Buffer.byteLength(a),1,a)+payloadExpected('বাংলা নোট.md',Buffer.byteLength(b),2,b));
  assert.ok(Object.isFrozen(snap)&&Object.isFrozen(snap.files)&&Object.isFrozen(snap.files[0]));
  assert.ok(!snap.text.includes(f.root));
  assert.equal(await recheckFiles(f.v,snap),false,'chooser alone cannot authorize sending');
  assert.equal(f.providers.length,0);assert.equal(f.prompts.length,0);
});
test('review is read-only, exact, displays endpoint/account/model, and closes only the exact temporary tab',async t=>{
  const f=await workspace(t);
  const u=await f.make('notes.txt','line one\nআমি যা পাঠাচ্ছি\n');
  const snap=await f.pick([u]);
  f.hooks.prompt=()=>{
    f.v.window.activeTextEditor={document:{uri:f.unrelated.input.uri}};
    return approve;
  };
  assert.equal(await f.review(snap),true);
  const doc=f.shown[0];assert.equal(doc.doc.languageId,'plaintext');
  assert.deepEqual(doc.opts,{preview:true,preserveFocus:false});
  assert.ok(doc.body.endsWith(snap.text));
  assert.ok(doc.body.includes('https://www.sleepyai.org/api/v1/chat/completions'));
  assert.ok(doc.body.includes(label));assert.ok(doc.body.includes(model));
  assert.equal(f.prompts[0][1].modal,false);
  assert.deepEqual(f.prompts[0].slice(2),[approve,'Cancel']);
  assert.ok(f.tabs.includes(f.unrelated));
  assert.equal(f.closed.length,1);
  assert.equal(f.closed[0].input.uri.toString(),f.opened[0].toString());
  assert.equal(f.previewDoc.body,'');assert.equal(f.providerDisposals,1);assert.equal(f.eventsDisposed,1);
  assert.equal(f.providers[0].provideTextDocumentContent(f.opened[0]),'');
  assert.equal(f.providers[0].provideTextDocumentContent(uri('/unknown.txt',{scheme:SCHEME})), '');
  assert.equal(await recheckFiles(f.v,snap),true);
  assert.equal(await recheckFiles(f.v,{text:snap.text,files:snap.files}),false);
});
test('decline, dismissal, no account model, and a cancelled review never authorize attachment',async t=>{
  const f=await workspace(t);const u=await f.make('draft.txt','fixture-private-bytes');const s=await f.pick([u]);
  await rejectSafe(f.review(s,{model:'bad model'}),'model');assert.equal(f.providers.length,0);
  f.hooks.prompt=()=>undefined;
  assert.equal(await f.review(s),false);assert.equal(await recheckFiles(f.v,s),false);
  const d=deferred();const a=new AbortController();f.hooks.prompt=()=>d.promise;
  const going=f.review(s,{signal:a.signal});await until(()=>f.prompts.length===2);
  a.abort();assert.equal(await going,false);d.resolve(approve);
  assert.equal(await recheckFiles(f.v,s),false);
  assert.equal(f.closed.length,2);
  assert.notEqual(f.opened[0].toString(),f.opened[1].toString());
  assert.equal(f.providers[0].provideTextDocumentContent(f.opened[1]),'');
  assert.equal(f.providers[1].provideTextDocumentContent(f.opened[0]),'');
});
test('concurrent review cannot share a scheme instance, URI, approval or source',async t=>{
  const f=await workspace(t);const a=await f.make('a.txt','alpha');const b=await f.make('b.txt','beta');
  const s=await f.pick([a]),other=await f.pick([b]);const wait=deferred();f.hooks.prompt=()=>wait.promise;
  const first=f.review(s);await until(()=>f.prompts.length===1);
  await rejectSafe(f.review(other),'busy');
  assert.equal(f.providers.length,1);
  assert.ok(f.shown[0].body.includes('alpha')&&!f.shown[0].body.includes('beta'));
  wait.resolve(approve);assert.equal(await first,true);
  assert.equal(await recheckFiles(f.v,s),true);assert.equal(await recheckFiles(f.v,other),false);
  f.hooks.prompt=()=>approve;assert.equal(await f.review(other),true);
  assert.notEqual(f.opened[0].toString(),f.opened[1].toString());
  assert.ok(f.shown[1].body.includes('beta')&&!f.shown[1].body.includes('alpha'));
  assert.equal(f.providers[0].provideTextDocumentContent(f.opened[1]),'');
});
test('closing the review revokes a late affirmative response and scrubs provider content',async t=>{
  const f=await workspace(t);const u=await f.make('read.txt','fixture-private-bytes');const s=await f.pick([u]);
  const d=deferred();f.hooks.prompt=()=>d.promise;
  const opening=f.review(s);await until(()=>f.prompts.length===1);
  const doc=f.previewDoc;
  doc.isClosed=true;
  for(const fn of f.closeEvents)fn(doc);
  assert.equal(await opening,false);
  d.resolve(approve);
  assert.equal(await recheckFiles(f.v,s),false);
  assert.equal(f.providers[0].provideTextDocumentContent(f.opened[0]),'');
});
test('even a native tab-close or provider dispose error blanks source and gives only a fixed failure',async t=>{
  const f=await workspace(t);const u=await f.make('secret-canary-free.txt','fixture-private-bytes');const s=await f.pick([u]);
  f.hooks.close=()=>false;f.hooks.dispose=()=>{throw new Error('fixture-private-bytes '+f.root);};
  await rejectSafe(f.review(s),'review');
  assert.equal(f.previewDoc.body,'');
  assert.equal(f.providers[0].provideTextDocumentContent(f.opened[0]),'');
  assert.equal(await recheckFiles(f.v,s),false);
  f.hooks.close=undefined;f.hooks.dispose=undefined;
  assert.equal(await f.review(s),true,'the previous failure must not keep the review lock');
});
test('trust, remote authority, no workspace membership, path traversal, and hidden names are blocked',async t=>{
  const f=await workspace(t);const u=await f.make('file.ts','nothing private');
  f.v.workspace.isTrusted=false;
  await rejectSafe(f.pick([u]),'trust');assert.equal(f.picks.length,0);
  f.v.workspace.isTrusted=true;f.v.env.remoteName='ssh-remote';
  await rejectSafe(f.pick([u]),'trust');assert.equal(f.picks.length,0);
  f.v.env.remoteName=undefined;
  for(const x of [
    uri(u.fsPath,{scheme:'vscode-remote'}),uri(u.fsPath,{authority:'foreign'}),
    uri(u.fsPath,{query:'uri-override'}),uri(u.fsPath,{fragment:'line'}),
    uri(path.join(os.tmpdir(),'outside-unopened-attachment.txt')),
  ])await rejectSafe(f.pick([x]),'workspace');
  await rejectSafe(f.pick([uri(f.root+'/fork/../file.ts')]),'unsafe_path');
  for(const n of ['.git/not-opened.ts','.secret.ts','sub/.env','／alias.txt','backend/AUX.txt','config.yaml:ads','hidden\u202E.ts']){
    await rejectSafe(f.pick([uri(path.join(f.root,n))]),'unsafe_path');
  }
});
test('well-known credential names, private-key delimiters, and unambiguous literal secrets are blocked',async t=>{
  const f=await workspace(t);
  for(const n of ['id_ed25519','backup/thing.pfx','auth.json','cache/credentials/x.txt','config/serviceAccountKey.json','shared/terraform.tfstate.backup','application_default_credentials.json']){
    const u=uri(path.join(f.root,n));
    await rejectSafe(f.pick([u]),'unsafe_path');
  }
  const suspicious=[
    '-----BEGIN OPENSSH PRIVATE KEY-----\nSynthetic marker only\n-----END OPENSSH PRIVATE KEY-----\n',
    'const basic = "https://fixture-user:fixture-pass@example.invalid/"',
    'Authorization: Bearer fixture-private-bytes',
    'GITHUB_TOKEN=fixture-private-bytes',
    '{"api_key":"fixture-private-bytes"}',
    'ACCESS_KEY="AKIA0000000000000000"',
    'const x = "ghp_11111111111111111111111111111111";',
  ];
  for(const [i,value] of suspicious.entries()){
    const u=await f.make('unremarkable'+i+'.txt',value);
    await rejectSafe(f.pick([u]),'secret');
  }
  assert.equal(f.providers.length,0);
  assert.equal(await f.pick([await f.make('clean.ts','const apiKey = process.env.DEV_API_KEY;\n')])!==null,true);
});
test('non-UTF8, controls, disguised binary and binary filename are rejected without stripping text',async t=>{
  const f=await workspace(t);
  const bad=[
    Buffer.from([0x41,0xc3,0x28]),Buffer.from([0x41,0,0x42]),
    Buffer.from('x\u001f'),Buffer.from('x\u202E'),Buffer.from('x\ry'),Buffer.from('%PDF-synthetic-text'),
  ];
  for(const [i,value] of bad.entries())await rejectSafe(f.pick([await f.make('bad'+i+'.txt',value)]),'text');
  await rejectSafe(f.pick([await f.make('not-actually-an-image.png','printable ASCII')]),'text');
  assert.equal(f.prompts.length,0);
});
test('a fourth file, duplicate, or aggregate label overhead is screened without opening file data',async t=>{
  const f=await workspace(t);
  const four=[];
  for(let i=0;i<4;i++)four.push(await f.make('safe'+i+'.txt','ok'));
  const large=await f.make('big.txt','a'.repeat(16*1024));
  const empty=await f.make('empty.txt','');
  const open=fs.open;let calls=0;
  fs.open=async(...args)=>{calls++;return open.apply(fs,args);};
  try{
    await rejectSafe(f.pick(four),'selection');
    await rejectSafe(f.pick([four[0],four[0]]),'selection');
    await rejectSafe(f.pick([large,empty]),'too_large');
    assert.equal(calls,0);
  }finally{fs.open=open;}
  const partial=await f.make('ok.txt','a'.repeat(16*1024-100));
  const s=await f.pick([partial]);
  assert.ok(Buffer.byteLength(s.text)<=16*1024);
});
test('a late picker after cancellation never performs file operations',async t=>{
  const f=await workspace(t);const u=await f.make('draft.txt','fixture-private-bytes');
  const pending=deferred(), stop=new AbortController();
  f.hooks.pick=()=>pending.promise;
  const original=fs.lstat;let stats=0;
  fs.lstat=async(...args)=>{stats++;return original.apply(fs,args);};
  try{
    const choosing=pickFiles(f.v,{signal:stop.signal});await until(()=>f.picks.length===1);
    stop.abort();pending.resolve([u]);
    assert.equal(await choosing,null);assert.equal(stats,0);
    assert.equal(await pickFiles(f.v,{signal:stop.signal}),null);assert.equal(f.picks.length,1);
  }finally{fs.lstat=original;}
});
test('abort arriving while the handle opens discards selection before reading bytes',async t=>{
  const f=await workspace(t);const u=await f.make('draft.txt','fixture-private-bytes');
  f.selected=[u];const stop=new AbortController(),orig=fs.open;let reads=0;
  fs.open=async(p,...args)=>{
    const h=await orig.call(fs,p,...args);
    if(p===u.fsPath){
      const native=h.read.bind(h);h.read=(...opts)=>{reads++;return native(...opts);};
      stop.abort();
    }
    return h;
  };
  try{
    assert.equal(await pickFiles(f.v,{signal:stop.signal}),null);assert.equal(reads,0);
  }finally{fs.open=orig;}
});
test('dirty selected documents are refused before reading and a later dirty buffer invalidates review',async t=>{
  const f=await workspace(t);const u=await f.make('selected.ts','workspace-only fixture');
  f.v.workspace.textDocuments=[{uri:u,isDirty:true}];
  await rejectSafe(f.pick([u]),'dirty');
  f.v.workspace.textDocuments[0].isDirty=false;
  const s=await f.pick([u]);assert.equal(await f.review(s),true);
  f.v.workspace.textDocuments[0].isDirty=true;
  assert.equal(await recheckFiles(f.v,s),false);
  f.v.workspace.textDocuments[0].isDirty=false;
  assert.equal(await recheckFiles(f.v,s),false,'a refused snapshot needs another explicit review');
});
test('same-size changed text, same-text replacement, changed workspace and trust revoke send eligibility',async t=>{
  const f=await workspace(t);
  const u=await f.make('code.txt','one');
  let s=await f.pick([u]);assert.equal(await f.review(s),true);
  await fs.writeFile(u.fsPath,'two');
  assert.equal(await recheckFiles(f.v,s),false);
  s=await f.pick([u]);assert.equal(await f.review(s),true);
  const r=await f.make('replacement.txt','two');
  await fs.rename(r.fsPath,u.fsPath);
  assert.equal(await recheckFiles(f.v,s),false);
  s=await f.pick([u]);assert.equal(await f.review(s),true);
  f.contextRoot=null;assert.equal(await recheckFiles(f.v,s),false);
  f.contextRoot=f.root;s=await f.pick([u]);assert.equal(await f.review(s),true);
  f.v.workspace.isTrusted=false;assert.equal(await recheckFiles(f.v,s),false);
});
test('refuses file or parent junctions, hard links, workspace aliases, and devices',async t=>{
  const f=await workspace(t),u=await f.make('dir/source.txt','synthetic');
  const link=uri(path.join(f.root,'twin.txt'));
  await fs.link(u.fsPath,link.fsPath);
  await rejectSafe(f.pick([link]),'unsafe_path');
  await rejectSafe(f.pick([u]),'unsafe_path');
  await fs.unlink(link.fsPath);
  if(process.platform==='win32')return; // Creating test symlinks may require Windows Developer Mode.
  const alias=uri(path.join(f.root,'alias.txt'));
  await fs.symlink(u.fsPath,alias.fsPath);
  await rejectSafe(f.pick([alias]),'unsafe_path');
  const linkedDir=path.join(f.root,'aliasdir');
  await fs.symlink(path.dirname(u.fsPath),linkedDir,'dir');
  await rejectSafe(f.pick([uri(path.join(linkedDir,'source.txt'))]),'unsafe_path');
  f.contextRoot=linkedDir;await rejectSafe(f.pick([uri(path.join(linkedDir,'source.txt'))]),'unsafe_path');
  f.contextRoot=f.root;
  const fifo=uri(path.join(f.root,'unread-pipe.txt'));
  execFileSync('mkfifo',[fifo.fsPath],{stdio:'ignore'});
  await rejectSafe(f.pick([fifo]),'unsafe_path');
});
test('a later symlink or hard link cannot be substituted after review',async t=>{
  const f=await workspace(t);const u=await f.make('text.txt','copy safe');
  const s=await f.pick([u]);assert.equal(await f.review(s),true);
  const same=await f.make('twin.txt','copy safe');
  await fs.unlink(u.fsPath);await fs.link(same.fsPath,u.fsPath);
  assert.equal(await recheckFiles(f.v,s),false);
  if(process.platform==='win32')return;
  await fs.unlink(u.fsPath);await fs.unlink(same.fsPath);await fs.writeFile(u.fsPath,'copy safe');
  const again=await f.pick([u]);assert.equal(await f.review(again),true);
  await fs.unlink(u.fsPath);await fs.writeFile(same.fsPath,'copy safe');await fs.symlink(same.fsPath,u.fsPath);
  assert.equal(await recheckFiles(f.v,again),false);
});
test('missing files and read errors are fixed and cannot echo paths or content',async t=>{
  const f=await workspace(t);
  await rejectSafe(f.pick([uri(path.join(f.root,'missing.txt'))]),'read',f.root);
  const x=await f.make('synthetic.txt','happy');
  const open=fs.open;
  fs.open=async(...args)=>{if(args[0]===x.fsPath)throw new Error(f.root+' fixture-private-bytes');return open.apply(fs,args);};
  try{await rejectSafe(f.pick([x]),'read',f.root);}finally{fs.open=open;}
});

test('mixed roots with identical relative paths are refused before opening any file',async t=>{
  const f=await workspace(t);
  const a=await f.make('workspace-a/src/index.ts','first root');
  const b=await f.make('workspace-b/src/index.ts','second root');
  const ar=path.join(f.root,'workspace-a'),br=path.join(f.root,'workspace-b');
  f.v.workspace.getWorkspaceFolder=u=>({uri:uri(u.fsPath.startsWith(ar+path.sep)?ar:br)});
  const open=fs.open;let calls=0;
  fs.open=async(...args)=>{calls++;return open.apply(fs,args);};
  try {
    await rejectSafe(f.pick([a,b]),'workspace');
    assert.equal(calls,0);
  } finally {fs.open=open;}
  const s=await f.pick([a]);
  assert.deepEqual(s.files,[{name:'src/index.ts',bytes:10}]);
  assert.ok(!s.text.includes(ar)&&!s.text.includes('workspace-a'));
});

test('edit proposal review uses a distinct affirmative action and exposes exact fresh, one-based targets',async t=>{
  const f=await workspace(t);
  const a='আমি 🌙\r\n--- End file 1 ---\r\n';
  const b='second: no final newline';
  const x=await f.make('src/প্রথম.ts',a),y=await f.make('src/second.ts',b),z=await f.make('empty.txt','');
  let snap=await f.pick([x,y,z]);
  assert.equal(editTargets(snap),null,'picker alone does not authorize edit proposals');
  assert.equal(await f.review(snap,editing),false,'ordinary attachment approval must not authorize edits');
  assert.equal(editTargets(snap),null);
  assert.equal(await recheckFiles(f.v,snap),false);
  assert.deepEqual(f.prompts.at(-1).slice(2),[propose,'Cancel']);
  await rejectSafe(f.review(snap,{intent:'apply-now'}),'intent');
  snap=await f.pick([x,y,z]);
  f.hooks.prompt=()=>propose;
  assert.equal(await f.review(snap,editing),true);
  const got=f.shown.at(-1);
  assert.ok(got.doc.uri.path.includes('Edit Proposal Review')&&got.doc.uri.scheme===SCHEME);
  assert.equal(got.doc.languageId,'plaintext');
  assert.ok(got.body.includes('Mode: Edit proposals only'));
  assert.ok(got.body.includes('https://www.sleepyai.org/api/v1/chat/completions'));
  assert.ok(got.body.includes('Account: '+label)&&got.body.includes('Model: '+model));
  assert.match(got.body,/review and approve each file’s separate diff/);
  assert.ok(got.body.endsWith(snap.text));
  assert.deepEqual(f.prompts.at(-1).slice(2),[propose,'Cancel']);
  assert.ok(f.tabs.includes(f.unrelated));
  assert.equal(f.previewDoc.body,'');
  const targets=editTargets(snap);
  assert.ok(Object.isFrozen(targets));
  assert.deepEqual(targets.map(v=>[v.index,v.name,v.text]),[[1,'src/প্রথম.ts',a],[2,'src/second.ts',b],[3,'empty.txt','']]);
  for(const [i,ref] of targets.entries()){
    assert.ok(Object.isFrozen(ref));
    assert.deepEqual(Object.keys(ref),['index','name','text','uri']);
    assert.equal(ref.uri.toString(),[x,y,z][i].toString());
    assert.equal(await verifyEditTarget(f.v,ref),true);
  }
  assert.equal(await recheckFiles(f.v,snap),true);
});
test('read-only approval is sticky and cannot be upgraded even after batch verification fails', async t=>{
  const f=await workspace(t);
  const u=await f.make('only.txt','abc');
  const a=await f.pick([u]);
  assert.equal(await f.review(a),true);
  assert.equal(await f.review(a,{intent:'read-only'}),true,'ordinary review can be repeated without gaining write authority');
  assert.match(f.shown.at(-1).body,/Mode: Read-only file reference/);
  assert.equal(editTargets(a),null);
  const n=f.shown.length;
  f.hooks.prompt=()=>propose;
  await rejectSafe(f.review(a,editing),'fresh_pick');
  assert.equal(f.shown.length,n);
  await fs.writeFile(u.fsPath,'def');
  assert.equal(await recheckFiles(f.v,a),false);
  await rejectSafe(f.review(a,editing),'fresh_pick');
  assert.equal(f.shown.length,n);
  const fresh=await f.pick([u]);
  assert.equal(await f.review(fresh,editing),true);
  assert.equal(editTargets(fresh)[0].text,'def');
  assert.equal(editTargets(a),null);
  await rejectSafe(f.review(fresh,editing),'fresh_pick');
  await rejectSafe(f.review(fresh),'fresh_pick');
});
test('independent target verification ignores dirty or applied siblings, never its own dirty buffer', async t=>{
  const f=await workspace(t), a=await f.make('a.ts','original one'), b=await f.make('b.ts','original two');
  f.hooks.prompt=()=>propose;
  const s=await f.pick([a,b]);assert.equal(await f.review(s,editing),true);
  assert.equal(await recheckFiles(f.v,s),true);
  const [ta,tb]=editTargets(s);
  const opened=[];
  const original=fs.open;
  fs.open=async(...args)=>{opened.push(args[0]);return original.apply(fs,args);};
  try{
    // Simulate the editor being dirty after applying a sibling (not a real edit).
    f.v.workspace.textDocuments=[{uri:a,isDirty:true}];
    assert.equal(await verifyEditTarget(f.v,ta),false);
    assert.equal(await verifyEditTarget(f.v,tb),true);
    assert.deepEqual(opened,[b.fsPath],'target verification never opens a sibling');
    assert.equal(await recheckFiles(f.v,s),false,'the next send must not reuse stale attachment data');
    assert.equal(editTargets(s),null);
    assert.equal(await verifyEditTarget(f.v,tb),true,'an issued target remains checkable independently');
    f.v.workspace.textDocuments=[];
    await fs.writeFile(a.fsPath,'fixture edits');
    assert.equal(await verifyEditTarget(f.v,ta),false);
    assert.equal(await verifyEditTarget(f.v,tb),true);
  }finally{fs.open=original;}
  assert.equal(await fs.readFile(b.fsPath,'utf8'),'original two');
});
test('cloned, foreign, stale and URI-redirection attempts cannot create or redirect an edit target',async t=>{
  const f=await workspace(t);
  const u=await f.make('target.txt','fixture-private-bytes');
  const forbidden=await f.make('alternate.txt','fixture-private-bytes');
  const s=await f.pick([u]);f.hooks.prompt=()=>propose;
  await rejectSafe(f.review(Object.freeze({...s}),editing),'changed');
  await rejectSafe(reviewFiles({...f.v},s,{model,label,...editing}),'changed');
  assert.equal(editTargets({...s}),null);
  assert.equal(await f.review(s,editing),true);
  const target=editTargets(s)[0];
  assert.equal(await verifyEditTarget(f.v,{...target,uri:forbidden}),false);
  assert.equal(await verifyEditTarget(f.v,new Proxy(target,{})),false);
  assert.equal(await verifyEditTarget({...f.v},target),false);
  const copy=target.uri;copy.fsPath=forbidden.fsPath;
  assert.equal(target.uri.fsPath,u.fsPath);
  assert.equal(await verifyEditTarget(f.v,target),true);
  await fs.rename(forbidden.fsPath,u.fsPath);
  assert.equal(await verifyEditTarget(f.v,target),false,'same-text replacement has different file identity');
});
test('cancelled edit review never issues capability to an affirmative answer arriving later',async t=>{
  const f=await workspace(t),u=await f.make('demo.ts','safe synthetic file');
  const s=await f.pick([u]);const wait=deferred(),abort=new AbortController();
  f.hooks.prompt=()=>wait.promise;
  const pending=f.review(s,{...editing,signal:abort.signal});
  await until(()=>f.prompts.length===1);
  abort.abort();assert.equal(await pending,false);
  wait.resolve(propose);await new Promise(r=>setImmediate(r));
  assert.equal(editTargets(s),null);assert.equal(await recheckFiles(f.v,s),false);
  assert.equal(f.providers[0].provideTextDocumentContent(f.opened[0]),'');
});
test('verified edit target cannot be replaced by a hardlink or a different workspace membership', async t=>{
  const f=await workspace(t),u=await f.make('edit.ts','a fixture');
  const s=await f.pick([u]);f.hooks.prompt=()=>propose;assert.equal(await f.review(s,editing),true);
  const target=editTargets(s)[0];
  f.contextRoot=null;assert.equal(await verifyEditTarget(f.v,target),false);
  f.contextRoot=f.root;assert.equal(await verifyEditTarget(f.v,target),true);
  f.v.workspace.isTrusted=false;assert.equal(await verifyEditTarget(f.v,target),false);
  f.v.workspace.isTrusted=true;
  const link=uri(path.join(f.root,'linked.ts'));await fs.link(u.fsPath,link.fsPath);
  assert.equal(await verifyEditTarget(f.v,target),false);
});
test('aborting target verification during open returns false without reading or writing bytes',async t=>{
  const f=await workspace(t),u=await f.make('target.txt','fixture-private-bytes');
  const s=await f.pick([u]);f.hooks.prompt=()=>propose;assert.equal(await f.review(s,editing),true);
  const ref=editTargets(s)[0],stop=new AbortController();
  const original=fs.open;let reads=0;
  fs.open=async(...args)=>{
    const fd=await original.apply(fs,args);
    if(args[0]===u.fsPath){
      const read=fd.read.bind(fd);fd.read=(...request)=>{reads++;return read(...request);};
      stop.abort();
    }
    return fd;
  };
  try{
    assert.equal(await verifyEditTarget(f.v,ref,{signal:stop.signal}),false);
    assert.equal(reads,0);
  }finally{fs.open=original;}
  assert.equal(await verifyEditTarget(f.v,ref),true);
  assert.equal(await fs.readFile(u.fsPath,'utf8'),'fixture-private-bytes');
});

// This exercises the same agentTurn entry point used by the ordinary Agent
// controller and supervised profiles; the bounded native transport and editor
// dialogs below are fixtures. Do not mistake this for a macOS binary test.
async function nativeReadFixture(t,behavior={}){
  const {agentTurn}=require('./agent-turn.cjs');
  const f=await workspace(t),body=behavior.text??'const answer = "বাংলা";\r\n';
  const relative='src/nested/example.txt',u=await f.make(relative,body);
  const calls=[],rounds=[],choices=[],abort=new AbortController();
  const native=async(where,evidence,sig)=>{
    assert.equal(where,u.fsPath);assert.equal(sig.aborted,false);
    const dirPaths=[f.root,path.join(f.root,'src'),path.join(f.root,'src','nested')];
    const stats=await Promise.all(dirPaths.map(d=>fs.lstat(d,{bigint:true})));
    assert.deepEqual(evidence.parents,dirPaths.map((d,i)=>({depth:d.slice(1).split('/').length,dev:String(stats[i].dev),ino:String(stats[i].ino)})));
    const s=await fs.lstat(u.fsPath,{bigint:true});
    const expected={dev:s.dev,ino:s.ino,nlink:s.nlink,size:s.size,mode:s.mode,mtime:s.mtimeNs,ctime:s.ctimeNs};
    assert.deepEqual(evidence.file,Object.fromEntries(Object.entries(expected).map(([k,v])=>[k,String(v)])));
    calls.push(structuredClone(evidence));
    if(behavior.native)return behavior.native({calls,body,f,u,abort});
    return Buffer.from(body);
  };
  f.hooks.prompt=async()=>{
    const local=f.prompts.at(-1).includes('Preview locally');
    choices.push(local?'local':'share');
    if(local){assert.equal(calls.length,0);return behavior.skip?'Skip tool':'Preview locally';}
    assert.equal(calls.length,1);assert.equal(rounds.length,1);
    assert.ok(f.previewDoc.body.endsWith(payloadExpected(relative,Buffer.byteLength(body),1,body)));
    if(behavior.onShare)await behavior.onShare({f,u,body,abort});
    return behavior.cancel?'Cancel':'Share and continue';
  };
  const job=agentTurn({v:f.v,abort:abort.signal,stillCurrent:()=>!abort.signal.aborted,
    onStatus:()=>{},onDelta:()=>{},model,label,workspace:f.v.workspace.workspaceFolders[0].uri.toString(),
    ...(behavior.missing?{}:{readLocal:native}),
    infer:async steps=>{rounds.push(structuredClone(steps));return !steps.length?
      {tool:{id:'fixture1',name:'read_workspace_file',path:relative}}:{text:'Finished.'};},
  });
  if(behavior.cancel||behavior.abort)await assert.rejects(job);
  else assert.equal(await job,'Finished.');
  return {f,u,body,relative,calls,choices,rounds};
}
test('Agent file preview and Share both invoke the same bounded native reader with canonical parent and file facts',async t=>{
  const q=await nativeReadFixture(t);
  assert.equal(q.calls.length,2);assert.deepEqual(q.calls[0],q.calls[1]);
  assert.deepEqual(q.choices,['local','share']);
  assert.deepEqual(q.rounds[1][0].result,{status:'approved',text:payloadExpected(q.relative,Buffer.byteLength(q.body),1,q.body)});
});
test('missing or failing native reader cannot fallback to reading an ordinary, readable file',async t=>{
  for(const opts of [{missing:true},{native:()=>{throw new Error('fixture reader unavailable');}},{native:()=>Buffer.alloc(0)}]){
    const q=await nativeReadFixture(t,opts);
    assert.deepEqual(q.rounds[1][0].result,{status:'unavailable'});assert.deepEqual(q.choices,['local']);
    assert.equal(q.f.shown.length,0);assert(!JSON.stringify(q.rounds).includes(q.body));
  }
});
test('post-review native failure, different bytes or replaced file cannot share old or new bytes',async t=>{
  for(const opts of [
    {native:({calls,body})=>{if(calls.length===2)throw Error('fixture second read denied');return Buffer.from(body);}},
    {native:({calls,body})=>Buffer.from(calls.length===1?body:body.replace('answer','marker'))},
    {onShare:({u})=>fs.writeFile(u.fsPath,'replaced\n')},
  ]){
    const q=await nativeReadFixture(t,opts);assert.deepEqual(q.choices,['local','share']);
    assert.deepEqual(q.rounds[1][0].result,{status:'unavailable'});assert(!JSON.stringify(q.rounds).includes(q.body));
  }
});
test('skip, cancel, abort and sensitive-text rules survive the native-reader handoff',async t=>{
  const skipped=await nativeReadFixture(t,{skip:true});
  assert.equal(skipped.calls.length,0);assert.deepEqual(skipped.rounds[1][0].result,{status:'denied'});
  for(const opts of [{cancel:true},{abort:true,onShare:({abort})=>abort.abort()}]){
    const q=await nativeReadFixture(t,opts);assert.equal(q.calls.length,1);assert.equal(q.rounds.length,1);
  }
  const filtered=await nativeReadFixture(t,{text:'const password="literal-fixture-only";\n'});
  assert.deepEqual(filtered.choices,['local']);assert.deepEqual(filtered.rounds[1][0].result,{status:'unavailable'});
});
