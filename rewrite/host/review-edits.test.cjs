'use strict';
// No native editor, file reads/writes, browser, model, or account. The workbench
// fake records precisely which objects can be opened, closed, and mutated.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {reviewOne}=require('./review-edits.cjs');

const SCHEME='sleepycoderust-edit-review';
const CONTINUE='Continue to confirmation',APPLY='Apply this file',DISCARD='Discard';
const root=process.platform==='win32'?'C:\\synthetic-review':'/synthetic-review';
const sourcePath=path.join(root,'src','example.txt');
const otherPath=path.join(root,'other.txt');
const optionTemplate={undoStopBefore:true,undoStopAfter:true};

function uri({scheme='file',path:p,query='',fragment='',authority=''}) {
  return {scheme,authority,path:p,fsPath:p,query,fragment,
    toString:()=>scheme+'://'+authority+p+(query?'?'+query:'')+(fragment?'#'+fragment:'')};
}
function document(u,text,{version=1,eol=1,languageId='plaintext'}={}) {
  return {uri:u,text,version,eol,languageId,isClosed:false,isDirty:false,
    getText(){return this.text;},
    positionAt(n){const lines=this.text.slice(0,n).split(/\r\n|\n/);return {line:lines.length-1,character:lines.at(-1).length};},
  };
}
function deferred() {
  let resolve;
  const promise=new Promise(r=>{resolve=r;});
  return {promise,resolve};
}
async function until(test) {
  for(let n=0;n<60;n++){
    if(test())return;
    await new Promise(r=>setImmediate(r));
  }
  assert.fail('fixture did not reach expected step');
}

function fixture(before='first\nold line\n',replacement='first\nnew line\n') {
  const f={active:true,stages:[],closeEvents:new Set(),cleanup:[],settings:new Map(),docCache:new Map(),
    source:document(uri({path:sourcePath}),before,{eol:before.includes('\r\n')?2:1,languageId:'example'}),
    other:document(uri({path:otherPath}),'unrelated text\n'),answers:[CONTINUE,APPLY],verifyCount:0,
    verified:true,abort:new AbortController(),edits:[],shown:[],opened:[],prompts:[],closeCalls:[],commands:[],saves:0};
  f.target=Object.freeze({index:1,name:'src/example.txt',uri:f.source.uri,text:before});
  f.tabs=[{input:{uri:f.other.uri}}];
  f.otherTab=f.tabs[0];
  f.listeners=new Set();
  f.provider=undefined;
  f.source.save=()=>{++f.saves;assert.fail('review must never save the target');};
  f.closeFromUser=t=>{
    const i=f.tabs.indexOf(t);
    if(i>=0)f.tabs.splice(i,1);
    for(const l of f.closeEvents)l({closed:[t],opened:[],changed:[]});
  };
  const v={
    env:{},Uri:{from:uri},EndOfLine:{LF:1,CRLF:2},
    EventEmitter:class {
      constructor(){this.event=fn=>{f.listeners.add(fn);return{dispose:()=>f.listeners.delete(fn)};};}
      fire(u){for(const l of f.listeners)l(u);}
      dispose(){f.cleanup.push('emitter');f.listeners.clear();}
    },
    Range:class {constructor(start,end){this.start=start;this.end=end;}},
    workspace:{
      isTrusted:true,
      getConfiguration:(key,scope)=>{
        assert.equal(key,'files');return {get:k=>{assert.equal(k,'autoSave');return f.settings.get(scope)??'off';}};
      },
      openTextDocument:async u=>{
        f.opened.push(u);f.stages.push('open:'+u.scheme);
        if(u.scheme==='file'){assert.equal(u,f.target.uri);return f.hookOpenSource?.()??f.source;}
        assert.equal(u.scheme,SCHEME);
        if(!f.docCache.has(u.toString())){
          const text=f.provider.provideTextDocumentContent(u);
          const doc=document(u,text,{eol:text.includes('\r\n')?2:1,languageId:'unknown'});
          f.docCache.set(u.toString(),doc);
        }
        return f.docCache.get(u.toString());
      },
      registerTextDocumentContentProvider:(scheme,provider)=>{
        assert.equal(scheme,SCHEME);
        f.provider=provider;
        assert.equal(provider.provideTextDocumentContent(uri({scheme,path:'/not-the-review.txt'})),'');
        const sub=provider.onDidChange(u=>{
          const doc=f.docCache.get(u.toString());
          if(doc)doc.text=provider.provideTextDocumentContent(u);
        });
        return {dispose:()=>{sub.dispose();f.cleanup.push('provider');}};
      },
      applyEdit:()=>assert.fail('review must not accept a generic workspace edit'),
    },
    languages:{
      setTextDocumentLanguage:async(doc,id)=>{
        assert.equal(doc.uri.scheme,SCHEME);assert.equal(id,'plaintext');
        doc.languageId=id;return doc;
      },
    },
    commands:{
      executeCommand:async(name,a,b,title,opts)=>{
        f.commands.push(name);f.stages.push('diff');
        assert.equal(name,'vscode.diff');
        assert.equal(a.scheme,SCHEME);assert.equal(b.scheme,SCHEME);
        assert.equal(a.path,'/Before.txt');assert.equal(b.path,'/After.txt');
        assert.equal(a.query,b.query);assert.ok(a.query);
        assert.notEqual(a.toString(),b.toString());assert.equal(title,'SleepyCode · '+f.target.name);
        assert.deepEqual(opts,{preview:false,preserveFocus:false});
        const first=f.docCache.get(a.toString()),second=f.docCache.get(b.toString());
        assert.equal(first.languageId,'plaintext');assert.equal(second.languageId,'plaintext');
        f.seen={before:first.text,after:second.text};f.virtual={a,b};
        f.diffTab={input:{original:a,modified:b}};
        const otherAfter=uri({scheme:SCHEME,path:'/After.txt',query:'unrelated'});
        f.otherDiff={input:{original:a,modified:otherAfter}};
        f.tabs.push(f.diffTab,f.otherDiff);
        if(f.hookDiff)await f.hookDiff();
      },
    },
    window:{
      activeTextEditor:{document:f.other},
      tabGroups:{
        all:[{tabs:f.tabs}],
        onDidChangeTabs:fn=>{f.closeEvents.add(fn);return{dispose:()=>f.closeEvents.delete(fn)};},
        close:async(tabs,focus)=>{
          f.stages.push('close');
          f.closeCalls.push(tabs);assert.equal(focus,true);assert.deepEqual(tabs,[f.diffTab]);
          if(f.refuseClose)return false;
          for(const t of tabs)f.closeFromUser(t);
          return true;
        },
      },
      showWarningMessage:async(...xs)=>{
        const i=f.prompts.length;f.prompts.push(xs);
        f.stages.push(xs[1].modal?'modal':'nonmodal');
        assert.ok(f.tabs.includes(f.diffTab));
        assert.equal(xs.at(-1),DISCARD);
        return f.hookPrompt?f.hookPrompt(i,xs):f.answers[i];
      },
      showTextDocument:async(doc,opts)=>{
        assert.equal(doc,f.source);
        assert.deepEqual(opts,{preview:false,preserveFocus:false});
        assert.ok(!f.tabs.includes(f.diffTab),'the exact diff must close before targeting the real editor');
        f.shown.push(doc);f.stages.push('show');
        const editor={document:doc,edit:(fn,editOptions)=>{
          f.stages.push('edit');assert.deepEqual(editOptions,optionTemplate);
          assert.equal(f.saves,0);
          if(f.refuseNative)return Promise.resolve(false);
          fn({replace:(range,text)=>{
            f.edits.push({range,text});
            doc.text=text;doc.version++;doc.isDirty=true;
          }});
          return Promise.resolve(true);
        }};
        v.window.activeTextEditor=editor;
        if(f.hookShow)await f.hookShow(editor);
        return editor;
      },
    },
  };
  f.v=v;
  f.run=({target=f.target,after=replacement,signal=f.abort.signal}={})=>reviewOne(v,{target,replacement:after},{
    signal,stillCurrent:()=>f.active,verifyTarget:async()=>{
      ++f.verifyCount;f.stages.push('verify');
      return f.hookVerify?f.hookVerify(f.verifyCount):f.verified;
    },
  });
  return f;
}
function noWrite(f) {assert.equal(f.edits.length,0);assert.equal(f.saves,0);}

test('exact Unicode diff, own close only, and one native undoable unsaved replacement',async()=>{
  const before='বাংলা 🌙\r\nold\r\n',replacement='বাংলা 🙂\nnew\n';
  const f=fixture(before,replacement);
  assert.equal(await f.run(),'applied');
  assert.deepEqual(f.seen,{before,after:'বাংলা 🙂\r\nnew\r\n'});
  assert.deepEqual(f.prompts.map(x=>[x[1].modal,...x.slice(2)]),[[false,CONTINUE,DISCARD],[true,APPLY,DISCARD]]);
  assert.deepEqual(f.commands,['vscode.diff']);
  assert.deepEqual(f.opened.map(x=>x.scheme),['file',SCHEME,SCHEME]);
  assert.equal(f.closeCalls.length,1);
  assert.ok(f.tabs.includes(f.otherTab)&&f.tabs.includes(f.otherDiff));
  assert.deepEqual(f.cleanup,['provider','emitter']);
  assert.equal(f.provider.provideTextDocumentContent(f.virtual.a),'');
  assert.equal(f.provider.provideTextDocumentContent(f.virtual.b),'');
  assert.deepEqual(f.stages,['verify','open:file','open:'+SCHEME,'open:'+SCHEME,'diff','nonmodal','verify','modal','close','show','verify','edit']);
  assert.equal(f.edits.length,1);
  assert.deepEqual(f.edits[0].range.start,{line:0,character:0});
  assert.deepEqual(f.edits[0].range.end,{line:2,character:0});
  assert.equal(f.source.text,f.seen.after);
  assert.equal(f.source.isDirty,true);assert.equal(f.saves,0);
  const again=fixture('x','y');await again.run();
  assert.notEqual(again.virtual.a.toString(),f.virtual.a.toString());
});
test('native LF, insertion into empty file, and final line without newline are exact',async()=>{
  for(const [old,value,end] of [['a\nb🙂','x\r\nz',{line:1,character:3}],['','ready',{line:0,character:0}]]){
    const f=fixture(old,value);
    assert.equal(await f.run(),'applied');
    assert.equal(f.source.text,value.replace(/\r\n/g,'\n'));
    assert.deepEqual(f.edits[0].range.end,end);
  }
});
test('normalized no-op never opens a diff or changes editor',async()=>{
  const f=fixture('one\r\n','one\n');
  assert.equal(await f.run(),'unchanged');
  assert.equal(f.commands.length,0);assert.equal(f.prompts.length,0);
  noWrite(f);
});
test('mixed EOLs, bare CR, empty, bidi, unpaired surrogate and byte overflow are refused',async()=>{
  for(const [old,value] of [
    ['a\r\nb\n','safe\n'],['original','a\nb\r\n'],['a\rb','safe'],['original','a\rb'],
    ['original',''],['original',' \n\t'],['original','ab\u202ecd'],['original','ab\u206fcd'],['original','ab\ud800'],['original','x'.repeat(16400)],
    ['existing\r\n','x\n'.repeat(7000)],
  ]){
    const f=fixture(old,value);
    assert.equal(await f.run(),'unavailable');
    assert.equal(f.commands.length,0);noWrite(f);
  }
});
test('nonmodal Discard, dismissal, and spoofed Apply cannot authorize the modal edit',async()=>{
  for(const [choice,outcome] of [[DISCARD,'discarded'],[undefined,'cancelled'],[APPLY,'cancelled']]){
    const f=fixture();f.answers[0]=choice;
    assert.equal(await f.run(),outcome);assert.equal(f.prompts.length,1);assert.ok(!f.tabs.includes(f.diffTab));
    noWrite(f);
  }
});
test('modal native Discard or dismissal closes only the exact diff',async()=>{
  for(const [choice,outcome] of [[DISCARD,'discarded'],[undefined,'cancelled']]){
    const f=fixture();f.answers[1]=choice;
    assert.equal(await f.run(),outcome);assert.equal(f.prompts.length,2);assert.ok(f.tabs.includes(f.otherDiff));
    noWrite(f);
  }
});
test('dirty target and disk/root mismatch refuse before opening the diff',async()=>{
  const dirty=fixture();dirty.source.isDirty=true;
  assert.equal(await dirty.run(),'stale');assert.equal(dirty.commands.length,0);noWrite(dirty);
  const gone=fixture();gone.verified=false;
  assert.equal(await gone.run(),'stale');assert.equal(gone.opened.length,0);noWrite(gone);
});
test('native version is checked even if original text was put back before modal',async()=>{
  const f=fixture();f.hookPrompt=()=>{f.source.version+=2;return CONTINUE;};
  assert.equal(await f.run(),'stale');assert.equal(f.prompts.length,1);noWrite(f);
});
test('no modal if independent verification fails after diff review',async()=>{
  const f=fixture();f.hookVerify=n=>n===1;
  assert.equal(await f.run(),'stale');assert.equal(f.prompts.length,1);noWrite(f);
});
test('changes during confirmation or during target-editor opening make consent stale',async()=>{
  for(const phase of ['modal','show']){
    const f=fixture();
    function edit(){f.source.version++;f.source.text+='revised';f.source.isDirty=true;}
    if(phase==='modal')f.hookPrompt=i=>{if(i===1)edit();return f.answers[i];};
    else f.hookShow=edit;
    assert.equal(await f.run(),'stale');noWrite(f);
  }
});
test('exact target editor cannot be replaced with an unrelated or reopened buffer',async()=>{
  const original='same original file\n';
  for(const replace of [f=>f.other,f=>document(f.source.uri,original)]){
    const f=fixture(original,'new');
    f.hookShow=editor=>{editor.document=replace(f);};
    assert.equal(await f.run(),'stale');noWrite(f);
  }
});
test('verify after show and track buffer changes during the final async verification',async()=>{
  for(const mode of ['gone','version','eol','dirty','focus','throws']){
    const f=fixture();f.hookVerify=async n=>{
      if(n!==3)return true;
      assert.equal(f.shown.length,1);
      await Promise.resolve();
      if(mode==='gone')return false;
      if(mode==='version')f.source.version++;
      if(mode==='eol')f.source.eol=2;
      if(mode==='dirty')f.source.isDirty=true;
      if(mode==='focus')f.v.window.activeTextEditor={document:f.other};
      if(mode==='throws')throw Error('sensitive fixture error');
      return true;
    };
    assert.equal(await f.run(),'stale');assert.equal(f.verifyCount,3);noWrite(f);
  }
});
test('context binding, workspace trust, and locality gate act before mutation',async()=>{
  for(const mode of ['thread','trust','remote']){
    const f=fixture();
    f.hookShow=()=>{if(mode==='thread')f.active=false;
      if(mode==='trust')f.v.workspace.isTrusted=false;
      if(mode==='remote')f.v.env.remoteName='fixture-remote';};
    assert.equal(await f.run(),'stale');noWrite(f);
  }
  const out=fixture();
  assert.equal(await out.run({target:{...out.target,uri:uri({scheme:'untitled',path:sourcePath})}}),'unavailable');
  for(const index of [0,4,1.1]){
    assert.equal(await out.run({target:{...out.target,index}}),'unavailable');
  }
  assert.equal(out.opened.length,0);noWrite(out);
});
test('never toggle Auto Save; refuse both early and late settings changes',async()=>{
  const a=fixture();
  a.settings.set(a.source,'afterDelay');
  assert.equal(await a.run(),'autosave');assert.equal(a.commands.length,0);noWrite(a);
  const b=fixture();
  b.other.isDirty=true;b.settings.set(b.other,'onFocusChange');
  assert.equal(await b.run(),'autosave');assert.equal(b.commands.length,0);noWrite(b);
  const c=fixture();
  c.hookVerify=async n=>{if(n===3)c.settings.set(c.source,'onWindowChange');return true;};
  assert.equal(await c.run(),'autosave');assert.equal(c.verifyCount,3);noWrite(c);
});
test('closing the exact diff invalidates modal approval, while another review cannot interleave',async()=>{
  const f=fixture(),gate=deferred();
  f.hookPrompt=i=>i===0?CONTINUE:gate.promise;
  const p=f.run();await until(()=>f.prompts.length===2);
  assert.equal(await f.run(),'unavailable');
  f.closeFromUser(f.diffTab);
  assert.equal(await p,'cancelled');
  gate.resolve(APPLY);await Promise.resolve();
  assert.equal(f.closeEvents.size,0);assert.ok(f.tabs.includes(f.otherDiff));noWrite(f);
});
test('abort during prompt invalidates late confirmation and prunes provider text',async()=>{
  const f=fixture(),gate=deferred();
  f.hookPrompt=i=>i===0?CONTINUE:gate.promise;
  const p=f.run();await until(()=>f.prompts.length===2);
  f.abort.abort();assert.equal(await p,'cancelled');gate.resolve(APPLY);
  assert.equal(f.closeCalls.length,1);
  assert.equal(f.provider.provideTextDocumentContent(f.virtual.b),'');
  assert.equal(f.closeEvents.size,0);
  noWrite(f);
});
test('diff failure and close failure do not lead to the editable document',async()=>{
  const a=fixture();a.hookDiff=()=>{throw Error('ignore fixture error including contents');};
  assert.equal(await a.run(),'unavailable');assert.equal(a.closeCalls.length,1);
  assert.deepEqual(a.cleanup,['provider','emitter']);assert.equal(a.shown.length,0);noWrite(a);
  const b=fixture();b.refuseClose=true;
  assert.equal(await b.run(),'unavailable');assert.equal(b.shown.length,0);
  assert.equal(b.provider.provideTextDocumentContent(b.virtual.a),'');noWrite(b);
});
test('native refusal is never reported as an applied edit',async()=>{
  const f=fixture();f.refuseNative=true;
  assert.equal(await f.run(),'stale');assert.equal(f.stages.at(-1),'edit');noWrite(f);
});
