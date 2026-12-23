'use strict';
// Source-only integration fixture. The real controller/webview route and
// profile child run; account, editor and provider are synthetic. No Rust build.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {pathToFileURL}=require('node:url'),{setTimeout:wait}=require('node:timers/promises');
const Module=require('node:module');
let Controller;
const loader=Module._load;
try{Module._load=function(n,...r){return n==='vscode'?{}:loader.call(this,n,...r);};({Controller}=require('./extension.cjs'));}
finally{Module._load=loader;}
const VAULT='f1223456-aaaa-4bbb-8ccc-000000000023',VAULT2='f1223456-aaaa-4bbb-8ccc-000000000024';
const TASK='Inspect the fictional source only.',DRAFT='Unsent ordinary draft.',ANSWER='The synthetic specialist result.',MODEL='fixture/tools',KEY='synthetic_account_not_live';
const local=p=>({scheme:'file',fsPath:p,path:p,authority:'',query:'',fragment:'',toString:()=>pathToFileURL(p).href});
class Token{
  constructor(){this.token={isCancellationRequested:false};}
  cancel(){this.token.isCancellationRequested=true;}
  dispose(){this.cancel();}
}
function defer(){let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};}
async function until(fn,label){for(let i=0;i<600;i++){if(fn())return;await wait(5);}throw Error('Timed out: '+label);}
function tool(n,id='fixture_tool',p='src'){return {tool:{id,name:n,path:p}};}
async function fixture(run,{trusted=true}={}){
  const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'sleepy-specialist-source-'));
  const ws=path.join(dir,'workspace'),store=path.join(dir,'storage');
  await fs.mkdir(ws);await fs.mkdir(path.join(ws,'src'));await fs.mkdir(store,{mode:0o700});
  const responses=[],frames=[],say=[],tasks=[],rounds=[],approvals=[],preview=[],logs=[],markers=new Map();
  const decisions=[], reviewText=[], listingCalls=[], tabs=[], providers=new Map();
  let receiver,disposed,visibility,onGrant,mode='Plan',currentTask=TASK,identity={},accountScope=VAULT,model=MODEL;
  const fake={
    responses,frames,say,tasks,rounds,approvals,preview,logs,decisions,reviewText,listingCalls,tabs,
    setRole:v=>{mode=v;},setTask:v=>{currentTask=v;},
    changeAccount(){accountScope=VAULT2;identity={};h.post();},
    changeModel(){model='fixture/other';h.post();},
    grantTrust(){assert(onGrant,'real trust grant listener');v.workspace.isTrusted=true;onGrant();},
    hide(){view.visible=false;visibility?.();},
    now:()=>frames.findLast(x=>x.type==='state'),
    emit(m,receipt=fake.now()){receiver({historyEpoch:receipt.historyEpoch,historyViewId:receipt.historyViewId,threadId:receipt.threadId,...m});},
    async done(){await until(()=>!h.job&&!fake.now()?.busy,'idle');await wait(10);},
    async start(){const first=frames.length;fake.emit({type:'chooseAgentProfile'});await until(()=>frames.slice(first).some(m=>m.busy===true),'workflow busy');}
  };
  const view={visible:true,onDidDispose(fn){disposed=fn;return{dispose(){}};},onDidChangeVisibility(fn){visibility=fn;return{dispose(){}};},
    webview:{cspSource:'https://fixture.invalid',asWebviewUri:u=>u,onDidReceiveMessage(fn){receiver=fn;return{dispose(){}};},postMessage(m){frames.push(structuredClone(m));return Promise.resolve(true);}}};
  const account={ready:async()=>{},snapshot:()=>({status:'signedIn',model,label:'Fictional account'}),historyScope:()=>accountScope,binding:()=>identity,
    credentials:async()=>{logs.push('credentials');return {apiKey:KEY,model};},dispose(){}};
  const wsFolder={uri:local(ws)};
  const v={env:{},EventEmitter:class{event(){return {dispose(){}};}fire(){}dispose(){}},Uri:{file:local,from:({scheme,path:p,query})=>({scheme,path:p,query,toString:()=>scheme+':'+p+'?'+query}),joinPath:(u,...p)=>local(path.join(u.fsPath,...p))},CancellationTokenSource:Token,
    workspace:{isTrusted:trusted,onDidGrantWorkspaceTrust(fn){onGrant=fn;return{dispose(){onGrant=undefined;}};},workspaceFolders:[wsFolder],textDocuments:[],getWorkspaceFolder:u=>u.fsPath.startsWith(ws+'/')?wsFolder:null,
      registerTextDocumentContentProvider(s,p){providers.set(s,p);return {dispose:()=>providers.delete(s)};},
      async openTextDocument(u){assert(providers.has(u.scheme));return{uri:u,languageId:'plaintext',isClosed:false,getText:()=>providers.get(u.scheme)?.provideTextDocumentContent(u)||''};},
      getConfiguration:()=>({get:(_k,fallback)=>fallback})},
    window:{
      tabGroups:{all:[{tabs}],close:async selected=>{for(const t of selected){assert.equal(t.doc.getText(),'');t.doc.isClosed=true;tabs.splice(tabs.indexOf(t),1);}return true;}},
      showTextDocument:async doc=>{tabs.push({input:{uri:doc.uri},doc});return {document:doc};},
      showQuickPick:async (items,opts)=>{assert.match(opts.title,/Choose a supervised workflow/);say.push(items.map(x=>x.label));return items.find(item=>item.label===mode);},
      showInputBox:async opts=>{tasks.push(opts.title);return currentTask;},
      showWarningMessage:async (title,opts,...buttons)=>{
        approvals.push(title);
        if(buttons.includes('Share and continue')){assert.equal(opts.modal,false);reviewText.push(tabs.at(-1).doc.getText());}
        else {assert(buttons.includes('Skip tool'));assert.equal(opts.modal,true);}
        const choice=decisions.length?await decisions.shift():'Skip tool';assert(buttons.includes(choice));return choice;
      }
    }
  };
  // Override only the OS availability test. Trust, session binding, thread,
  // root, visibility and receipt checks run unchanged in the real Controller.
  class Testing extends Controller{supportsWorkspaceAgent(){return true;}}
  const h=fake.h=new Testing({storageUri:local(store),extensionUri:local(ws),extensionPath:ws,
    workspaceState:{get:(k,d)=>markers.get(k)??d,update:async (k,x)=>markers.set(k,x)}},v,{
    account,bin:'fixture-core',bridge:{
      agentInference:async (bin,body,signal,onPartial)=>{
        assert.equal(bin,'fixture-core');assert.equal(signal.aborted,false);
        rounds.push(structuredClone(body));
        assert.equal(body.request.api_key,KEY);assert.equal(body.request.model,MODEL);
        if(!responses.length)throw Error('No scripted fake model request');
        onPartial('provisional synthetic output, never shown in the sidebar');
        const next=responses.shift();return typeof next==='function'?next():next;
      },
      listLocal:async (_bin,where,dev,ino)=>{
        assert.equal(approvals.length,1,'listing only after native local-preview choice');
        assert.equal(where,path.join(ws,'src'));assert.match(dev,/^[0-9]+$/);assert.match(ino,/^[0-9]+$/);
        listingCalls.push(where);return {complete:true,entries:[{name:'index.txt',directory:false}]};
      },},
    profileResultPreview:async (_sdk,text,{signal,stillCurrent})=>{
      assert(stillCurrent()&&!signal.aborted);
      const p={text,closed:false};preview.push(p);
      return ()=>{p.closed=true;};
    },
  });
  try{
    h.resolveWebviewView(view);receiver({type:'ready'});
    if(trusted){
      await until(()=>fake.now()?.agentAvailable,'private scope ready');
      fake.emit({type:'toggleAgentMode',enabled:true});await until(()=>fake.now()?.profileAvailable,'explicit Agent enabled');
      fake.emit({type:'draft',text:DRAFT});
    }else await until(()=>fake.now()?.historyMode==='sessionOnly','restricted scope ready');
    await run(fake);
    assert.equal((await fs.readdir(store)).length,0,'workflow must not create history or archive');
  }finally{h.dispose();disposed?.();await fs.rm(dir,{recursive:true,force:true});}
}
test('native Plan choice sends only one explicit task, opens a scoped local result, and leaves the draft/history unchanged',async()=>fixture(async f=>{
  f.responses.push({text:ANSWER});
  await f.start();await f.done();
  assert.deepEqual(f.say,[['Plan','Explore','Review']]);
  assert.deepEqual(f.tasks,['Start SleepyCode Plan']);
  assert.equal(f.rounds.length,1);
  assert.equal(f.rounds[0].profile,'plan');
  assert.deepEqual(f.rounds[0].steps,[]);
  assert.deepEqual(f.rounds[0].request.messages,[{role:'user',content:TASK}]);
  assert.deepEqual(f.preview.map(p=>p.text),['Implementation plan\n\n'+ANSWER]);
  assert.deepEqual(f.now().profileTrace,[{profile:'plan',label:'Implementation plan',action:'finished',round:1}]);
  assert.equal(f.now().profileStatus.phase,'finished');
  assert.deepEqual(f.now().entries,[]);
  assert.equal(f.h.draft,DRAFT);
  const states=JSON.stringify(f.frames);
  for(const x of [TASK,KEY,ANSWER,'provisional synthetic output'])assert(!states.includes(x));
  f.emit({type:'toggleAgentMode',enabled:false});await f.done();
  assert(f.preview[0].closed);assert(!f.now().profileTrace&&!f.now().profileStatus);
}));
test('Explore reuses real workspace tool loop, requires individual native choice, and correlates an explicit skip',async()=>fixture(async f=>{
  f.setRole('Explore');
  f.responses.push(tool('list_workspace_directory'),{text:ANSWER});
  await f.start();await f.done();
  assert.equal(f.rounds.length,2);
  assert.equal(f.rounds[0].profile,'explore');
  assert.deepEqual(f.rounds[1].steps,[{call:{id:'fixture_tool',name:'list_workspace_directory',path:'src'},result:{status:'denied'}}]);
  assert.equal(f.approvals.length,1);
  assert(f.frames.some(m=>m.profileStatus?.phase==='awaitingApproval'));
  assert.deepEqual(f.now().profileTrace.map(x=>x.action),['skipped','finished']);
  assert.equal(f.preview[0].text,'Exploration findings\n\n'+ANSWER);
  assert.equal(f.h.draft,DRAFT);
}));
for(const role of ['Plan','Review'])test(role+' refuses an out-of-role listing before any native approval or continuation',async()=>fixture(async f=>{
  f.setRole(role);f.responses.push(tool('list_workspace_directory'));
  await f.start();await f.done();
  assert.equal(f.rounds.length,1);assert.deepEqual(f.approvals,[]);assert.deepEqual(f.preview,[]);
  assert.equal(f.h.draft,DRAFT);assert.deepEqual(f.now().entries,[]);
}));
for(const [name,stop] of [
  ['Stop',f=>f.emit({type:'cancel'})],['Hide',f=>f.hide()],['Account change',f=>f.changeAccount()],['Model change',f=>f.changeModel()]
])test(name+' prevents late specialist result or transcript pollution',async()=>fixture(async f=>{
  const reply=defer();f.responses.push(()=>reply.promise);
  await f.start();await until(()=>f.rounds.length===1,'synthetic model sleeping');
  stop(f);reply.resolve({text:ANSWER});
  await f.done();
  assert.equal(f.rounds.length,1);assert.deepEqual(f.preview,[]);
  assert(!JSON.stringify(f.frames).includes(ANSWER));assert.deepEqual(f.now().entries,[]);
}));
test('forged role, task or stale scope in webview cannot open the native picker or send',async()=>fixture(async f=>{
  f.emit({type:'chooseAgentProfile',role:'explore',task:'not native'});
  f.emit({type:'chooseAgentProfile'},{...f.now(),historyEpoch:f.now().historyEpoch+1});
  await f.done();
  assert.deepEqual(f.say,[]);assert.deepEqual(f.rounds,[]);assert.equal(f.h.draft,DRAFT);
}));

test('Restricted Mode cannot start a chat/workflow, read files, or replay its action after trust is granted',async()=>fixture(async f=>{
  const old=f.now();
  assert(!old.agentAvailable&&!old.profileAvailable);
  f.emit({type:'toggleAgentMode',enabled:true});
  f.emit({type:'chooseAgentProfile'});
  f.emit({type:'send',text:TASK,agentMode:true});
  await f.done();
  assert.match(f.now().error,/Trust this workspace/);
  assert.equal(f.h.worker,undefined);assert.deepEqual(f.rounds,[]);assert.deepEqual(f.approvals,[]);assert.deepEqual(f.say,[]);assert.deepEqual(f.logs,[]);
  f.grantTrust();await until(()=>f.now().historyMode==='private'&&f.now().agentAvailable,'trusted scope ready');
  assert.notEqual(f.now().historyEpoch,old.historyEpoch);assert(!f.now().agentMode);
  f.emit({type:'toggleAgentMode',enabled:true},old);f.emit({type:'chooseAgentProfile'},old);
  await f.done();assert(!f.now().agentMode);assert.deepEqual(f.rounds,[]);assert.deepEqual(f.say,[]);
  f.emit({type:'toggleAgentMode',enabled:true});await until(()=>f.now().profileAvailable,'fresh opt-in');
  f.responses.push({text:ANSWER});await f.start();await f.done();assert.equal(f.rounds.length,1);
},{trusted:false}));

test('Explore shares exactly the displayed result on explicit consent; the next round gets only its own task and tool receipt',async()=>fixture(async f=>{
  f.setRole('Explore');const later=defer();f.decisions.push('Preview locally',later.promise);
  f.responses.push(tool('list_workspace_directory'),{text:ANSWER});
  await f.start();await until(()=>f.reviewText.length===1,'local preview open');
  assert(f.reviewText[0].includes('index.txt')&&f.reviewText[0].includes(MODEL));assert.equal(f.rounds.length,1);
  later.resolve('Share and continue');await f.done();
  assert.equal(f.rounds.length,2);const second=f.rounds[1],receipt=second.steps[0];
  assert.deepEqual(second.request.messages,[{role:'user',content:TASK}]);assert.equal(second.profile,'explore');
  assert.equal(receipt.result.status,'approved');assert(f.reviewText[0].endsWith(receipt.result.text));
  assert.deepEqual(f.listingCalls.length,1);assert.deepEqual(f.tabs,[]);
  assert.equal(f.preview.length,1);assert(!JSON.stringify(f.frames).includes('index.txt'));assert.equal(f.h.draft,DRAFT);
}));
test('thread change after local preview invalidates the receipt, even if the old Share choice resolves',async()=>fixture(async f=>{
  f.setRole('Explore');const later=defer();f.decisions.push('Preview locally',later.promise);
  f.responses.push(tool('list_workspace_directory'));await f.start();await until(()=>f.reviewText.length===1,'waiting for share');
  f.emit({type:'threads'});await until(()=>/before switching/.test(f.now()?.notice||''),'ordinary selector refuses during active review');
  assert.equal(await f.h.switchThread(2),false);assert.equal(f.rounds.length,1);
  // Model the controller resolving a different native thread snapshot while its
  // old review is outstanding; an old UI receipt is never sufficient authority.
  f.h.setThread({thread:{id:2,name:'Another fictional thread',revision:0,count:0},state:{entries:[],omitted:0,busy:false}});
  f.h.post();later.resolve('Share and continue');await f.done();await until(()=>f.tabs.length===0,'old preview closed');
  assert.equal(f.now().threadId,2);assert.equal(f.rounds.length,1);assert.deepEqual(f.preview,[]);
  assert.deepEqual(f.now().entries,[]);assert(!JSON.stringify(f.frames).includes('index.txt'));assert(!f.now().agentMode);
}));
