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
});const {Diagnostics,LOG_KEY,sanitizeDetail,sanitizeEntry,formatMemoryReport,formatMemoryLine,captureBaseline,attributableBytes,acquireGc,heapAfterCollection}=require('./diagnostics.cjs');
function diagHost(){const store=new Map(),lines=[],shown=[];const channel={appendLine:t=>lines.push(t),show:arg=>shown.push(arg),dispose(){}};const ctx={globalState:{get:(k,d)=>store.has(k)?store.get(k):d,update:async(k,v)=>{store.set(k,v);}},extension:{packageJSON:{version:'0.17.1'}}};const v={version:'1.99.0',window:{createOutputChannel:name=>{assert.equal(name,'SleepyCode Rust');return channel;}}};return{ctx,v,store,lines,shown};}
test('diagnostics ring is preview-scoped, bounded, and drops credential-shaped detail',async()=>{
  const {ctx,v,store,lines}=diagHost();const host={c:ctx,v,_disposed:false,_diagExplicit:true};
  const d=new Diagnostics(host,{memoryUsage:()=>({heapUsed:100,heapTotal:200,rss:300,external:4,arrayBuffers:5}),heapSpaces:()=>[{space_name:'old_space',space_used_size:50}]});
  assert.equal(LOG_KEY,'sleepycoderust.extensionLogs');assert.ok(!LOG_KEY.startsWith('sleepycode.'));
  d.log('info','core.started');d.log('info','chat.sent','7 fixture chars');
  d.log('info','bad event with spaces');d.log('debug','core.started');
  d.log('error','perf.heap.snapshot.failed','api_key=sk-live-1234567890abcdef');
  d.log('info','chat.sent','see /Users/alice/private/notes.md');
  d.log('info','chat.sent','https://example.com/?token=abcdef123456');
  assert.deepEqual(d.entries().map(e=>e.event),['core.started','chat.sent','perf.heap.snapshot.failed','chat.sent','chat.sent']);
  assert.equal(d.entries()[0].detail,undefined);assert.equal(d.entries()[1].detail,'7 fixture chars');
  assert.equal(d.entries()[2].detail,undefined);assert.equal(d.entries()[3].detail,undefined);assert.equal(d.entries()[4].detail,undefined);
  assert.equal(sanitizeDetail('ok fixture detail'),'ok fixture detail');
  assert.equal(sanitizeDetail('/tmp/x.txt'),undefined);
  assert.equal(sanitizeEntry({timestamp:1,level:'info',event:'core.started',detail:'Bearer abcdef'}).detail,undefined);
  for(let i=0;i<410;i++)d.log('info','perf.tick',String(i));
  assert.equal(d.entries().length,400);assert.equal(d.entries().at(-1).detail,'409');
  await d.flush();assert.equal(store.get(LOG_KEY).length,400);
  assert.ok(lines.length>=5);assert.ok(!lines.join('\n').includes('sk-live'));
  const text=d.text();assert.match(text,/SleepyCode Rust 0\.17\.1/);assert.ok(!text.includes('sk-live'));
  d.dispose();
});
test('copy and open diagnostics use the preview output channel and fall back on clipboard failure',async()=>{
  const {ctx,v,store,lines,shown}=diagHost();
  const writes=[];let fail=false;
  v.env={clipboard:{writeText:async t=>{if(fail)throw Error('no clip');writes.push(t);}}};
  const infos=[],warns=[];v.window.showInformationMessage=async m=>{infos.push(m);};v.window.showWarningMessage=async m=>{warns.push(m);};
  const host={c:ctx,v,_disposed:false,base:{entries:[{role:'user',text:'hi'}],omitted:2},job:null,named:null,previewTexts:new Map()};
  const d=new Diagnostics(host,{memoryUsage:()=>({heapUsed:1048576,heapTotal:2097152,rss:3145728,external:0,arrayBuffers:0}),heapSpaces:()=>[{space_name:'old_space',space_used_size:524288}],gc:{collect:()=>true}});
  d.log('info','core.started');
  await d.copyLogs();assert.match(writes.at(-1),/core\.started/);assert.match(infos.at(-1),/Copied 1 log lines/);
  await d.copyMemoryReport();const report=writes.at(-1);
  assert.match(report,/SleepyCode Rust memory report/);assert.match(report,/heap used/);assert.match(report,/after GC/);assert.match(report,/Attribution \(the host is one process/);
  assert.match(formatMemoryLine(d.snapshot(true)),/heap 1\.0MB/);
  fail=true;await d.copyLogs();assert.match(warns.at(-1),/Could not copy the log/);assert.ok(lines.join('\n').includes('core.started'));
  d.openLogs();assert.deepEqual(shown,[true,true]);
  d.dispose();
});
test('memory report accounts the bounded preview state, not stable projects or transcripts',async()=>{
  const {ctx,v}=diagHost();
  const host={c:ctx,v,_disposed:false,base:{entries:[{role:'user',text:'abcd'},{role:'assistant',text:'xyz'}],omitted:5},job:{},named:null,previewTexts:new Map([['a',1]]),worker:{dead:false},threadBook:null,archivePending:2};
  const d=new Diagnostics(host,{memoryUsage:()=>({heapUsed:2097152,heapTotal:4194304,rss:6291456,external:1048576,arrayBuffers:0}),heapSpaces:()=>[{space_name:'old_space',space_used_size:1048576},{space_name:'code_space',space_used_size:524288}]});
  const snap=d.snapshot(true);
  assert.equal(snap.retainers.projects,0);assert.equal(snap.retainers.conversations,0);assert.equal(snap.retainers.items,2);
  assert.equal(snap.retainers.stateBytes,7);assert.equal(snap.retainers.activeRuns,1);
  assert.equal(snap.containers.previewTexts,1);assert.equal(snap.containers.hasWorker,1);assert.equal(snap.containers.archivePending,2);
  const text=formatMemoryReport(snap,{at:0,note:'fixture'});
  assert.match(text,/2 items/);assert.match(text,/transcript/);assert.doesNotMatch(text,/reactItems [0-9]/);
  const base=captureBaseline({heapUsed:100,rss:200});assert.equal(attributableBytes(base,250),150);assert.equal(attributableBytes(base,50),0);
  assert.equal(heapAfterCollection({collect:()=>false},()=>9),undefined);
  const gc=acquireGc({setFlagsFromString:()=>{},runInNewContext:()=>'gc-fn'});assert.equal(gc,undefined);
  d.dispose();
});
test('heap snapshot asks first, writes only the chosen file name into the ring, and reveals on request',async()=>{
  const dir=await realpath(await mkdtemp(path.join(os.tmpdir(),'sleepy-heap-')));
  try{
  const {ctx,v}=diagHost();const target={fsPath:path.join(dir,'heapsnapshot.heapsnapshot')};
  let warns=[],saves=[],infos=[],shownErr=[],execs=[];
  v.Uri={file:p=>({fsPath:p})};v.commands={executeCommand:async(...a)=>{execs.push(a);}};
  v.window.showWarningMessage=async(m,o,btn)=>{warns.push([m,o,btn]);return 'Write snapshot';};
  v.window.showSaveDialog=async opts=>{saves.push(opts);return target;};
  v.window.showInformationMessage=async(m,btn)=>{infos.push([m,btn]);return 'Reveal';};
  v.window.showErrorMessage=async m=>{shownErr.push(m);};
  const host={c:ctx,v,_disposed:false};
  const d=new Diagnostics(host,{memoryUsage:()=>({heapUsed:1048576,heapTotal:2097152,rss:3145728,external:0,arrayBuffers:0}),heapSpaces:()=>[]});
  await d.saveHeapSnapshot();
  assert.equal(warns.length,1);assert.match(warns[0][0],/pauses the extension host/);assert.equal(warns[0][2],'Write snapshot');
  assert.equal(saves.length,1);assert.match(saves[0].defaultUri.fsPath,/sleepycoderust-heap-/);
  assert.match(saves[0].title,/SleepyCode Rust heap snapshot/);
  assert.equal(infos.length,1);assert.match(infos[0][0],/heapsnapshot\.heapsnapshot/);assert.deepEqual(execs,[['revealFileInOS',target]]);
  const ev=d.entries().find(e=>e.event==='perf.heap.snapshot');assert.ok(ev);assert.equal(ev.detail,'heapsnapshot.heapsnapshot');
  assert.ok(!JSON.stringify(d.entries()).includes(dir));
  // Cancel path: no save dialog, no ring entry.
  const before=d.entries().length;v.window.showWarningMessage=async()=>undefined;
  await d.saveHeapSnapshot();assert.equal(saves.length,1);assert.equal(d.entries().length,before);
  d.dispose();
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('Controller forwards diagnostics commands and logs core lifecycle without message text',async()=>{
  const writes=[],lines=[],shown=[],clip=[];const store=new Map();
  const channel={appendLine:t=>lines.push(t),show:a=>shown.push(a),dispose(){}};
  const seen={save:null,warn:null,info:[]};
  const v={version:'1.99.0',env:{clipboard:{writeText:async t=>{clip.push(t);}}},Uri:{file:p=>({fsPath:p}),joinPath:(b,...p)=>({fsPath:path.join(b?.fsPath||'',...p),toString:()=>'file://'+path.join(b?.fsPath||'',...p)})},
    workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',toString:()=>'file:///fictional/project'}}],getConfiguration:()=>({get:()=>false})},
    window:{createOutputChannel:()=>channel,showWarningMessage:async()=>undefined,showInformationMessage:async m=>{seen.info.push(m);},showTextDocument:async()=>({}),showSaveDialog:async opts=>{seen.save=opts;return null;}},
    commands:{registerCommand:()=>({dispose(){}}),executeCommand:async()=>true}};
  const ctx={storageUri:{scheme:'file',fsPath:'/tmp/fictional-store'},extensionPath:'',extensionUri:{fsPath:''},globalState:{get:(k,def)=>store.has(k)?store.get(k):def,update:async(k,val)=>{store.set(k,val);}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
  const h=new Controller(ctx,v,{account:{snapshot:()=>({status:'signedOut'}),ready:async()=>{},dispose(){},binding:()=>undefined}});
  h.diag().log('info','core.started');
  assert.equal(h.diagnostics.entries().length,1);
  h.showLogs();assert.deepEqual(shown,[true]);
  await h.copyLogs();assert.match(clip.at(-1),/core\.started/);
  await h.copyMemoryReport();assert.match(clip.at(-1),/SleepyCode Rust memory report/);
  await h.saveHeapSnapshot();assert.equal(seen.save,null);
  // Worker lifecycle logging goes through the same safe ring.
  let closed=0;h.worker={close(){closed++;},dead:false};h.killCore();assert.equal(closed,1);
  assert.ok(h.diagnostics.entries().some(e=>e.event==='core.stopped'));
  await h.diagnostics.flush();assert.ok(store.has('sleepycoderust.extensionLogs'));
  assert.ok(!store.has('sleepycode.extensionLogs'));
  h.dispose();
});
test('Controller queues the preview notification test and explains failures without leaking detail',async()=>{
  const infos=[],spawns=[];const store=new Map();
  let enabledValue=true;
  const v={version:'1.99.0',env:{appName:'Visual Studio Code'},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:'/fixture/ws',toString:()=>'file:///fixture/ws'}}],getConfiguration:section=>{assert.equal(section,'sleepycoderust');return{get:(k,f)=>k==='systemNotifications'?enabledValue:f};}},
    window:{state:{focused:true},showInformationMessage:async m=>{infos.push(m);}}};
  const ctx={storageUri:{scheme:'file',fsPath:'/tmp/fictional-store'},extensionPath:path.resolve(__dirname,'..','..'),extensionUri:{fsPath:''},globalState:{get:(k,d)=>store.has(k)?store.get(k):d,update:async(k,val)=>{store.set(k,val);}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,d)=>d},subscriptions:[]};
  const spawn=(command,args)=>{spawns.push({command,args});};
  const h=new Controller(ctx,v,{account:{snapshot:()=>({status:'signedOut'}),ready:async()=>{},dispose(){},binding:()=>undefined},notifySpawn:spawn});
  h.testSystemNotification();
  assert.equal(spawns.length,1);assert.match(infos.at(-1),/queued/);
  const payload=JSON.stringify(spawns.at(-1));
  assert.ok(!payload.includes('sleepycode.'),'preview commands stay under sleepycoderust');
  enabledValue=false;h.testSystemNotification();
  assert.equal(spawns.length,1);assert.match(infos.at(-1),/could not be queued/);
  // Automatic reply notices stay gated on focus even when enabled.
  enabledValue=true;h.notify({subtitle:'Reply ready',message:'Reply finished.'});
  assert.equal(spawns.length,1,'focused editor suppresses automatic notices');
  v.window.state.focused=false;h.notify({subtitle:'Reply ready',message:'Reply finished.'});
  assert.equal(spawns.length,2,'unfocused editor queues the automatic notice');
  h.dispose();
});
test('Controller Usage command is presentation-scoped and single-flight',async()=>{
  const picks=[],infos=[];const store=new Map();
  const v={version:'1.99.0',env:{},workspace:{isTrusted:false,workspaceFolders:[],getConfiguration:()=>({get:(k,f)=>f})},
    window:{showInformationMessage:async m=>{infos.push(m);},showQuickPick:async items=>{picks.push(items);return undefined;}}};
  const ctx={storageUri:{scheme:'file',fsPath:'/tmp/fictional-store'},extensionPath:'',extensionUri:{fsPath:''},globalState:{get:(k,d)=>store.has(k)?store.get(k):d,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,d)=>d},subscriptions:[]};
  let usageCalls=0;
  const account={snapshot:()=>({status:'signedIn',plan:'Fixture Plan',model:'fixture/model'}),ready:async()=>{},dispose(){},binding:()=>({}),
    usage:async()=>{usageCalls++;return{balanceUsd:7.5,rpmLimit:30};}};
  const h=new Controller(ctx,v,{account});
  h.syncPrivacy=()=>false;
  await Promise.all([h.openUsage(),h.openUsage()]);
  assert.equal(usageCalls,1,'overlapping Usage commands share one fetch');
  assert.equal(picks.length,1);
  assert.ok(picks[0].some(r=>r.label==='Balance'));
  assert.equal(h.usageRun,null);
  h.dispose();
});
test('Settings command opens preview settings; Settings Window keeps the account menu',async()=>{
  const opened=[];
  const account={snapshot:()=>({status:'signedOut',method:'account'}),ready:async()=>{},dispose(){},binding:()=>({}),
    openSettings:async()=>{opened.push('settings');return true;}};
  const ctx={storageUri:{scheme:'file',fsPath:'/tmp/fictional-store'},extensionPath:'',extensionUri:{fsPath:''},globalState:{get:(k,d)=>d,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,d)=>d},subscriptions:[]};
  const v={env:{},workspace:{isTrusted:false,workspaceFolders:[],getConfiguration:()=>({get:(k,f)=>f})},window:{showInformationMessage:async()=>{},showQuickPick:async()=>undefined}};
  const h=new Controller(ctx,v,{account});
  h.syncPrivacy=()=>false;
  await h.openSettingsWindow();
  assert.deepEqual(opened,['settings']);
  h.dispose();
  // A failing openSettings surface must not throw out of the command.
  const bad=new Controller(ctx,v,{account:{...account,openSettings:async()=>{throw Error('boom');}}});
  bad.syncPrivacy=()=>false;bad.view={visible:true,webview:{postMessage:async()=>true}};
  await bad.openSettingsWindow();
  assert.match(bad.error,/could not be opened/);
  bad.dispose();
});
test('finished turns record gateway counts, labelled estimates, or nothing when tracking is off',async()=>{
  const store=new Map(),writes=[];
  const worker={dead:false,close(){},request:async(op,fields)=>{
    if(op==='begin')return{turn:1,state:{entries:[{role:'user',text:fields.text}],omitted:0},messages:[{role:'system',content:'s'},{role:'user',content:fields.text}]};
    if(op==='finish')return{state:{entries:[{role:'user',text:'u'},{role:'assistant',text:'r'}],omitted:0}};
    throw Error('unexpected '+op);
  }};
  let tracking=true,next='real';
  const v={env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:'/fictional/project',toString:()=>'file:///fictional/project'}}],
    getConfiguration:section=>{assert.equal(section,'sleepycoderust');return{get:(k,f)=>k==='trackUsage'?tracking:f};}},
    window:{state:{focused:true},showInformationMessage:async()=>{}}};
  const ctx={storageUri:{scheme:'file',fsPath:'/fictional/storage'},extensionPath:'',extensionUri:{fsPath:'/fictional'},globalState:{get:(k,d)=>store.has(k)?store.get(k):d,update:async(k,val)=>{store.set(k,val);writes.push(k);}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,d)=>d},subscriptions:[]};
  const account={snapshot:()=>({status:'signedIn',model:'fixture/model'}),binding:()=>({}),ready:async()=>{},dispose(){},credentials:async()=>({apiKey:'fixture-token',model:'fixture/model'})};
  const bridge={Bridge:class{constructor(){return worker;}},
    inference:async()=> next==='real'?{text:'fixture reply',usage:{input:41,output:9,total:50,cacheRead:3}}:{text:'fixture reply'},
    executable:()=>'/never'};
  const h=new Controller(ctx,v,{account,bridge,bin:'/never',notifySpawn:()=>{throw Error('no notify in test');}});
  h.syncPrivacy=()=>false;h.historyMode='private';h.view={visible:true,webview:{postMessage:async()=>true}};
  h.worker=worker;h.boot=async()=>worker;
  const log=()=>{const rows=store.get('sleepycoderust.usage')||[];return rows;};

  await h.send('first fixture message');
  assert.equal(log().length,1);
  assert.equal(log()[0].inputTokens,41);assert.equal(log()[0].outputTokens,9);assert.equal(log()[0].cacheReadTokens,3);
  assert.equal(log()[0].estimated,undefined);assert.ok(log()[0].model==='fixture/model');
  assert.ok(!JSON.stringify(log()).includes('first fixture')&&!JSON.stringify(log()).includes('fixture reply')&&!JSON.stringify(log()).includes('fixture-token'));

  next='estimate';
  await h.send('second fixture message with more chars');
  assert.equal(log().length,2);
  assert.equal(log()[1].estimated,true);
  assert.ok(log()[1].inputTokens>0&&log()[1].outputTokens>0);

  tracking=false;
  await h.send('third fixture message');
  assert.equal(log().length,2,'tracking off records nothing');

  tracking=true;h.historyMode='sessionOnly';
  await h.send('session-only fixture message');
  assert.equal(log().length,2,'session-only chat writes nothing to any store');

  assert.ok(writes.every(k=>k==='sleepycoderust.usage'),'only the preview key is written');
  assert.ok(!store.has('sleepycode.usage'),'stable key untouched');
  h.dispose();
});
test('finished turns capture a per-turn checkpoint in private mode only, never session-only',async()=>{
  const d=await realpath(await mkdtemp(path.join(os.tmpdir(),'sleepy-ckpt-ctrl-')));
  try{
    const {execFile}=require('node:child_process');
    const git=(args)=>new Promise((res,rej)=>execFile('git',args,{cwd:d,env:{...process.env,GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'safe.directory',GIT_CONFIG_VALUE_0:'*'}},(e,o,se)=>e?rej(new Error(se||e.message)):res(o)));
    await git(['init','-q']);await git(['config','user.email','fixture@example.com']);await git(['config','user.name','Fixture']);
    await writeFile(path.join(d,'a.txt'),'one\n');await git(['add','-A']);await git(['commit','-qm','one']);
    const store=new Map();
    const worker={dead:false,close(){},request:async(op,fields)=>{
      if(op==='begin')return{turn:1,state:{entries:[{role:'user',text:fields.text}],omitted:0},messages:[{role:'system',content:'s'},{role:'user',content:fields.text}]};
      if(op==='finish')return{state:{entries:[{role:'user',text:'u'},{role:'assistant',text:'r'}],omitted:0}};
      throw Error('unexpected '+op);
    }};
    const v={env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:d,toString:()=>'file://'+d}}],
      getConfiguration:()=>({get:(k,f)=>f})},
      window:{state:{focused:true},showInformationMessage:async()=>{}}};
    const ctx={storageUri:{scheme:'file',fsPath:path.join(d,'storage')},extensionPath:'',extensionUri:{fsPath:d},globalState:{get:(k,def)=>store.has(k)?store.get(k):def,update:async(k,val)=>{store.set(k,val);}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
    const account={snapshot:()=>({status:'signedIn',model:'fixture/model'}),binding:()=>({}),ready:async()=>{},dispose(){},credentials:async()=>({apiKey:'fixture-token',model:'fixture/model'})};
    const bridge={Bridge:class{constructor(){return worker;}},inference:async()=>({text:'fixture reply'}),executable:()=>'/never'};
    const h=new Controller(ctx,v,{account,bridge,bin:'/never'});
    h.syncPrivacy=()=>false;h.view={visible:true,webview:{postMessage:async()=>true}};
    h.worker=worker;h.boot=async()=>worker;
    const until=async(fn)=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));}assert.fail('per-turn checkpoint did not land');};

    h.historyMode='sessionOnly';
    await h.send('session-only fixture');
    await new Promise(r=>setTimeout(r,150));
    let refs=await git(['for-each-ref','refs/sleepycoderust/checkpoints','--format=%(refname)']);
    assert.equal(refs.trim(),'', 'session-only turn captures nothing');

    h.historyMode='private';
    await h.send('private fixture message');
    await until(()=>[...store.keys()].some(k=>k.startsWith('sleepycoderust.checkpointManifest')));
    refs=await git(['for-each-ref','refs/sleepycoderust/checkpoints','--format=%(refname)']);
    assert.match(refs,/refs\/sleepycoderust\/checkpoints\/[0-9a-f]{40}/);
    h.dispose();
  }finally{await rm(d,{recursive:true,force:true});}
});
test('skill index injects on send only when opted in, and never persists into state',async()=>{
  const d=await realpath(await mkdtemp(path.join(os.tmpdir(),'sleepy-skill-send-')));
  try{
    const {mkdir}=require('node:fs/promises');
    const skillsDir=path.join(d,'storage','skills','acme--skills','review');
    await mkdir(skillsDir,{recursive:true});
    await writeFile(path.join(skillsDir,'SKILL.md'),'---\nname: Review\ndescription: Checks code\n---\nSECRET BODY TEXT\n');
    const begins=[];
    const worker={dead:false,close(){},request:async(op,fields)=>{
      if(op==='begin'){begins.push(fields);return{turn:1,state:{entries:[{role:'user',text:fields.text}],omitted:0},messages:[{role:'system',content:'s'},{role:'user',content:fields.text}]};}
      if(op==='finish')return{state:{entries:[{role:'user',text:'u'},{role:'assistant',text:'ok'}],omitted:0}};
      throw Error('unexpected '+op);
    }};
    let skillOn=false;
    const fakeV={
      env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:d,toString:()=>'file://'+d}}],
        getConfiguration:section=>{assert.equal(section,'sleepycoderust');return{get:(k,f)=>k==='skillContext'?skillOn:f};}},
      window:{state:{focused:false},showInformationMessage:async()=>{},showWarningMessage:async()=>undefined},
    };
    const ctx={storageUri:{scheme:'file',fsPath:path.join(d,'storage')},globalStorageUri:{scheme:'file',fsPath:path.join(d,'storage')},extensionPath:'',extensionUri:{fsPath:d},globalState:{get:(k,def)=>def,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
    const account={snapshot:()=>({status:'signedIn',model:'fixture/model'}),binding:()=>({}),ready:async()=>{},dispose(){},credentials:async()=>({apiKey:'fixture-token',model:'fixture/model'})};
    const bridge={Bridge:class{constructor(){return worker;}},inference:async()=>'fixture reply',account:async()=>{throw Error('unexpected');},executable:()=>'/never'};
    const h=new Controller(ctx,fakeV,{account,bridge:bridge,bin:'/never'});
    h.syncPrivacy=()=>false;h.historyMode='sessionOnly';h.view={visible:true,webview:{postMessage:async()=>true}};
    h.worker=worker;h.boot=async()=>worker;
    await h.send('hello fixture');
    assert.equal(begins[0].skill_context,undefined,'disabled setting injects nothing');
    skillOn=true;
    await h.send('second fixture');
    assert.match(begins[1].skill_context,/Review: Checks code/);
    assert.ok(!begins[1].skill_context.includes('SECRET BODY'),'bodies never injected');
    assert.ok(!JSON.stringify(h.base).includes('Review: Checks code'),'index is ephemeral, not transcript state');
    h.dispose();
  }finally{await rm(d,{recursive:true,force:true});}
});
test('leading @agent routes a custom agent prompt as ephemeral data and strips the token',async()=>{
  const store=new Map([['sleepycoderust.customAgents',[{id:'coach',name:'Coach',prompt:'Be terse and concrete.'}]]]);
  const begins=[];
  const worker={dead:false,close(){},request:async(op,fields)=>{
    if(op==='begin'){begins.push(fields);return{turn:1,state:{entries:[{role:'user',text:fields.text}],omitted:0},messages:[{role:'system',content:'s'},{role:'user',content:fields.text}]};}
    if(op==='finish')return{state:{entries:[{role:'user',text:'u'},{role:'assistant',text:'ok'}],omitted:0}};
    throw Error('unexpected '+op);
  }};
  const v={env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:'/fictional/project',toString:()=>'file:///fictional/project'}}],
    getConfiguration:()=>({get:(k,f)=>f})},
    window:{state:{focused:true},showInformationMessage:async()=>{}}};
  const ctx={storageUri:{scheme:'file',fsPath:'/fictional/storage'},extensionPath:'',extensionUri:{fsPath:'/fictional'},globalState:{get:(k,d)=>store.has(k)?store.get(k):d,update:async(k,val)=>{store.set(k,val);}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,d)=>d},subscriptions:[]};
  const account={snapshot:()=>({status:'signedIn',model:'fixture/model'}),binding:()=>({}),ready:async()=>{},dispose(){},credentials:async()=>({apiKey:'fixture-token',model:'fixture/model'})};
  const bridge={Bridge:class{constructor(){return worker;}},inference:async()=>({text:'fixture reply'}),executable:()=>'/never'};
  const h=new Controller(ctx,v,{account,bridge,bin:'/never'});
  h.syncPrivacy=()=>false;h.historyMode='sessionOnly';h.view={visible:true,webview:{postMessage:async()=>true}};
  h.worker=worker;h.boot=async()=>worker;

  await h.send('@coach summarize the fixture');
  assert.equal(begins[0].text,'@coach summarize the fixture','session-only chat reads no store, so no routing');
  assert.equal(begins[0].agent_context,undefined);
  h.historyMode='private';
  await h.send('@coach summarize the fixture');
  assert.equal(begins[1].text,'summarize the fixture','mention token stripped before begin');
  assert.match(begins[1].agent_context,/Be terse and concrete/);
  assert.ok(!JSON.stringify(h.base).includes('Be terse'),'agent prompt never persisted');
  assert.ok(!JSON.stringify(h.base).includes('@coach'),'stripped text is what is stored');

  await h.send('@unknown hello there');
  assert.equal(begins[2].text,'@unknown hello there','unmatched mention stays literal');
  assert.equal(begins[2].agent_context,undefined);

  await h.send('please ask @coach later');
  assert.equal(begins[3].agent_context,undefined,'mid-message mentions never route');
  h.dispose();
});
test('preview hooks gate sends and edits in private mode only',async()=>{
  const store=new Map([['sleepycoderust.hooks',[{id:'h1',name:'Block deploy',event:'onMessage',action:'block',message:'No deploys from chat.',matcher:{contains:'deploy'},enabled:true}]]]);
  let credentials=0,inferences=0;
  const worker={dead:false,close(){},request:async(op,fields)=>{
    if(op==='begin')return{turn:1,state:{entries:[{role:'user',text:fields.text}],omitted:0},messages:[{role:'system',content:'s'},{role:'user',content:fields.text}]};
    if(op==='finish')return{state:{entries:[{role:'user',text:'u'},{role:'assistant',text:'ok'}],omitted:0}};
    throw Error('unexpected '+op);
  }};
  const v={env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:'/fictional/project',toString:()=>'file:///fictional/project'}}],
    getConfiguration:()=>({get:(k,f)=>f})},
    window:{state:{focused:true},showInformationMessage:async()=>{},showWarningMessage:async()=>undefined}};
  const ctx={storageUri:{scheme:'file',fsPath:'/fictional/storage'},extensionPath:'',extensionUri:{fsPath:'/fictional'},globalState:{get:(k,d)=>store.has(k)?store.get(k):d,update:async(k,val)=>{store.set(k,val);}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,d)=>d},subscriptions:[]};
  const account={snapshot:()=>({status:'signedIn',model:'fixture/model'}),binding:()=>({}),ready:async()=>{},dispose(){},credentials:async()=>{credentials++;return{apiKey:'fixture-token',model:'fixture/model'};}};
  const bridge={Bridge:class{constructor(){return worker;}},inference:async()=>{inferences++;return{text:'fixture reply'};},executable:()=>'/never'};
  const h=new Controller(ctx,v,{account,bridge,bin:'/never'});
  h.syncPrivacy=()=>false;h.view={visible:true,webview:{postMessage:async()=>true}};
  h.worker=worker;h.boot=async()=>worker;

  h.historyMode='sessionOnly';
  await h.send('please deploy the fixture');
  assert.equal(inferences,1,'session-only chat enforces no hooks and reads no store');

  h.historyMode='private';
  await h.send('please deploy the fixture');
  assert.match(h.error,/Blocked by a preview hook/);
  assert.equal(inferences,1,'blocked turn never reaches inference');

  await h.send('summarize the fixture');
  assert.equal(inferences,2,'non-matching turn proceeds');

  // Warn lifecycle notice surfaces without cancelling.
  store.set('sleepycoderust.hooks',[{id:'h2',name:'Note endings',event:'onAgentEnd',action:'warn',message:'Turn finished (hook).',enabled:true}]);
  await h.send('another fixture question');
  assert.equal(inferences,3);
  assert.equal(h.notice,'Turn finished (hook).');
  h.dispose();
});
test('scheduled runner uses the normal send path and skips while busy or non-private',async()=>{
  const sends=[];
  const worker={dead:false,close(){},request:async(op,fields)=>{
    if(op==='begin'){sends.push(fields.text);return{turn:1,state:{entries:[{role:'user',text:fields.text}],omitted:0},messages:[{role:'system',content:'s'},{role:'user',content:fields.text}]};}
    if(op==='finish')return{state:{entries:[{role:'user',text:'u'},{role:'assistant',text:'ok'}],omitted:0}};
    throw Error('unexpected '+op);
  }};
  const v={env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:'/fictional/project',toString:()=>'file:///fictional/project'}}],
    getConfiguration:()=>({get:(k,f)=>f})},
    window:{state:{focused:true},showInformationMessage:async()=>{},showWarningMessage:async()=>undefined}};
  const ctx={storageUri:{scheme:'file',fsPath:'/fictional/storage'},extensionPath:'',extensionUri:{fsPath:'/fictional'},globalState:{get:(k,d)=>d,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,d)=>d},subscriptions:[]};
  const account={snapshot:()=>({status:'signedIn',model:'fixture/model'}),binding:()=>({}),ready:async()=>{},dispose(){},credentials:async()=>({apiKey:'fixture-token',model:'fixture/model'})};
  const bridge={Bridge:class{constructor(){return worker;}},inference:async()=>({text:'fixture reply'}),executable:()=>'/never'};
  const h=new Controller(ctx,v,{account,bridge,bin:'/never'});
  h.syncPrivacy=()=>false;h.view={visible:true,webview:{postMessage:async()=>true}};
  h.worker=worker;h.boot=async()=>worker;
  const task={id:'t1',name:'Morning',prompt:'summarize the fixture status',enabled:true};

  h.historyMode='sessionOnly';
  assert.equal(await h.runScheduledTask(task),false,'session-only never runs scheduled prompts');
  assert.deepEqual(sends,[]);

  h.historyMode='private';
  assert.equal(await h.runScheduledTask(task),true,'private mode admits through the normal path');
  assert.deepEqual(sends,['summarize the fixture status']);

  h.job={abort:new AbortController(),id:'busy',epoch:h.historyEpoch};
  assert.equal(await h.runScheduledTask(task),false,'busy host skips instead of queueing');
  assert.equal(sends.length,1);
  h.job=null;
  h.dispose();
});
test('project memory injects on send only when enabled and trusted, and never persists into state',async()=>{
  const d=await realpath(await mkdtemp(path.join(os.tmpdir(),'sleepy-mem-send-')));
  try{
    await writeFile(path.join(d,'.sleepycode-memory-marker.txt'),'placeholder').catch(()=>{});
    const {mkdir}=require('node:fs/promises');await mkdir(path.join(d,'.sleepycode'),{recursive:true});
    await writeFile(path.join(d,'.sleepycode','memory.md'),'durable fixture decision\n');
    const begins=[];
    const worker={dead:false,close(){},request:async(op,fields)=>{
      if(op==='begin'){begins.push(fields);return{turn:1,state:{entries:[{role:'user',text:fields.text}],omitted:0},messages:[{role:'system',content:'s'},{role:'user',content:fields.text}]};}
      if(op==='finish')return{state:{entries:[{role:'user',text:fields.text||'x'},{role:'assistant',text:'ok'}],omitted:0}};
      throw Error('unexpected '+op);
    }};
    let memoryOn=false;
    const fakeV={
      env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:d,toString:()=>'file://'+d}}],
        getConfiguration:section=>{assert.equal(section,'sleepycoderust');return{get:(k,f)=>k==='memoryContext'?memoryOn:f};}},
      window:{state:{focused:false},showInformationMessage:async()=>{},showWarningMessage:async()=>undefined},
    };
    const ctx={storageUri:{scheme:'file',fsPath:path.join(d,'storage')},extensionPath:'',extensionUri:{fsPath:d},globalState:{get:(k,def)=>def,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
    const account={snapshot:()=>({status:'signedIn',model:'fixture/model'}),binding:()=>({}),ready:async()=>{},dispose(){},credentials:async()=>({apiKey:'fixture-token',model:'fixture/model'})};
    const bridge={Bridge:class{constructor(){return worker;}},inference:async()=> 'fixture reply',account:async()=>{throw Error('unexpected');},executable:()=>'/never'};
    const h=new Controller(ctx,fakeV,{account,bridge:bridge,bin:'/never'});
    h.syncPrivacy=()=>false;h.historyMode='sessionOnly';h.view={visible:true,webview:{postMessage:async()=>true}};
    h.worker=worker;h.boot=async()=>worker;
    await h.send('hello fixture');
    assert.equal(begins.length,1);
    assert.equal(begins[0].memory_context,undefined,'disabled setting injects nothing');
    memoryOn=true;
    await h.send('second fixture');
    assert.equal(begins.length,2);
    assert.match(begins[1].memory_context,/durable fixture decision/);
    assert.ok(!JSON.stringify(h.base).includes('durable fixture decision'),'memory is ephemeral context, not transcript state');
    fakeV.env.remoteName='ssh-remote';
    await h.send('third fixture');
    assert.equal(begins.at(-1).memory_context,undefined,'remote workspaces inject nothing');
    h.dispose();
  }finally{await rm(d,{recursive:true,force:true});}
});
test('Controller Index command is presentation-scoped and single-flight',async()=>{
  const d=await realpath(await mkdtemp(path.join(os.tmpdir(),'sleepy-idx-')));
  try{
    const {mkdir}=require('node:fs/promises');await mkdir(path.join(d,'src'),{recursive:true});
    await writeFile(path.join(d,'src','a.ts'),"import {b} from './b';\nexport function alpha() {}\n");
    await writeFile(path.join(d,'src','b.ts'),'export class Beta {}\n');
    const picks=[],infos=[];
    const v={version:'1.99.0',env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:d,toString:()=>'file://'+d}}],getConfiguration:()=>({get:(k,f)=>f})},
      window:{state:{focused:false},showInformationMessage:async m=>{infos.push(m);},showQuickPick:async items=>{picks.push(items);return undefined;}}};
    const ctx={storageUri:{scheme:'file',fsPath:path.join(d,'storage')},extensionPath:'',extensionUri:{fsPath:d},globalState:{get:(k,def)=>def,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
    const h=new Controller(ctx,v,{account:{snapshot:()=>({status:'signedOut'}),ready:async()=>{},dispose(){},binding:()=>undefined}});
    h.syncPrivacy=()=>false;
    await Promise.all([h.openIndex(),h.openIndex()]);
    assert.equal(picks.length,1,'overlapping Index commands share one scan view');
    assert.ok(picks[0].some(r=>/files indexed/.test(r.label)));
    assert.ok(!JSON.stringify(picks[0]).includes('alpha() {}'),'file content is not retained or displayed');
    assert.equal(h.indexRun,null);
    h.dispose();
  }finally{await rm(d,{recursive:true,force:true});}
});
test('Controller Agents command is presentation-scoped, single-flight, and starts nothing by itself',async()=>{
  const picks=[],infos=[];
  const v={version:'1.99.0',env:{},workspace:{isTrusted:false,workspaceFolders:[],getConfiguration:()=>({get:(k,f)=>f})},
    window:{state:{focused:false},showInformationMessage:async m=>{infos.push(m);},showQuickPick:async items=>{picks.push(items);return items.find(r=>r.id==='review');}}};
  const ctx={storageUri:{scheme:'file',fsPath:'/tmp/fictional-store'},extensionPath:'',extensionUri:{fsPath:''},globalState:{get:(k,def)=>def,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
  const h=new Controller(ctx,v,{account:{snapshot:()=>({status:'signedIn'}),ready:async()=>{},dispose(){},binding:()=>undefined}});
  h.syncPrivacy=()=>false;
  await Promise.all([h.openAgents(),h.openAgents()]);
  assert.equal(picks.length,1,'overlapping roster commands share one picker');
  assert.ok(picks[0].some(r=>r.id==='plan')&&picks[0].some(r=>r.id==='default'));
  assert.equal(h.agentsRun,null);
  assert.ok(!h.job,'roster alone starts no run');
  assert.match(infos.at(-1),/starts nothing/);
  h.dispose();
});
test('Controller Worktrees command is presentation-scoped and single-flight',async()=>{
  const picks=[],infos=[];
  const {EventEmitter}=require('node:events'),{PassThrough}=require('node:stream');
  const fakeSpawn=()=>{
    const child=new EventEmitter();
    child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.kill=()=>{};
    process.nextTick(()=>{child.stdout.write('worktree /repo/main\nHEAD abcdef0123456789\nbranch refs/heads/main\n');child.stdout.end();child.emit('close',0);});
    return child;
  };
  const v={version:'1.99.0',env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:'/repo',toString:()=>'file:///repo'}}],getConfiguration:()=>({get:(k,f)=>f})},
    window:{state:{focused:false},showInformationMessage:async m=>{infos.push(m);},showQuickPick:async items=>{picks.push(items);return undefined;}}};
  const ctx={storageUri:{scheme:'file',fsPath:'/tmp/fictional-store'},extensionPath:'',extensionUri:{fsPath:''},globalState:{get:(k,def)=>def,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
  const h=new Controller(ctx,v,{account:{snapshot:()=>({status:'signedOut'}),ready:async()=>{},dispose(){},binding:()=>undefined},gitSpawn:fakeSpawn});
  h.syncPrivacy=()=>false;
  await Promise.all([h.openWorktrees(),h.openWorktrees()]);
  assert.equal(picks.length,1,'overlapping Worktrees commands share one listing');
  assert.ok(picks[0].some(r=>/main/.test(r.description)));
  assert.ok(!JSON.stringify(picks[0]).includes('/repo/'),'rows carry no full paths');
  assert.equal(h.worktreesRun,null);
  h.dispose();
});
test('Controller Tasks command is presentation-scoped, single-flight, and starts no run',async()=>{
  const picks=[];
  const v={version:'1.99.0',env:{},workspace:{isTrusted:false,workspaceFolders:[],getConfiguration:()=>({get:(k,f)=>f})},
    window:{state:{focused:false},showInformationMessage:async()=>{},showQuickPick:async items=>{picks.push(items);return undefined;},showInputBox:async()=>undefined,showWarningMessage:async()=>undefined}};
  const ctx={storageUri:{scheme:'file',fsPath:'/tmp/fictional-store'},extensionPath:'',extensionUri:{fsPath:''},globalState:{get:(k,def)=>def,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
  const h=new Controller(ctx,v,{account:{snapshot:()=>({status:'signedOut'}),ready:async()=>{},dispose(){},binding:()=>undefined}});
  h.syncPrivacy=()=>false;
  await Promise.all([h.openTasks(),h.openTasks()]);
  assert.equal(picks.length,1,'overlapping Tasks commands share one roster');
  assert.ok(picks[0].some(r=>r.action==='add'||r.action==='scheduler'),'roster offers rule/scheduler actions');
  assert.equal(h.tasksRun,null);
  assert.ok(!h.job,'roster alone starts no run');
  h.dispose();
});
test('Controller Checkpoints command is presentation-scoped and single-flight',async()=>{
  const picks=[],infos=[];
  const v={version:'1.99.0',env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:{scheme:'file',authority:'',fsPath:'/fixture/repo',toString:()=>'file:///fixture/repo'}}],getConfiguration:()=>({get:(k,f)=>f})},
    window:{state:{focused:false},showInformationMessage:async m=>{infos.push(m);},showQuickPick:async items=>{picks.push(items);return undefined;},showWarningMessage:async()=>undefined}};
  const ctx={storageUri:{scheme:'file',fsPath:'/tmp/fictional-store'},extensionPath:'',extensionUri:{fsPath:''},globalState:{get:(k,def)=>def,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
  let gitCalls=0;
  const fakeSpawn=()=>{
    gitCalls++;
    const {EventEmitter}=require('node:events'),{PassThrough}=require('node:stream');
    const child=new EventEmitter();
    child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.kill=()=>{};
    process.nextTick(()=>{child.stdout.end();child.emit('close',128);});
    return child;
  };
  const h=new Controller(ctx,v,{account:{snapshot:()=>({status:'signedOut'}),ready:async()=>{},dispose(){},binding:()=>undefined},gitSpawn:fakeSpawn});
  h.syncPrivacy=()=>false;
  await Promise.all([h.openCheckpoints(),h.openCheckpoints()]);
  assert.equal(picks.length,0,'non-repository explains instead of picking');
  assert.match(infos.at(-1),/not a Git repository/);
  assert.equal(h.checkpointsRun,null);
  h.dispose();
});
test('Controller Marketplace command is presentation-scoped and single-flight',async()=>{
  const d=await realpath(await mkdtemp(path.join(os.tmpdir(),'sleepy-market-ctl-')));
  try{
    const picks=[],infos=[];
    const v={version:'1.99.0',env:{},workspace:{isTrusted:false,workspaceFolders:[],getConfiguration:()=>({get:(k,f)=>f})},
      window:{state:{focused:false},showInformationMessage:async m=>{infos.push(m);},showQuickPick:async items=>{picks.push(items);return items[0];},showInputBox:async()=>undefined,showWarningMessage:async()=>undefined}};
    const ctx={storageUri:{scheme:'file',fsPath:path.join(d,'storage')},globalStorageUri:{fsPath:d},extensionPath:'',extensionUri:{fsPath:d},globalState:{get:(k,def)=>def,update:async()=>{}},secrets:{get:async()=>{throw Error('unexpected');}},workspaceState:{get:(k,def)=>def},subscriptions:[]};
    const h=new Controller(ctx,v,{account:{snapshot:()=>({status:'signedOut'}),ready:async()=>{},dispose(){},binding:()=>undefined}});
    h.syncPrivacy=()=>false;
    await Promise.all([h.openMarketplace(),h.openMarketplace()]);
    assert.equal(picks.length,1,'overlapping Marketplace commands share one viewer');
    assert.ok(picks[0].some(r=>r.action==='install'));
    assert.equal(h.marketplaceRun,null);
    h.dispose();
  }finally{await rm(d,{recursive:true,force:true});}
});
