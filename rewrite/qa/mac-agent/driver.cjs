'use strict';
// Isolated runtime-only test. The normal profile/credentials cannot be used.
// Stub only account/provider/dialog choices; preview tabs/SDK/DOM are real.
const fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict');
const {PassThrough}=require('node:stream'),{EventEmitter}=require('node:events');
const {execFileSync}=require('node:child_process'),crypto=require('node:crypto'),vscode=require('vscode');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const PROMPT='Inspect the fictional fixture using the reviewed tools.';
const FINAL='Fixture: I reviewed the workspace listing and one saved text file.';
const PROOF='Fixture DOM observed the final tool-based reply.';
const TEXT='A synthetic text document in an isolated workspace. বাংলা\n';
const MODEL='fixture/model-with-tools',TOKEN='fictional_testing_token_not_live',VAULT='a1223456-aaaa-4bbb-8ccc-000000000023';
const ID='TahsinArafat.sleepycode-rust-preview',VIEW='sleepycode-fixture.agent';
const RESTRICTED_PROOF='Fixture DOM confirmed Restricted Mode after pressing Send.';
const STOP='fixture: no model or account network';
const apiWith=(base,props)=>Object.create(base,Object.fromEntries(Object.entries(props).map(([k,value])=>[k,{value,enumerable:true}])));
async function until(check,phase,ms=14000){
  const end=Date.now()+ms;while(Date.now()<end){const got=check();if(got)return got;await wait(25);}
  throw Error('Timed out at '+phase);
}
async function run(ctx){
  const base=await fs.realpath(path.dirname(__dirname));
  assert.match(base,/^\/private\/tmp\/sleepycode-mac-agent-[A-Za-z0-9]+$/);
  const scoped=JSON.parse(await fs.readFile(path.join(base,'stage.json'),'utf8'));
  const restricted=scoped.restricted===true, denied={credential:0,infer:0,read:0,list:0,approval:0};
  const ws=path.join(base,'workspace'),decisions=['Preview locally','Share and continue','Preview locally','Share and continue'];
  const seen=[],posts=[],requests=[],approvals=[],workerPids=[],runtimeErrors=[];
  let h,own,phase='prepare',subs=[],previewIdentity;
  const mark=async (name,delay=0)=>{
    phase=name;await fs.appendFile(path.join(base,'phases.jsonl'),JSON.stringify({phase,pid:process.pid,focused:vscode.window.state.focused})+'\n',{mode:0o600});
    if(delay)await wait(delay);
  };
  try{
    assert.equal(process.platform,'darwin');assert.equal(process.arch,'arm64');assert.match(vscode.env.appName,/codium/i);
    assert.equal(vscode.env.isTelemetryEnabled,false);
    assert.equal(vscode.workspace.workspaceFolders?.length,1);
    assert.equal(await fs.realpath(vscode.workspace.workspaceFolders[0].uri.fsPath),ws);
    assert.equal(vscode.workspace.isTrusted,!restricted); // The real workbench, never a faked trust flag.
    await fs.writeFile(path.join(base,'extension-host.pid'),String(process.pid),{flag:'wx',mode:0o600});
    await mark('workbench',900);
    const ext=vscode.extensions.getExtension(ID);
    assert(ext&&ext.extensionPath.startsWith(base+'/extensions/')&&ext.packageJSON.version==='0.20.0');
    await ext.activate();
    assert((await vscode.commands.getCommands(true)).includes('sleepycoderust.openChat'));
    await vscode.commands.executeCommand('sleepycoderust.openChat');
    await mark('installed-preview-signed-out',2000);

    const production=ext.extensionPath,{Controller}=require(path.join(production,'rewrite/host/extension.cjs'));
    const b=require(path.join(production,'rewrite/host/bridge.cjs')),bin=b.executable(production);
    assert.equal(execFileSync(bin,['--version'],{encoding:'utf8',timeout:1500,env:{}}).trim(),'sleepycore 0.20.0 protocol=1');
    const sha=crypto.createHash('sha256').update(await fs.readFile(bin)).digest('hex');
    const binding={};
    const account={ready:async()=>{},snapshot:()=>({status:'signedIn',label:'Fictional QA account',method:'account',model:MODEL}),
      historyScope:()=>VAULT,binding:()=>binding,credentials:async()=>{denied.credential++;assert(!restricted);return {apiKey:TOKEN,model:MODEL};},dispose(){}};
    const sdk=apiWith(vscode,{
      env:apiWith(vscode.env,{openExternal:async()=>{throw Error(STOP);}}),
      window:apiWith(vscode.window,{
        showWarningMessage:async (_what,opts,...buttons)=>{
          denied.approval++;assert(!restricted);const decision=decisions.shift();assert(decision&&buttons.includes(decision),'unexpected consent step');
          if(decision==='Preview locally'){assert.equal(opts.modal,true);assert(opts.detail.includes(approvals.length===0?'"src"':'"src/example.txt"'));}
          if(decision==='Share and continue'){
            assert.equal(opts.modal,false);
            const doc=vscode.window.activeTextEditor?.document;
            assert.equal(doc?.uri.scheme,'sleepycoderust-attachment-review');
            assert.equal(doc.languageId,'plaintext');
            const text=doc.getText();
            assert(text.includes('https://www.sleepyai.org/api/v1/chat/completions')&&text.includes(MODEL));
            assert(text.includes(approvals.length===1?'example.txt':TEXT));
            if(previewIdentity)assert.notEqual(previewIdentity,doc.uri.toString());
            previewIdentity=doc.uri.toString();
            await mark(approvals.length===1?'actual-directory-preview':'actual-file-preview',260);
          }
          approvals.push(decision);
          return decision;
        },
      })
    });
    function fixtureChild(got,mode){
      assert.equal(got,bin);assert.equal(mode,'infer-agent');
      const emitter=new EventEmitter(), stdin=new PassThrough(), stdout=new PassThrough(), buffers=[];
      const child=Object.assign(emitter,{stdin,stdout,closed:false,kill(){child.closed=true;}});
      stdin.on('data',chunk=>buffers.push(chunk));
      stdin.on('end',async()=>{
        try{
          const c=JSON.parse(Buffer.concat(buffers).toString()),q=c.request;
          assert.equal(q.base_url,'https://www.sleepyai.org/api/v1');assert.equal(q.api_key,TOKEN);assert.equal(q.model,MODEL);
          assert.equal(q.messages.at(-1).content,PROMPT);
          const round=requests.length;requests.push(c.steps.map(s=>s.call.id));
          let response;
          if(round===0){assert.deepEqual(c.steps,[]);response={tool:{id:'fixture_list_1',name:'list_workspace_directory',path:'src'}};}
          else if(round===1){
            assert.deepEqual(requests.at(-1),['fixture_list_1']);assert.equal(c.steps[0].result.status,'approved');
            assert(c.steps[0].result.text.includes('example.txt')&&!c.steps[0].result.text.includes('excluded-secret'));
            response={tool:{id:'fixture_read_1',name:'read_workspace_file',path:'src/example.txt'}};
          }else{
            assert.equal(round,2);assert.deepEqual(requests.at(-1),['fixture_list_1','fixture_read_1']);
            assert.equal(c.steps[1].result.status,'approved');assert(c.steps[1].result.text.includes(TEXT));
            stdout.write(JSON.stringify({type:'delta',text:'Fixture: I reviewed'})+'\n');
            await mark('provisional-model-output',350);
            response={text:FINAL};
          }
          if(!child.closed){stdout.write(JSON.stringify({ok:true,...response})+'\n');stdout.end();emitter.emit('close',0);}
        }catch(e){runtimeErrors.push(e?.name||'Error');emitter.emit('close',1);}
      });
      return child;
    }
    class Watched extends b.Bridge {constructor(got){assert.equal(got,bin);super(got);workerPids.push(this.child.pid);}}
    h=new Controller({extensionPath:production,extensionUri:ext.extensionUri,storageUri:vscode.Uri.file(base+'/private-chat-fixture'),workspaceState:ctx.workspaceState},sdk,{
      account,bin,bridge:{...b,Bridge:Watched,inference:async()=>{throw Error(STOP);},account:async()=>{throw Error(STOP);},
      listLocal:(...args)=>{denied.list++;assert(!restricted);return b.listLocal(...args);},
      readLocal:(...args)=>{denied.read++;assert(!restricted);return b.readLocal(...args);},
      agentInference:(got,req,signal,partial)=>{denied.infer++;assert(!restricted);return b.agentInference(got,req,signal,partial,fixtureChild);}}
    });
    const resolver={resolveWebviewView(real){
      own=real;
      const web=real.webview;
      // No changed package asset and no expanded network policy. The only
      // extra capability is one fixture script in this disposable view.
      const proxy={
        get cspSource(){return web.cspSource;},
        get options(){return web.options;},
        set options(o){web.options={...o,localResourceRoots:[...o.localResourceRoots,ctx.extensionUri]};},
        set html(value){
          const nonce=value.match(/<script\s+nonce="([0-9a-f]+)"/)?.[1]||value.match(/'nonce-([0-9a-f]+)'/)?.[1];
          assert(nonce);
          const probe=web.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri,'renderer-probe.js'));
          web.html=value.replace('</body>','<script nonce="'+nonce+'" src="'+probe.toString()+'"></script></body>');
        },
        asWebviewUri:u=>web.asWebviewUri(u),
        postMessage:m=>{if(m.type==='state')posts.push({busy:m.busy,tool:m.toolStatus?.phase||'',agent:m.agentMode===true,hasRaw:JSON.stringify(m).includes(TEXT)});return web.postMessage(m);},
        onDidReceiveMessage:fn=>web.onDidReceiveMessage(m=>{
          if(seen.length<100)seen.push({type:m?.type,mode:m?.agentMode===true,proof:m?.type==='draft'&&m?.text===(restricted?RESTRICTED_PROOF:PROOF)});
          fn(m);
        })
      };
      h.resolveWebviewView({get visible(){return real.visible;},webview:proxy,
        onDidDispose:fn=>real.onDidDispose(fn),onDidChangeVisibility:fn=>real.onDidChangeVisibility(fn)});
    }};
    subs.push(vscode.window.registerWebviewViewProvider(VIEW,resolver,{webviewOptions:{retainContextWhenHidden:false}}));
    await mark('waiting-for-real-sidebar');
    await vscode.commands.executeCommand(VIEW+'.focus');
    await until(()=>seen.some(m=>m.proof),'actual panel DOM receipt',24000);
    if(restricted){
      assert(own?.visible&&seen.some(m=>m.type==='send'&&!m.mode));
      assert.equal(vscode.workspace.isTrusted,false);
      h.toggleAgentMode(true);await h.chooseAgentProfile();await h.send(PROMPT,0,undefined,true);
      assert(!h.job&&!h.agentIntent&&!h.worker&&!h.base.entries.length);
      assert.deepEqual(denied,{credential:0,infer:0,read:0,list:0,approval:0});
      assert.equal(requests.length,0);assert.equal(workerPids.length,0);
      await mark('restricted-mode-real-editor',450);
      await fs.writeFile(path.join(base,'result.json'),JSON.stringify({pass:true,restricted:true,product:vscode.env.appName,
        editor:vscode.version,architecture:process.arch,version:ext.packageJSON.version,nativeSHA256:sha,
        actualWebviewSend:true,realWorkspaceIsTrusted:false,attempts:denied,realAccount:false,liveModel:false})+'\n',{flag:'wx',mode:0o600});
      return;
    }
    assert(own?.visible&&seen.some(m=>m.type==='toggleAgentMode')&&seen.some(m=>m.type==='send'&&m.mode));
    assert(posts.some(m=>m.tool==='awaitingApproval')&&posts.some(m=>m.tool==='running')&&!posts.some(m=>m.hasRaw));
    assert.deepEqual(runtimeErrors,[]);
    assert.deepEqual(h.base.entries.map(e=>e.text),[PROMPT,FINAL]);
    assert.equal(requests.length,3);assert.equal(approvals.length,4);assert.equal(workerPids.length,1);
    assert.equal(await fs.readFile(path.join(ws,'src/example.txt'),'utf8'),TEXT);
    assert(!vscode.window.tabGroups.all.flatMap(g=>g.tabs).some(t=>t.input?.uri?.scheme==='sleepycoderust-attachment-review'));
    await mark('real-panel-complete',450);
    await fs.writeFile(path.join(base,'result.json'),JSON.stringify({pass:true,product:vscode.env.appName,editor:vscode.version,
      architecture:process.arch,version:ext.packageJSON.version,nativeSHA256:sha,actualInstalledManifest:true,actualWebviewClick:true,
      actualWebviewFinalReply:true,actualNativePreviewTabs:2,separateScriptedApprovals:4,realRustSessionWorkers:workerPids.length,
      nativeDirectoryWorker:true,structuredMockRounds:requests.length,realAccount:false,liveModel:false,workspaceUnchanged:true},null,2)+'\n',{flag:'wx',mode:0o600});
  }catch(_){
    // Fixed fixture phase only. Never dump extension-host logs or process env.
    await fs.writeFile(path.join(base,'failure.json'),JSON.stringify({pass:false,phase,fixtureError:true})+'\n',{mode:0o600});
  }finally{h?.dispose();for(const s of subs)s.dispose();}
}
exports.run=async()=>run(await vscode.extensions.getExtension('sleepycode-fixture.sleepycode-agent-fixture').activate());
