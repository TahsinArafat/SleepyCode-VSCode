'use strict';
// This is an integration fixture of genuine attachments/reviewOne logic with
// synthetic on-disk files and a minimal VS Code SDK fake, not a real login,
// model round, installed extension, workspace, or live editor.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {pickFiles,reviewFiles,editTargets,agentPath,snapshotAgentResult}=require('./attachments.cjs');
const {bindAgentEditAuthorization,stageAgentEdit,reviewAgentEdit,discardAgentEdit}=require('./agent-edit-handoff.cjs');

const ATTACH='sleepycoderust-attachment-review',DIFF='sleepycoderust-edit-review';
function uri(p,{scheme='file',authority='',query='',fragment=''}={}){
  return {scheme,authority,query,fragment,path:p,fsPath:p,
    toString:()=>scheme+'://'+authority+p+(query?'?'+query:'')+(fragment?'#'+fragment:'')};
}
function doc(u,text){
  return {uri:u,text,version:1,eol:text.includes('\r\n')?2:1,languageId:'plaintext',isClosed:false,isDirty:false,
    getText(){return this.text;},positionAt(n){return Math.min(n,this.text.length);},offsetAt(n){return n;},
    save(){assert.fail('Never save');}};
}
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
async function until(check){
  const until=Date.now()+2500;while(Date.now()<until){if(check())return;await new Promise(r=>setTimeout(r,5));}
  assert.fail('native fake did not reach its expected point');
}

async function fixture(t,before='before\n'){
  const added=await fs.mkdtemp(path.join(os.tmpdir(),'sleepy-agent-handoff-'));
  const root=await fs.realpath(added);
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const filename=path.join(root,'example.txt'),u=uri(filename);
  await fs.writeFile(filename,before);
  const unrelated={input:{uri:uri(path.join(root,'unrelated.txt'))}};
  const unrelatedEditor={document:doc(unrelated.input.uri,'elsewhere\n')};
  const source=doc(u,before),abort=new AbortController();
  const f={root,filename,u,source,unrelated,unrelatedEditor,abort,active:true,edits:[],opened:[],tabs:[unrelated],
    providers:new Map(),documents:new Map(),closeListeners:new Set(),tabListeners:new Set(),prompts:[],commands:[],
    cleanup:[],chosen:[u],reviewAnswer:'Apply this file',stageCalls:0,attachmentPrompt:true};
  const v={
    env:{openExternal(){assert.fail('No browser or network');}},
    Uri:{from:x=>uri(x.path,x),file:uri},
    Range:class{constructor(start,end){this.start=start;this.end=end;}},
    EndOfLine:{LF:1,CRLF:2},
    EventEmitter:class{
      constructor(){this.callbacks=new Set();this.event=callback=>{this.callbacks.add(callback);return {dispose:()=>this.callbacks.delete(callback)};};}
      fire(it){for(const c of this.callbacks)c(it);}
      dispose(){this.callbacks.clear();}
    },
    workspace:{
      isTrusted:true,workspaceFolders:[{uri:uri(root)}],textDocuments:[],
      getWorkspaceFolder:()=>v.workspace.workspaceFolders[0],
      getConfiguration(name){
        assert.equal(name,'files');
        return {get(key){assert.equal(key,'autoSave');return f.autoSave??'off';}};
      },
      registerTextDocumentContentProvider:(scheme,p)=>{
        assert.ok(scheme===ATTACH||scheme===DIFF);assert.equal(f.providers.has(scheme),false);
        f.providers.set(scheme,p);
        const sub=p.onDidChange(resource=>{
          const d=f.documents.get(resource.toString());
          if(d)d.text=p.provideTextDocumentContent(resource);
        });
        return {dispose:()=>{sub.dispose();f.providers.delete(scheme);f.cleanup.push(scheme);}};
      },
      openTextDocument:async u=>{
        f.opened.push(u.scheme);
        if(u.scheme==='file'){
          assert.equal(u.toString(),f.u.toString(),'Never open unrelated source');
          if(!v.workspace.textDocuments.includes(source))v.workspace.textDocuments.push(source);
          return source;
        }
        assert.ok(f.providers.has(u.scheme));
        const d=doc(u,f.providers.get(u.scheme).provideTextDocumentContent(u));
        f.documents.set(u.toString(),d);return d;
      },
      onDidCloseTextDocument:fn=>{f.closeListeners.add(fn);return {dispose:()=>f.closeListeners.delete(fn)};},
      applyEdit(){assert.fail('No generic workspace edits');},
    },
    languages:{setTextDocumentLanguage:async(d,mode)=>{d.languageId=mode;return d;}},
    commands:{
      executeCommand:async (command,a,b,title,opts)=>{
        assert.equal(command,'vscode.diff');
        assert.equal(title,'SleepyCode · example.txt');
        assert.deepEqual(opts,{preview:false,preserveFocus:false});
        assert.equal(a.scheme,DIFF);assert.equal(b.scheme,DIFF);assert.equal(a.query,b.query);
        assert.notEqual(a.toString(),b.toString());
        const x=f.documents.get(a.toString()),y=f.documents.get(b.toString());
        assert.equal(x.languageId,'plaintext');assert.equal(y.languageId,'plaintext');
        f.openDiff=[x,y];f.diffTab={input:{original:a,modified:b}};
        f.tabs.push(f.diffTab);f.commands.push(command);f.seen={before:x.text,after:y.text};
      },
    },
    window:{
      activeTextEditor:unrelatedEditor,
      showOpenDialog:async()=>f.chosen,
      showTextDocument:async d=>{
        if(d.uri.scheme===ATTACH){
          f.tabs.push({input:{uri:d.uri}});return {document:d};
        }
        assert.equal(d,source);assert.ok(!f.tabs.includes(f.diffTab));
        const editor={document:d,edit:(mutate,options)=>{
          assert.equal(v.window.activeTextEditor,editor,'Cannot edit a background file');
          assert.deepEqual(options,{undoStopBefore:true,undoStopAfter:true});
          mutate({replace:(range,text)=>{
            f.edits.push({range,text});d.text=text;d.version++;d.isDirty=true;
          }});
          return Promise.resolve(true);
        }};
        v.window.activeTextEditor=editor;
        if(f.loseFocus)v.window.activeTextEditor=f.unrelatedEditor;
        return editor;
      },
      showWarningMessage:async(msg,options,...buttons)=>{
        f.prompts.push({msg,options,buttons});
        if(f.attachmentPrompt)return buttons[0];
        assert.ok(f.tabs.includes(f.diffTab),'Native confirmation requires a live diff');
        if(f.promptHook)return f.promptHook(options.modal,buttons);
        return options.modal?f.reviewAnswer:buttons[0];
      },
      tabGroups:{
        all:[{tabs:f.tabs}],
        onDidChangeTabs:fn=>{f.tabListeners.add(fn);return {dispose:()=>f.tabListeners.delete(fn)};},
        close:async tabs=>{
          assert.equal(tabs.length,1);
          const [tab]=tabs;assert.notEqual(tab,unrelated);assert.ok(f.tabs.includes(tab));
          f.tabs.splice(f.tabs.indexOf(tab),1);
          for(const x of [tab.input.uri,tab.input.original,tab.input.modified].filter(Boolean)){
            const d=f.documents.get(x.toString());assert.ok(d);
            d.isClosed=true;
            for(const c of f.closeListeners)c(d);
          }
          for(const c of f.tabListeners)c({closed:[tab]});
          return true;
        },
      },
    },
  };
  f.v=v;f.stillCurrent=()=>f.active;
  f.pick=async(kind='propose-edits',chosen=[u])=>{
    f.chosen=chosen;f.attachmentPrompt=true;
    const snapshot=await pickFiles(v);
    assert.equal(await reviewFiles(v,snapshot,{intent:kind,model:'fixture/model',label:'Fixture'}),true);
    f.attachmentPrompt=false;return snapshot;
  };
  f.bind=(snapshot,other={})=>bindAgentEditAuthorization(v,{
    snapshot,stillCurrent:f.stillCurrent,signal:abort.signal,approveScope:(s,target)=>{
      assert.equal(s,snapshot);assert.equal(target,editTargets(snapshot)[0]);f.stageCalls++;return true;
    },...other,
  });
  f.stage=(snapshot,useAuthorization,proposal={file:1,replacement:'after\n'},other={})=>stageAgentEdit(v,proposal,{
    snapshot,useAuthorization,stillCurrent:f.stillCurrent,signal:abort.signal,...other,
  });
  f.ready=async()=>{
    const snapshot=await f.pick(),{status,useAuthorization}=await f.bind(snapshot);
    assert.equal(status,'authorized');
    const staged=await f.stage(snapshot,useAuthorization);
    assert.equal(staged.status,'staged');return staged.receipt;
  };
  f.noWrites=async()=>{
    assert.equal(f.edits.length,0);
    assert.equal(await fs.readFile(filename,'utf8'),before);
    assert.ok(f.tabs.includes(unrelated));
  };
  return f;
}

test('model proposal is inert until separate Review, exact native diff and Apply, and one unsaved undoable edit',async t=>{
  const before='বাংলা 🌙\r\nbefore\r\n',f=await fixture(t,before);
  const snap=await f.pick(),{status,useAuthorization}=await f.bind(snap);
  assert.equal(status,'authorized');assert.equal(f.stageCalls,1);
  const call={file:1,replacement:'বাংলা 🙂\nafter\n'};
  const staged=await f.stage(snap,useAuthorization,call);
  assert.equal(staged.status,'staged');assert.equal(JSON.stringify(staged.receipt),'{}');
  call.replacement='Should never change the staged after text';
  assert.deepEqual(f.opened,[ATTACH]);assert.deepEqual(f.commands,[]);assert.equal(f.prompts.length,1);
  assert.equal(f.v.window.activeTextEditor,f.unrelatedEditor);
  await f.noWrites();
  assert.equal(await reviewAgentEdit(f.v,JSON.parse(JSON.stringify(staged.receipt))),'unavailable');
  assert.equal(await reviewAgentEdit(f.v,staged.receipt),'applied');
  assert.deepEqual(f.seen,{before,after:'বাংলা 🙂\r\nafter\r\n'});
  assert.deepEqual(f.edits.map(x=>x.text),[f.seen.after]);
  assert.equal(f.edits[0].range.start,0);assert.equal(f.edits[0].range.end,before.length);
  assert.deepEqual(f.prompts.slice(1).map(x=>[x.options.modal,...x.buttons]),
    [[false,'Continue to confirmation','Discard'],[true,'Apply this file','Discard']]);
  assert.deepEqual(f.commands,['vscode.diff']);assert.deepEqual(f.cleanup,[ATTACH,DIFF]);
  assert.equal(f.openDiff[0].text,'');assert.equal(f.openDiff[1].text,'');
  assert.ok(f.tabs.includes(f.unrelated));
  assert.equal(await fs.readFile(f.filename,'utf8'),before);
  assert.equal(await reviewAgentEdit(f.v,staged.receipt),'unavailable');
  assert.equal((await f.stage(snap,useAuthorization)).status,'unavailable');
});

test('read/share, unapproved picker, forged authorization, and multi-file edit receipts cannot stage',async t=>{
  const f=await fixture(t),read=await f.pick('read-only'),pick=await pickFiles(f.v);
  const r=agentPath(f.v,'example.txt',false),agentResult=await snapshotAgentResult(f.v,r,{readLocal:async()=>Buffer.from('before\n')});
  f.attachmentPrompt=true;
  assert.equal(await reviewFiles(f.v,agentResult,{intent:'agent-result',model:'fixture/model'}),true);
  f.attachmentPrompt=false;
  for(const s of [read,pick,agentResult,{...read},null]){
    assert.equal((await f.bind(s)).status,'unavailable');
    assert.equal((await f.stage(s,()=>true)).status,'unavailable');
  }
  const other=path.join(f.root,'other.txt');await fs.writeFile(other,'synthetic other file\n');
  const multi=await f.pick('propose-edits',[f.u,uri(other)]);
  assert.equal((await f.bind(multi)).status,'unavailable');
  const snap=await f.pick();
  for(const bad of [true,'native-approval',undefined,{},()=>false,async()=>true]){
    const selected=typeof bad==='function'?await f.pick():snap;
    assert.equal((await f.bind(selected,{approveScope:bad})).status,'unavailable');
  }
  assert.equal(f.stageCalls,0);
  assert.deepEqual(f.commands,[]);await f.noWrites();
});

test('one authorization cannot be rebound, stolen across owners/scopes, or raced to stage twice',async t=>{
  const f=await fixture(t),snap=await f.pick(),{status,useAuthorization}=await f.bind(snap);
  assert.equal(status,'authorized');
  assert.equal((await f.bind(snap)).status,'unavailable');
  assert.equal((await f.stage({...snap},useAuthorization)).status,'unavailable');
  assert.equal((await f.stage(snap,useAuthorization,undefined,{stillCurrent:()=>true})).status,'unavailable');
  assert.equal((await f.stage(snap,useAuthorization,undefined,{signal:new AbortController().signal})).status,'unavailable');
  const attempts=await Promise.all([f.stage(snap,useAuthorization),f.stage(snap,useAuthorization)]);
  assert.deepEqual(attempts.map(a=>a.status),['staged','unavailable']);
  assert.equal(await reviewAgentEdit({...f.v},attempts[0].receipt),'unavailable');
  assert.equal(discardAgentEdit(attempts[0].receipt),true);
  assert.equal(discardAgentEdit(attempts[0].receipt),false);
  assert.equal(await reviewAgentEdit(f.v,attempts[0].receipt),'unavailable');
  assert.deepEqual(f.commands,[]);await f.noWrites();
});

test('only two exact wire fields, one ordinal, and nonempty bounded consistent plain text are accepted',async t=>{
  const f=await fixture(t,'old\r\n'),inherited=Object.create({file:1});
  inherited.replacement='changed';
  const accessor={file:1,get replacement(){assert.fail('Never read a getter');}};
  for(const proposal of [
    null,[],{file:'1',replacement:'new'},{file:2,replacement:'new'},
    {file:1,replacement:'new',path:'another.txt'},
    {file:1,replacement:'new',[Symbol('extra')]:true},
    {file:1,replacement:' \t\r\n'},{file:1,replacement:'mixed\r\nnew\n'},{file:1,replacement:'bare\rreturn'},
    {file:1,replacement:'\u202edirection'},{file:1,replacement:'\u206freserved'},
    {file:1,replacement:'\ud800bad'},{file:1,replacement:'\uFEFFprefix'},
    {file:1,replacement:'🌙'.repeat(4097)},{file:1,replacement:'x\n'.repeat(6000)},
    accessor,inherited,
  ]){
    const s=await f.pick(),bind=await f.bind(s);
    assert.equal(bind.status,'authorized');
    assert.equal((await f.stage(s,bind.useAuthorization,proposal)).status,'unavailable');
    assert.equal((await f.stage(s,bind.useAuthorization)).status,'unavailable');
  }
  const s=await f.pick(),bind=await f.bind(s);
  assert.equal((await f.stage(s,bind.useAuthorization,{file:1,replacement:'old\n'})).status,'unchanged');
  assert.deepEqual(f.commands,[]);await f.noWrites();
});

test('selection version pinned before inference even if the restored buffer has identical text',async t=>{
  const f=await fixture(t);
  f.v.workspace.textDocuments.push(f.source);
  const snap=await f.pick(),{status,useAuthorization}=await f.bind(snap);
  assert.equal(status,'authorized');
  f.source.version+=2;
  assert.equal((await f.stage(snap,useAuthorization)).status,'stale');
  assert.deepEqual(f.commands,[]);await f.noWrites();
});

test('an alias to the selected file is not a different editable destination',async t=>{
  const f=await fixture(t),receipt=await f.ready();
  f.v.workspace.textDocuments.push(doc(uri(f.filename,{query:'synthetic-alias'}),f.source.text));
  assert.equal(await reviewAgentEdit(f.v,receipt),'stale');
  assert.deepEqual(f.commands,[]);await f.noWrites();
});

test('changed source on disk or replaced source document blocks staging or review',async t=>{
  const f=await fixture(t);
  f.v.workspace.textDocuments.push(f.source);
  const receipt=await f.ready(),copy=doc(f.u,f.source.text);
  f.v.workspace.textDocuments.splice(0,1,copy);
  assert.equal(await reviewAgentEdit(f.v,receipt),'stale');
  const receipt2=await f.ready(),newFile=f.filename+'.next';
  await fs.writeFile(newFile,f.source.text);
  await fs.rename(newFile,f.filename);
  assert.equal(await reviewAgentEdit(f.v,receipt2),'stale','even identical text on different inode is not the selected file');
  assert.deepEqual(f.commands,[]);await f.noWrites();
});

test('cancelled, lost account/workspace trust, remote, or switched workspace discards without showing a diff',async t=>{
  for(const [change,want] of [
    [f=>f.abort.abort(),'cancelled'],[f=>{f.active=false;},'stale'],
    [f=>{f.v.workspace.isTrusted=false;},'stale'],[f=>{f.v.env.remoteName='ssh';},'stale'],
    [f=>{f.v.workspace.workspaceFolders=[{uri:uri(path.join(f.root,'elsewhere'))}];},'stale'],
    [f=>{f.v.workspace.workspaceFolders.push({uri:uri(path.join(f.root,'x'))});},'stale'],
  ]){
    const f=await fixture(t),receipt=await f.ready();change(f);
    assert.equal(await reviewAgentEdit(f.v,receipt),want);
    assert.deepEqual(f.commands,[]);await f.noWrites();
  }
});

test('discard, Auto Save, unrelated editor focus, or abort while Apply dialog waits are never writes',async t=>{
  for(const [change,want] of [
    [f=>{f.reviewAnswer='Discard';},'discarded'],
    [f=>{f.autoSave='onFocusChange';},'autosave'],
    [f=>{f.loseFocus=true;},'stale'],
  ]){
    const f=await fixture(t),receipt=await f.ready();change(f);
    assert.equal(await reviewAgentEdit(f.v,receipt),want);await f.noWrites();
  }
  const f=await fixture(t),receipt=await f.ready(),answer=deferred();
  f.promptHook=(modal,buttons)=>modal?answer.promise:buttons[0];
  const started=reviewAgentEdit(f.v,receipt);
  await until(()=>f.prompts.some(p=>p.options.modal===true));
  f.abort.abort();assert.equal(await started,'cancelled');answer.resolve('Apply this file');
  await f.noWrites();
  assert.equal(f.providers.has(DIFF),false);assert.ok(!f.tabs.includes(f.diffTab));
});
