'use strict';
// Real host Controller + real Rust "serve". ONLY the VS Code UI/API and provider
// are fakes. No normal profile, model service, credentials or tty are accessed.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),Module=require('node:module');
const tmpdir=os.tmpdir(),bin=path.resolve(process.argv[2]||'');
if(!process.argv[2])throw Error('usage: host-native.cjs /path/to/sleepycore');
const orig=Module._load;Module._load=function(name,...args){return name==='vscode'?{}:orig.call(this,name,...args);};
const {Controller}=require('../host/extension.cjs'),real=require('../host/bridge.cjs');
Module._load=orig;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(test,name,ms=4000,interval=5)=>{const t=Date.now();while(!test()){if(Date.now()-t>ms)throw Error('timeout: '+name);await delay(interval);}};
const uri=p=>({scheme:'file',fsPath:p,path:p,toString:()=>p});
function makeView(){
  let receive,closed;const frames=[];
  const widget={visible:true,onDidDispose(fn){closed=fn;return{dispose(){}};},
    webview:{options:{},html:'',cspSource:'https://fixture.invalid',
      asWebviewUri(){return{toString:()=>'https://fixture.invalid/resource'};},
      onDidReceiveMessage(fn){receive=fn;return{dispose(){}};},
      postMessage(s){frames.push(s);if(frames.length>40)frames.shift();return Promise.resolve(true);}}};
  return {widget,frames,last:()=>frames.at(-1),send:m=>{const f=frames.findLast(x=>x.type==='state');return receive({threadId:f?.threadId||0,historyViewId:f?.historyViewId,historyEpoch:f?.historyEpoch,...m});},close:()=>closed?.()};
}
(async()=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(tmpdir,'sleepycode-native-fixture-')));
  let c,restored;const workers=[],calls=[],edited=[],secretReads=[],dialogs=[];
  const syntheticKey='test-only-key-that-is-never-sent';
  globalThis.fetch=async()=>{throw Error('Network not part of this fixture');};
  class ObservedBridge extends real.Bridge {
    constructor(p){assert.equal(p,bin);super(p);workers.push(this);}
  }
  const binding={};const deps={bin,account:{historyScope:()=>'e19d10b7-e67c-4f8f-8ba2-9e2ed348ce33',binding:()=>binding,snapshot:()=>({status:'signedIn',model:'fixture-model',method:'account'}),ready:async()=>{},dispose(){},credentials:async()=>({apiKey:syntheticKey,model:'fixture-model'})},bridge:{Bridge:ObservedBridge,
    inference(p,payload,signal,onPartial){assert.equal(p,bin);assert.equal(payload.api_key,syntheticKey);assert.equal(payload.model,'fixture-model');return new Promise((resolve,reject)=>calls.push({signal,onPartial,resolve,reject,payload}));}}};
  try{
    const context={extensionUri:uri(path.dirname(__dirname)),extensionPath:path.dirname(path.dirname(__dirname)),storageUri:uri(root),
      globalState:{get(_k,def){return def;}},secrets:{async get(k){secretReads.push(k);throw Error('Not in this synthetic fixture');}}};
    let body='const onlySelectedSource = 1;';
    const doc={uri:uri('/fixture/selection.ts'),version:1,isClosed:false,offsetAt:p=>p.character,getText:()=>body};
    const editor={document:doc,selection:{isEmpty:false,start:{line:0,character:0},end:{line:0,character:body.length}},
      async edit(){edited.push(1);return true;}};
    const sdk={Range:class{constructor(start,end){this.start=start;this.end=end;}},Uri:{parse:uri,joinPath:(a,...p)=>uri(path.join(a.fsPath,...p)),from:o=>({toString:()=>JSON.stringify(o)})},
      workspace:{isTrusted:true,workspaceFolders:[{uri:uri('/fixture')}],getConfiguration:()=>({get:(_k,f)=>f}),getWorkspaceFolder:()=>({uri:uri('/fixture')})},
      window:{activeTextEditor:editor,async showWarningMessage(...args){dialogs.push(args[0]);return undefined;}},
      commands:{async executeCommand(){throw Error('Stale edits must be rejected before opening the diff.');}}};
    c=new Controller(context,sdk,deps);
    let view=makeView();c.resolveWebviewView(view.widget);view.send({type:'ready'});
    await until(()=>view.last()?.type==='state','first ready');
    assert.equal(secretReads.length,0);assert.equal(workers.length,0);assert.equal(calls.length,0);
    assert.equal((await fs.readdir(root)).length,0);
    view.send({type:'send',text:'First synthetic question'});
    await until(()=>calls.length===1,'first send');
    assert.equal(workers.length,1);
    const firstFrame=view.frames.findLast(f=>f.type==='state'&&f.entries?.at(-1)?.text==='First synthetic question');
    const firstId=firstFrame?.streamId;
    assert.equal(typeof firstId,'string');assert.ok(firstId);
    let maxPartialBytes=0;
    const checkPartial=(frame,id,value)=>{
      assert.deepEqual(frame,{type:'partial',streamId:id,partial:value,historyViewId:c.historyViewId,historyEpoch:c.historyEpoch},'stream frame must not replay entries or any other state');
      maxPartialBytes=Math.max(maxPartialBytes,Buffer.byteLength(JSON.stringify(frame)));
    };
    calls[0].onPartial('first ');await until(()=>view.last()?.partial==='first ','partial response');
    checkPartial(view.last(),firstId,'first ');
    calls[0].onPartial('words');await until(()=>view.last()?.partial==='first words','accumulated streamed chunks');
    checkPartial(view.last(),firstId,'first words');
    // If the model emits many chunks before the webview can acknowledge, at most
    // the current and the coalesced frame should be sent, with every byte present.
    const burstOffset=view.frames.length;
    for(let i=0;i<48;i++)calls[0].onPartial('!');
    const burstText='first words'+'!'.repeat(48);
    await until(()=>view.last()?.partial===burstText,'coalesced stream');
    const burst=view.frames.slice(burstOffset);
    assert.ok(burst.length>=1&&burst.length<=2);
    for(const frame of burst){assert.ok(burstText.startsWith(frame.partial));checkPartial(frame,firstId,frame.partial);}
    // Destroy and recreate the renderer several times during a live turn.
    const staleView=view;
    for(let i=0;i<5;i++) {
      view.close();view=makeView();c.resolveWebviewView(view.widget);view.send({type:'ready'});
      await until(()=>view.last()?.busy===true&&view.last().partial===burstText&&view.last().streamId===firstId,'ready restored busy');assert.equal(workers.length,1);assert.equal(calls.length,1);
    }
    staleView.send({type:'cancel'});assert.equal(calls[0].signal.aborted,false);
    view.send({type:'cancel'});await until(()=>calls[0].signal.aborted,'cancel');
    await until(()=>workers[0].child.exitCode!==null||workers[0].child.signalCode!==null,'old Rust worker exit');
    view.send({type:'send',text:'Second synthetic question'});
    await until(()=>calls.length===2,'replacement turn');assert.equal(workers.length,2);
    calls[0].onPartial('obsolete');calls[0].resolve('OBSOLETE');
    const secondId=view.frames.findLast(f=>f.type==='state'&&f.entries?.at(-1)?.text==='Second synthetic question')?.streamId;
    assert.equal(typeof secondId,'string');assert.ok(secondId);assert.notEqual(secondId,firstId);
    calls[1].onPartial('fresh');await until(()=>view.last()?.partial==='fresh','new stream');
    checkPartial(view.last(),secondId,'fresh');
    calls[1].resolve('Fresh answer.');await until(()=>view.last()?.entries?.at(-1)?.text==='Fresh answer.' && !view.last().busy,'new completion');
    assert.ok(!JSON.stringify(c.base).includes('OBSOLETE'));
    // Attach a fictional buffer, get a valid edit proposal, then change the version
    // in the mock before Apply. A stale proposal must never write to even the mock editor.
    view.send({type:'attachSelection'});await until(()=>!!c.selection,'attach');
    view.send({type:'send',text:'Suggest a replacement.'});await until(()=>calls.length===3,'edit turn');
    assert.ok(calls[2].payload.messages.at(-1).content.includes(body),'selected code not delivered to explicit fake request');
    calls[2].resolve('\x60\x60\x60ts\nreturn 2;\n\x60\x60\x60');await until(()=>!!view.last()?.proposalId,'valid proposal');
    const proposalId=view.last().proposalId;doc.version++;body='manually changed while reviewing';
    view.send({type:'apply',id:proposalId});await until(()=>!c.proposal,'stale apply rejected');assert.equal(edited.length,0);
    await c.store.running;
    const files=await fs.readdir(path.dirname(c.store.name));assert.ok(files.includes(path.basename(c.store.name)));assert.deepEqual(await fs.readdir(root),['sleepycoderust-private-v1']);
    const saved=await fs.readFile(c.store.name,'utf8');
    assert.ok(!saved.includes(syntheticKey)&&!saved.includes('onlySelectedSource')&&!saved.includes('OBSOLETE'));
    // Prove real disk restore of the current safe window needs no child.
    restored=new Controller(context,sdk,deps);const rv=makeView();
    restored.resolveWebviewView(rv.widget);rv.send({type:'ready'});await until(()=>rv.last()?.entries?.length===c.base.entries.length,'fresh controller restore');
    assert.equal(workers.length,2);assert.deepEqual(rv.last().entries,c.base.entries);
    // Real wall clock, not fake timers. Never wait on a normal user's worker.
    const idleStart=performance.now();await until(()=>!c.worker,'real idle eviction',38000,100);
    await until(()=>workers[1].child.exitCode!==null||workers[1].child.signalCode!==null,'idle worker exit');
    console.log(JSON.stringify({fixture:'controller-real-native-fake-upstream',passes:true,initialWorkers:0,activeReopens:5,
      observedWorkers:workers.length,explicitFakeProviderCalls:calls.length,staleViewIgnored:true,streamedChunksVisible:true,partialFramesWithoutTranscript:true,burstChunks:48,burstFrames:burst.length,maxPartialBytes,
      oldWorkerExitedOnCancel:true,lateReplyRejected:true,staleEditWrites:edited.length,restoredFromDisposableDisk:true,idleWaitMs:Math.round(performance.now()-idleStart)}));
  }finally{
    restored?.dispose();c?.dispose();for(const worker of workers)worker.close();
    await fs.rm(root,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
