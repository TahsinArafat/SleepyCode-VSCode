'use strict';
// Controller/webview messages and the installed Rust serve protocol; synthetic
// editor/account/gateway and disposable fake project only. No network calls.
const assert=require('node:assert/strict'),{test}=require('node:test');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {pathToFileURL}=require('node:url'),{PassThrough}=require('node:stream');
const {EventEmitter:NodeEmitter}=require('node:events'),{setTimeout:wait}=require('node:timers/promises');
const Module=require('node:module');
const orig=Module._load;
let Controller;
try{Module._load=function(name,...args){return name==='vscode'?{}:orig.call(this,name,...args);};({Controller}=require('../host/extension.cjs'));}
finally{Module._load=orig;}
const bridge=require('../host/bridge.cjs');
const bin=process.env.SLEEPYCODE_TEST_BINARY||path.join(__dirname,'../core/target/release/sleepycore');
const MODEL='fixture/tools',TOKEN='syntheticFixtureBearerAccountNotLive',VAULT='a1223456-aaaa-4bbb-8ccc-000000000001',VAULT2='b1223456-aaaa-4bbb-8ccc-000000000001';
const SOURCE='This is a private synthetic fixture. বাংলা\n',SOURCE2='A changed synthetic value.\n';
const PROMPT='Explain the disposable workspace, using approved tools only.';
const REPLY='The fixture workspace is documented.';
const WORKFLOW_TASK='Inspect the fictional documentation folder.';
const read='read_workspace_file',list='list_workspace_directory',search='search_workspace_text',diag='get_workspace_diagnostics';
function call(id,name,file,query){return {tool:{id,name,path:file,...(query===undefined?{}:{query})}};}
function defer(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
async function until(fn,label){for(let tries=0;tries<650;tries++){const t=fn();if(t)return t;await wait(5);}throw Error('Timed out: '+label);}
const uri=p=>({scheme:'file',authority:'',query:'',fragment:'',fsPath:p,path:p,toString:()=>pathToFileURL(p).href});
const vr=({scheme,path:p,query})=>({scheme,path:p,query,toString:()=>scheme+':'+p+'?'+query});
class Emitter{
  constructor(){this.fns=new Set();this.event=fn=>{this.fns.add(fn);return{dispose:()=>this.fns.delete(fn)};};}
  fire(d){for(const fn of this.fns)fn(d);}
  dispose(){this.fns.clear();}
}
async function withFixture(run){
  const base=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'sleepy-tool-journey-'));
  const ws=path.join(base,'workspace'),src=path.join(ws,'src'),storage=path.join(base,'storage');
  await fs.mkdir(src,{recursive:true});await fs.mkdir(storage,{mode:0o700});
  const file=path.join(src,'book.txt'),changed=path.join(src,'changing.txt'),outside=path.join(base,'outside.txt');
  await fs.writeFile(file,SOURCE);await fs.writeFile(changed,SOURCE);await fs.writeFile(outside,'NEVER_OPEN_OUTSIDE\n');
  await fs.writeFile(path.join(src,'.env'),'never expose\n');await fs.writeFile(path.join(src,'credentials.json'),'{}');
  await fs.symlink(outside,path.join(src,'linked.txt'));await fs.link(outside,path.join(src,'hardlinked.txt'));
  const content=new Map(),tabs=[],previews=[],dialogs=[],responses=[],frames=[],requests=[],children=[],choices=[];
  const closeEvent=new Emitter(),folderEvent=new Emitter(),storageKeys=new Map();
  const reads=[],listings=[],nativeReads=[],searched=[],cached=[];let ack,hidden,dispose,scope=VAULT,binding={},connected=true,model=MODEL;
  const account={ready:async()=>{},historyScope:()=>scope,binding:()=>binding,snapshot:()=>connected?{status:'signedIn',label:'Synthetic account',model}:{status:'signedOut'},
    credentials:async()=>({model,apiKey:TOKEN}),dispose(){}};
  const fixture={
    base,ws,storage,file,changed,frames,choices,previews,requests,responses,dialogs,reads,listings,nativeReads,account,searched,cached,diagnostics:[],
    changeModel:()=>{model='fixture/model-next';h.post();},
    changeAccount:()=>{scope=VAULT2;binding={};h.post();},
    signOut:()=>{connected=false;binding={};h.post();},
    hide:()=>{view.visible=false;hidden?.();},
    close:()=>dispose?.(),
    role:null,profilePreviews:[],
    onChoice:undefined,
    current:()=>frames.findLast(m=>m.type==='state'),
    send(m,receipt=fixture.current()){ack({threadId:receipt.threadId,historyViewId:receipt.historyViewId,historyEpoch:receipt.historyEpoch,...m});},
    async mode(enabled){fixture.send({type:'toggleAgentMode',enabled});await until(()=>fixture.current()?.agentMode===enabled,'mode ack');},
    async start(text=PROMPT,extra={}){fixture.send({type:'send',text,agentMode:true,...extra});await until(()=>fixture.current()?.busy,'agent job start');},
    async idle(){await until(()=>!h.job&&!fixture.current()?.busy,'idle');await wait(15);},
    async noSaved(){assert.equal(await fs.readdir(storage).then(x=>x.length),0);},
    lastConsent:()=>dialogs.at(-1),
  };
  const workspace={
    isTrusted:true,workspaceFolders:[{uri:uri(ws)}],textDocuments:[],
    getWorkspaceFolder:u=>u.fsPath.startsWith(ws+'/')?workspace.workspaceFolders[0]:undefined,
    getConfiguration:()=>({get:(_k,d)=>d}),
    onDidCloseTextDocument:closeEvent.event,onDidChangeWorkspaceFolders:folderEvent.event,
    registerTextDocumentContentProvider(s,p){assert(!content.has(s));content.set(s,p);return{dispose:()=>content.delete(s)};},
    async openTextDocument(u){
      assert(content.has(u.scheme),'Only the virtual local review opens.');
      const doc={uri:u,languageId:'plaintext',isClosed:false,getText:()=>content.get(u.scheme)?.provideTextDocumentContent(u)||''};
      previews.push(doc);
      return doc;
    }
  };
  const view={visible:true,onDidChangeVisibility(fn){hidden=fn;return{dispose(){}};},onDidDispose(fn){dispose=fn;return{dispose(){}};},webview:{
    cspSource:'https://fixture.invalid',asWebviewUri:u=>u,
    onDidReceiveMessage(fn){ack=fn;return{dispose(){}};},postMessage(m){frames.push(structuredClone(m));return Promise.resolve(true);}
  }};
  const sdk={Uri:{file:uri,from:vr,joinPath:(u,...p)=>uri(path.join(u.fsPath,...p))},EventEmitter:Emitter,workspace,env:{},
    CancellationTokenSource:class{
      constructor(){this.token={isCancellationRequested:false};}
      cancel(){this.token.isCancellationRequested=true;}
      dispose(){this.cancel();}
    },
    languages:{getDiagnostics(u){assert.equal(u.fsPath,file);cached.push(u.fsPath);return fixture.diagnostics;}},
    window:{
    tabGroups:{all:[{tabs}],close:async (selected)=>{for(const t of selected){assert(t.document.getText()==='','exact review blanked before closing');tabs.splice(tabs.indexOf(t),1);t.document.isClosed=true;closeEvent.fire(t.document);}return true;}},
    showTextDocument:async doc=>{tabs.push({input:{uri:doc.uri},document:doc});return {document:doc};},
    showQuickPick:async (items,opts)=>{assert.match(opts.title,/supervised workflow/);return items.find(it=>it.label===fixture.role);},
    showInputBox:async ()=>WORKFLOW_TASK,
    showWarningMessage:async (title,options,...buttons)=>{
      const row={title,options,buttons,preview:previews.at(-1)?.getText()||''};dialogs.push(row);
      if(fixture.onChoice)return fixture.onChoice(row);
      if(!choices.length)throw Error('Lack of scripted user choice');
      const choice=await choices.shift();assert(buttons.includes(choice)||!choice);return choice;
    }
  }};
  // The label belongs to the installed extension, never the opened workspace.
  const ext=process.env.SLEEPYCODE_TEST_EXTENSION_ROOT||path.join(base,'extension');
  if(!process.env.SLEEPYCODE_TEST_EXTENSION_ROOT){await fs.mkdir(path.join(ext,'rewrite/bin'),{recursive:true});await fs.writeFile(path.join(ext,'rewrite/bin/platform.json'),JSON.stringify({target:'linux-x64',workspaceReader:2}));}
  const ctx={extensionUri:uri(ext),extensionPath:ext,storageUri:uri(storage),workspaceState:{get:(k,d)=>storageKeys.get(k)??d,update:async (k,v)=>storageKeys.set(k,v)}};
  // The real JSONL decoder reads a bounded fake native stdout. The normal Rust
  // child handles begin/finish/history; exact transport framing is tested in Cargo.
  const fakeChild=(given,mode)=>{
    assert.equal(given,bin);assert.equal(mode,'infer-agent');
    const emitter=new NodeEmitter(),stdin=new PassThrough(),stdout=new PassThrough(),raw=[];
    const child=Object.assign(emitter,{stdin,stdout,kill(){child.killed=true;},killed:false});
    children.push(child);stdin.on('data',buf=>raw.push(buf));stdin.on('end',async ()=>{
      try{
        const q=JSON.parse(Buffer.concat(raw).toString());requests.push(q);
        assert.equal(q.request.api_key,TOKEN);assert.equal(q.request.model,MODEL);
        assert.equal(q.request.base_url,'https://www.sleepyai.org/api/v1');
        const x=responses.shift();assert(x,'no unexpected follow-up request');
        const answer=typeof x==='function'?await x(q):x;
        if(child.killed)return;
        if(answer.text)stdout.write(JSON.stringify({type:'delta',text:'Synthetic preview'})+'\n');
        stdout.write(JSON.stringify({ok:true,...answer})+'\n');stdout.end();emitter.emit('close',0);
      }catch{emitter.emit('close',1);}
    });
    return child;
  };
  const h=fixture.h=new Controller(ctx,sdk,{bin,account,
    profileResultPreview:async (_v,text,{signal,stillCurrent})=>{
      assert(!signal.aborted&&stillCurrent());const row={text,closed:false};fixture.profilePreviews.push(row);return ()=>{row.closed=true;};
    },
    bridge:{...bridge,agentInference:(b,q,s,o)=>bridge.agentInference(b,q,s,o,fakeChild),
    readLocal:(b,where,evidence,signal)=>{nativeReads.push(where);return bridge.readLocal(b,where,evidence,signal);},
    listLocal:(b,where,dev,ino,signal)=>{listings.push(where);return bridge.listLocal(b,where,dev,ino,signal);},
    listSearchLocal:async(b,where,chain,limit,signal)=>{
      const value=await bridge.listSearchLocal(b,where,chain,limit,signal);
      searched.push({where,limit,visited:value.visited,complete:value.complete});
      return value;
    },
    inference:async (b,q,s)=>{assert.equal(b,bin);assert(!s.aborted);requests.push(q);return REPLY;}}});
  const origOpen=fs.open,origDir=fs.opendir;
  for(const key of ['open','opendir']){
    const original=fs[key];fs[key]=async (p,...args)=>{if(typeof p==='string'&&(p.startsWith(ws+'/')||p===ws||p===outside))reads.push(p);return original(p,...args);};
  }
  try{
    h.resolveWebviewView(view);ack({type:'ready'});
    await until(()=>fixture.current()?.agentAvailable&&fixture.current().historyMode==='private','startup');
    assert.equal(fixture.current().agentMode,false);
    assert.equal(h.worker,undefined);assert.equal(requests.length,0);assert.equal(reads.length,0);
    await run(fixture,sdk);
  }finally{h.dispose();fs.open=origOpen;fs.opendir=origDir;await fs.rm(base,{recursive:true,force:true});}
}
test('one completed list and one completed read, each locally reviewed, can produce a final answer',async()=>withFixture(async f=>{
  const initial=defer();
  f.responses.push(call('call_l1',list,'src'),call('call_r1',read,'src/book.txt'),{text:REPLY});
  f.choices.push(initial.promise,'Share and continue','Preview locally','Share and continue');
  await f.mode(true);await f.start();
  await until(()=>f.dialogs.length===1,'first native path consent');
  assert.equal(f.dialogs[0].options.modal,true);
  assert(dialogField(f.dialogs[0]).includes('"src"'));
  assert.equal(f.reads.length,0,'disk read before the user approves local preview');
  assert.equal(f.listings.length,0,'native list before the user approves local preview');assert.deepEqual(f.nativeReads,[]);
  assert.equal(f.requests.length,1);assert.deepEqual(f.requests[0].steps,[]);
  initial.resolve('Preview locally');await f.idle();
  assert.equal(f.requests.length,3);
  assert.deepEqual(f.requests[1].steps.map(s=>s.call.id),['call_l1']);
  assert.deepEqual(f.requests[2].steps.map(s=>s.call.id),['call_l1','call_r1']);
  assert.equal(f.dialogs.filter(x=>x.buttons.includes('Share and continue')).length,2);
  const [{result:l},{result:r}]=f.requests[2].steps;
  assert(l.text.includes('book.txt')&&!l.text.includes('linked.txt')&&!l.text.includes('.env')&&!l.text.includes('credentials.json'));
  assert.equal(f.listings.length,1);assert.deepEqual(f.nativeReads,[f.file,f.file],'read twice: local preview, then freshness at Share');
  assert(r.text.includes(SOURCE));
  for(const [index,receipt] of [f.dialogs[1],f.dialogs[3]].entries()){
    assert(receipt.preview.endsWith([l.text,r.text][index]));
    assert(receipt.preview.includes('https://www.sleepyai.org/api/v1/chat/completions'));
    assert(receipt.preview.includes(MODEL));
  }
  assert.deepEqual(f.current().entries.map(e=>e.text),[PROMPT,REPLY]);
  assert.equal(f.current().canApply,false);
  const all=JSON.stringify(f.frames);
  for(const x of [TOKEN,'call_l1','call_r1','src/book.txt',SOURCE,VAULT])assert(!all.includes(x),'sidebar must not receive raw tool details');
  await f.h.store.running;
  const ordinary=path.join(storageRoot(f),'rust-conversation-v1.json');
  const stored=await fs.readFile(ordinary,'utf8');
  for(const x of [TOKEN,'call_l1','call_r1','src/book.txt',SOURCE])assert(!stored.includes(x),'history must not store raw tool details');
  await f.mode(false);f.send({type:'send',text:'Follow-up without tools',agentMode:false});await f.idle();
  assert(!JSON.stringify(f.requests.at(-1).messages).includes('book.txt'));
}));
function dialogField(row){return row.options.detail||'';}
function storageRoot(f){return path.join(f.storage,'sleepycoderust-private-v1',VAULT);}
test('explicit Skip shares no file, only a denial, and a repeated path is not attempted',async()=>withFixture(async f=>{
  f.responses.push(call('try1',read,'src/book.txt'),call('try2',read,'src/book.txt'));
  f.choices.push('Skip tool');
  await f.mode(true);await f.start();await f.idle();
  assert.equal(f.requests.length,2);
  assert.deepEqual(f.requests[1].steps[0].result,{status:'denied'});
  assert.equal(f.previews.length,0);assert.deepEqual(f.reads,[]);assert.deepEqual(f.nativeReads,[]);
  assert.equal(f.dialogs.length,1);assert.equal(f.h.worker,null);
  assert.deepEqual(f.current().entries,[]);
  assert.equal(f.current().recoverDraft,PROMPT);
  await f.noSaved();
}));
for(const [name,interrupt] of [
  ['Stop before result approval',f=>f.send({type:'cancel'})],
  ['hiding the sidebar before result approval',f=>f.hide()],
  ['changing the account before result approval',f=>f.changeAccount()],
  ['changing the model before result approval',f=>f.changeModel()]
])test(name+' prevents continuation, even with a late Accept',async()=>withFixture(async f=>{
  const late=defer();f.responses.push(call('try1',read,'src/book.txt'));
  f.choices.push('Preview locally',late.promise);
  await f.mode(true);await f.start();
  await until(()=>f.dialogs.some(d=>d.buttons.includes('Share and continue')),'awaiting native share consent');
  interrupt(f);late.resolve('Share and continue');
  await f.idle();await until(()=>f.previews.every(d=>d.isClosed),'exact review removed');
  assert.equal(f.requests.length,1);assert.deepEqual(f.current().entries,[]);assert.equal(f.h.worker,null);
  await f.noSaved();
}));
test('a file changed after reviewing is not sent as old or new content',async()=>withFixture(async f=>{
  const late=defer();
  f.responses.push(call('try1',read,'src/changing.txt'),{text:REPLY});
  f.choices.push('Preview locally',late.promise);
  await f.mode(true);await f.start();
  await until(()=>f.dialogs.length===2,'approved local file reviewed');
  assert(f.dialogs[1].preview.includes(SOURCE));
  await fs.writeFile(f.changed,SOURCE2);late.resolve('Share and continue');await f.idle();
  assert.equal(f.requests.length,2);assert.deepEqual(f.requests[1].steps[0].result,{status:'unavailable'});
  assert(!JSON.stringify(f.requests).includes(SOURCE2));assert(!JSON.stringify(f.requests).includes(SOURCE));
}));
test('stale mode receipt cannot start Agent, and a forged workspace path is refused before I/O',async()=>withFixture(async f=>{
  const stale={...f.current(),historyEpoch:f.current().historyEpoch+1};
  f.send({type:'toggleAgentMode',enabled:true},stale);
  f.send({type:'send',text:PROMPT,agentMode:true});
  await f.idle();assert.equal(f.requests.length,0);assert.equal(f.current().agentMode,false);
  await f.mode(true);f.send({type:'send',text:PROMPT,agentMode:false});await f.idle();assert.equal(f.requests.length,0);
  f.responses.push(call('try1',read,'src/../../outside.txt'));
  await f.start();await f.idle();
  assert.equal(f.requests.length,1);assert.deepEqual(f.reads,[]);assert.equal(f.dialogs.length,0);await f.noSaved();
}));
test('the fourth provider response cannot start a fourth tool; provisional history does not survive',async()=>withFixture(async f=>{
  f.responses.push(call('x1',list,'.'),call('x2',read,'src/book.txt'),call('x3',read,'src/changing.txt'),call('x4',list,'src'));
  f.choices.push('Skip tool','Skip tool','Skip tool');
  await f.mode(true);await f.start();await f.idle();
  assert.equal(f.requests.length,4);assert.equal(f.dialogs.length,3);assert.deepEqual(f.reads,[]);
  assert.deepEqual(f.current().entries,[]);assert(f.current().error.includes('tool limit'));await f.noSaved();
}));

test('bounded literal search waits for local consent, then sends exactly the reviewed excerpts once',async()=>withFixture(async f=>{
  const approval=defer(),share=defer(),term='fixture. বাংলা';
  await fs.writeFile(path.join(f.ws,'src','not-regex.txt'),'fixtureX বাংলা is not the literal term\n');
  f.responses.push(call('query1',search,'src',term),{text:REPLY});
  f.choices.push(approval.promise,share.promise);
  await f.mode(true);await f.start();await until(()=>f.dialogs.length===1,'search approval');
  assert(f.dialogs[0].options.detail.includes('"fixture. বাংলা"'));
  assert(f.dialogs[0].options.detail.includes('"src"'));
  assert.equal(f.dialogs[0].options.modal,true);
  assert.deepEqual(f.searched,[]);assert.deepEqual(f.nativeReads,[]);
  approval.resolve('Preview locally');await until(()=>f.dialogs.length===2,'search preview');
  assert.equal(f.requests.length,1);
  const reviewed=f.dialogs[1].preview;
  assert(reviewed.includes('src/book.txt')&&reviewed.includes(term));
  assert(!reviewed.includes('not-regex.txt')&&!reviewed.includes('NEVER_OPEN_OUTSIDE')&&!reviewed.includes('credentials.json'));
  share.resolve('Share and continue');await f.idle();
  assert.equal(f.requests.length,2);
  const got=f.requests[1].steps[0].result;
  assert.equal(got.status,'approved');assert(reviewed.endsWith(got.text));
  assert.equal(f.searched.length,1,'Share must never search a second directory or rescan');
  assert.deepEqual(f.reads,[],'search never calls a JS pathname reader');
  assert.deepEqual(f.current().entries.map(e=>e.text),[PROMPT,REPLY]);
  const states=JSON.stringify(f.frames);
  for(const x of [term,got.text,'src/book.txt','query1'])assert(!states.includes(x));
  await f.h.store.running;
  const stored=await fs.readFile(path.join(storageRoot(f),'rust-conversation-v1.json'),'utf8');
  for(const x of [term,'src/book.txt','query1'])assert(!stored.includes(x));
}));
test('search cannot disclose results if a result file changes while the exact preview is open',async()=>withFixture(async f=>{
  const share=defer();
  f.responses.push(call('query1',search,'src','synthetic'),{text:REPLY});
  f.choices.push('Preview locally',share.promise);
  await f.mode(true);await f.start();await until(()=>f.dialogs.length===2,'await search Share');
  await fs.writeFile(f.file,SOURCE2);
  share.resolve('Share and continue');await f.idle();
  assert.equal(f.requests.length,2);
  assert.deepEqual(f.requests[1].steps[0].result,{status:'unavailable'});
  assert(!JSON.stringify(f.requests).includes(SOURCE)&&!JSON.stringify(f.requests).includes(SOURCE2));
  assert.equal(f.searched.length,1);
}));
test('Stop and revoked trust while a search result is open both remove it without sending a second round',async()=>{
  for(const cause of ['stop','trust']){
    await withFixture(async (f,sdk)=>{
      const share=defer();f.responses.push(call('query1',search,'src','synthetic'));
      f.choices.push('Preview locally',share.promise);
      await f.mode(true);await f.start();await until(()=>f.dialogs.length===2,'await search share');
      if(cause==='stop')f.send({type:'cancel'});
      else{sdk.workspace.isTrusted=false;f.h.post();}
      share.resolve('Share and continue');
      await f.idle();await until(()=>f.previews.every(p=>p.isClosed),'clear search preview');
      assert.equal(f.requests.length,1);await f.noSaved();
    });
  }
});
const issue=message=>({message,severity:1,range:{start:{line:0,character:1},end:{line:0,character:8}},
  source:'do not include metadata'});
test('diagnostics reads only the approved exact URI cache, then refuses a changed cache',async()=>withFixture(async f=>{
  const before=defer(),share=defer();f.diagnostics=[issue('Synthetic missing field')];
  f.responses.push(call('diag1',diag,'src/book.txt'),{text:REPLY});f.choices.push(before.promise,share.promise);
  await f.mode(true);await f.start();await until(()=>f.dialogs.length===1,'diagnostic local consent');
  assert.deepEqual(f.cached,[]);assert.deepEqual(f.nativeReads,[]);
  before.resolve('Preview locally');await until(()=>f.dialogs.length===2,'diagnostic snapshot');
  assert.deepEqual(f.cached,[f.file]);assert.equal(f.requests.length,1);
  const text=f.dialogs[1].preview;assert(text.includes('may be stale')&&text.includes('Synthetic missing field'));
  assert(!text.includes('do not include metadata')&&!text.includes(SOURCE));
  f.diagnostics=[issue('fixture changed diagnostic')];
  share.resolve('Share and continue');await f.idle();
  assert.deepEqual(f.cached,[f.file,f.file]);
  assert.deepEqual(f.requests[1].steps[0].result,{status:'unavailable'});
  assert(!JSON.stringify(f.requests).includes('missing field')&&!JSON.stringify(f.frames).includes('changed diagnostic'));
}));
test('stable cached diagnostics shares only the exact approved normalized result',async()=>withFixture(async f=>{
  f.diagnostics=[issue('   Synthetic   warning\nwith useful text. '),issue('skip an absolute /outside/unit.ts')];
  f.responses.push(call('diag1',diag,'src/book.txt'),{text:REPLY});f.choices.push('Preview locally','Share and continue');
  await f.mode(true);await f.start();await f.idle();
  assert.deepEqual(f.cached,[f.file,f.file]);assert.deepEqual(f.nativeReads,[f.file,f.file]);
  assert.deepEqual(f.searched,[]);
  const got=f.requests[1].steps[0].result;assert.equal(got.status,'approved');
  assert(got.text.includes('src/book.txt:1:2: Warning: Synthetic warning with useful text.'));
  assert(f.dialogs[1].preview.endsWith(got.text));
  assert(!got.text.includes('/outside')&&!got.text.includes(SOURCE));
}));

test('supervised Explore and Review share their own narrowly approved read-only tools, without the parent draft',async()=>{
  for(const [role,tool] of [['Explore',call('sx',search,'src','synthetic')],['Review',call('sr',diag,'src/book.txt')]]){
    await withFixture(async f=>{
      f.role=role;f.diagnostics=[issue('synthetic cached warning')];f.responses.push(tool,{text:REPLY});
      f.choices.push('Preview locally','Share and continue');
      await f.mode(true);f.send({type:'draft',text:'unsubmitted synthetic parent draft'});
      f.send({type:'chooseAgentProfile'});
      await until(()=>f.profilePreviews.length===1,'specialist result');
      await f.idle();
      assert.equal(f.requests.length,2);assert(f.requests.every(r=>r.profile===role.toLowerCase()));
      assert.deepEqual(f.requests[0].request.messages,[{role:'user',content:WORKFLOW_TASK}]);
      const step=f.requests[1].steps[0];assert.equal(step.result.status,'approved');
      assert(f.dialogs[1].preview.endsWith(step.result.text));
      assert.deepEqual(f.current().entries,[]);
      assert.equal(f.h.draft,'unsubmitted synthetic parent draft');
      assert.deepEqual(f.current().profileTrace.map(x=>x.action),['approved','finished']);
      await f.noSaved();
    });
  }
});
