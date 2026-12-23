'use strict';
// Includes the actual activate/dispatch path but never opens a real editor,
// invokes a provider, writes to the clipboard, or touches a user's profile.
const {test}=require('node:test'), assert=require('node:assert/strict');
const Module=require('node:module'), old=Module._load, vscode={};
Module._load=function(n,...rest){return n==='vscode'?vscode:old.call(this,n,...rest);};
const {activate,Controller}=require('./extension.cjs');
Module._load=old;
const id='sleepycoderust.', settle=()=>new Promise(resolve=>setImmediate(resolve));
const disposable=()=>({dispose(){}});
const pairs=[
  {role:'user',text:'Fictional question'},
  {role:'assistant',text:'Fictional completed reply'},
];

function setup(){
  const registrations=new Map(), invocation=[], notices=[], posts=[], copied=[];
  let receive, onVisibility, binding={};
  const context={subscriptions:[],extensionPath:'/fixture',extensionUri:'fixture://extension'};
  Object.assign(vscode,{
    window:{
      registerWebviewViewProvider:disposable,
      showInformationMessage:async text=>{notices.push(text);},
    },
    workspace:{isTrusted:true,registerTextDocumentContentProvider:disposable},
    commands:{
      registerCommand:(key,fn)=>{assert(!registrations.has(key));registrations.set(key,fn);return disposable();},
      executeCommand:async key=>{invocation.push(key);},
    },
    env:{clipboard:{writeText:async text=>{copied.push(text);}}},
    Uri:{joinPath:(_root,...parts)=>({toString:()=>['fixture:',...parts].join('/')})}
  });
  activate(context);
  const h=context.subscriptions.find(s=>s instanceof Controller);
  h.accountInstance={snapshot:()=>({status:'signedIn',model:'fictional-model'}),binding:()=>binding,ready:async()=>{},dispose(){}};
  h.syncPrivacy();h.base={entries:pairs.map(row=>({...row})),omitted:0,busy:false};
  const view={visible:true,webview:{
    asWebviewUri:u=>u,cspSource:'https://fixture.invalid',
    onDidReceiveMessage:fn=>{receive=fn;return disposable();},
    postMessage:async m=>{posts.push(m);return true;},
  },onDidDispose:disposable,onDidChangeVisibility:fn=>{onVisibility=fn;return disposable();}};
  h.resolveWebviewView(view);
  return {h,view,hide:()=>{view.visible=false;onVisibility();},copied,posts,notices,invocation,use:(s,...args)=>registrations.get(id+s)(...args),
    swap:()=>{binding={};h.syncPrivacy();},scope:()=>({threadId:h.named?.id||0,historyViewId:h.historyViewId,historyEpoch:h.historyEpoch}),
    send:async m=>{receive(m);await settle();},close:()=>h.dispose()};
}
const receipt=({nonce,threadId,historyViewId,historyEpoch})=>({type:'chatShortcutAck',nonce,threadId,historyViewId,historyEpoch});

test('the new palette action uses the named thread flow and focuses the preview only after success',async t=>{
  const f=setup();t.after(f.close);
  const accepted=[];
  f.h.chooseThread=async only=>{accepted.push(only);return accepted.length===2;};
  f.h.clear=()=>{throw Error('Never call the destructive clear command');};
  await f.use('newConversation');assert.deepEqual(f.invocation,[]);
  await f.use('newConversation');assert.deepEqual(accepted,[true,true]);assert.deepEqual(f.invocation,[id+'chat.focus']);
  assert.deepEqual(f.h.base.entries,pairs);
});
test('clipboard writes happen only for the one current preview command receipt and do not accept text from the webview',async t=>{
  const f=setup();t.after(f.close);
  await f.send({type:'chatShortcutAck',nonce:'forged',...f.scope()});assert.deepEqual(f.copied,[]);
  await f.use('chat.copyLast');const r=f.posts.at(-1);assert.equal(r.type,'chatShortcut');assert.equal(r.action,'copyLast');assert(!Object.hasOwn(r,'text'));
  await f.send({...receipt(r),text:'Injected text'});assert.deepEqual(f.copied,[]);
  await f.send({...receipt(r),historyEpoch:r.historyEpoch+1});assert.deepEqual(f.copied,[]);
  await f.send(receipt(r));await f.send(receipt(r));assert.deepEqual(f.copied,[pairs.at(-1).text]);
});
test('switching account, thread or hiding the view retires any armed clipboard action',async t=>{
  const f=setup();t.after(f.close);
  await f.use('chat.copyLast');const a=receipt(f.posts.at(-1));
  f.swap();await f.send(a);assert.deepEqual(f.copied,[]);
  f.h.base={entries:pairs,omitted:0,busy:false};await f.use('chat.copyLast');const b=receipt(f.posts.at(-1));
  f.h.named={id:9};await f.send({...b,threadId:9});assert.deepEqual(f.copied,[]);
  await f.use('chat.copyLast');const c=receipt(f.posts.at(-1));
  f.hide();await f.send(c);assert.deepEqual(f.copied,[]);
});
test('composer shortcut clears staged context but never clears completed messages or a pending edit review',async t=>{
  const f=setup();t.after(f.close);
  let discards=0;
  f.h.fileRefs={item:{},clear(){discards++;this.item=null;},invalidate(){},summary(){return null;}};
  const pending={id:'fixture-edit'};f.h.proposal=pending;f.h.draft='Unsent draft';f.h.selection={};
  await f.use('chat.clearComposer');const r=f.posts.at(-1);
  assert.equal(r.type,'chatShortcut');assert.equal(r.action,'clearComposer');
  await f.send({type:'draft',text:'',...f.scope()});
  await f.send(receipt(r));
  assert.equal(discards,1);assert.equal(f.h.selection,null);assert.equal(f.h.draft,'');assert.equal(f.h.proposal,pending);
  assert.deepEqual(f.h.base.entries,pairs);assert(!f.posts.some(m=>m.draftCleared===true));
});
test('a later attachment approval is not cleared by an earlier shortcut',async t=>{
  const f=setup();t.after(f.close);
  let discards=0;
  f.h.fileRefs={item:{},clear(){discards++;this.item=null;},invalidate(){},summary(){return null;}};
  await f.use('chat.clearComposer');const r=f.posts.at(-1);
  const latest={};f.h.fileRefs.item=latest;
  await f.send(receipt(r));assert.equal(discards,0);assert.equal(f.h.fileRefs.item,latest);
});
test('active Stop works, idle Stop preserves a staged edit, and newline carries no text',async t=>{
  const f=setup();t.after(f.close);
  const pending={id:'fixture-edit'};f.h.proposal=pending;
  await f.use('chat.stop');assert.equal(f.h.proposal,pending);
  const running=new AbortController();f.h.job={profile:true,abort:running};
  const before=f.posts.length;
  await f.use('chat.copyLast');await f.use('chat.newLine');assert.equal(f.posts.length,before);
  await f.use('chat.stop');assert(running.signal.aborted);assert.equal(f.h.proposal,pending);
  await f.use('chat.newLine');const op=f.posts.at(-1);
  assert.deepEqual(op,{type:'chatShortcut',action:'newLine',...f.scope()});
  await f.use('chat.shortcuts');assert.match(f.notices.at(-1),/chat shortcuts.*new line.*completed reply/);
});
