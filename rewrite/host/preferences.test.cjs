'use strict';
// Fixture for the actual command registration/configuration listener. No real
// account, editor profile, clipboard, filesystem or native process is used.
const {test}=require('node:test'), assert=require('node:assert/strict');
const Module=require('node:module'), original=Module._load, api={};
Module._load=function(n,...rest){return n==='vscode'?api:original.call(this,n,...rest);};
const {activate,Controller}=require('./extension.cjs');
Module._load=original;
const id='sleepycoderust.', after=()=>new Promise(resolve=>setImmediate(resolve));
const disposable=()=>({dispose(){}});
function setup(){
  const commands=new Map(), operations=[], toasts=[], configuration={}, posts=[];
  const settingsListeners=new Set();
  const context={subscriptions:[],extensionPath:'/fictional-extension',extensionUri:'https://fixture.invalid/extension',
    secrets:{get:()=>{throw Error('Unexpected account secret access');}}};
  Object.assign(api,{
    window:{registerWebviewViewProvider:disposable,showInformationMessage:async text=>{toasts.push(text);}},
    workspace:{
      isTrusted:true,registerTextDocumentContentProvider:disposable,
      getConfiguration(scope){assert.equal(scope,'sleepycoderust');return {get:(key,def)=>configuration[key]??def};},
      onDidChangeConfiguration(fn){settingsListeners.add(fn);return{dispose:()=>settingsListeners.delete(fn)};},
    },
    commands:{
      registerCommand:(name,fn)=>{commands.set(name,fn);return disposable();},
      executeCommand:async (...args)=>{operations.push(args);},
    },
    env:{clipboard:{writeText:()=>{throw Error('Unexpected clipboard write');}}},
    Uri:{joinPath:(_root,...names)=>({toString:()=>['https://fixture.invalid',...names].join('/')})},
  });
  activate(context);
  const controller=context.subscriptions.find(s=>s instanceof Controller);
  const view=()=>({visible:true,webview:{asWebviewUri:x=>x,cspSource:'https://fixture.invalid',
    onDidReceiveMessage:disposable,postMessage:async m=>{posts.push(m);return true;}},onDidDispose:disposable});
  return {controller,view,operations,toasts,configuration,posts,settingsListeners,
    run:k=>commands.get(id+k)(), notify:k=>{for(const listener of settingsListeners)listener({affectsConfiguration:s=>s===k});}};
}
test('extension settings opens only the preview settings; no account or worker starts',async t=>{
  const f=setup();t.after(()=>f.controller.dispose());
  await f.run('settingsWindow');
  assert.deepEqual(f.operations,[['workbench.action.openSettings','@ext:TahsinArafat.sleepycode-rust-preview']]);
  assert.equal(f.controller.accountInstance,undefined);assert.equal(f.controller.worker,undefined);
  assert.equal(f.controller.view,undefined);assert.deepEqual(f.toasts,[]);
});
test('view posts the configured Boolean only, repaints for the specific setting, and removes old subscriptions',async t=>{
  const f=setup();t.after(()=>f.controller.dispose());
  f.controller.resolveWebviewView(f.view());assert.equal(f.settingsListeners.size,1);
  f.controller.post();await after();assert.equal(f.posts.at(-1).sendOnEnter,true);
  const before=f.posts.length;
  f.notify('sleepycode.someLegacySetting');
  assert.equal(f.posts.length,before);
  f.configuration.sendOnEnter=false;f.notify('sleepycoderust.sendOnEnter');await after();
  assert.equal(f.posts.at(-1).sendOnEnter,false);
  assert.equal(f.controller.accountInstance,undefined);assert.equal(f.controller.worker,undefined);
  const next=f.view();next.visible=false;f.controller.resolveWebviewView(next);assert.equal(f.settingsListeners.size,1);
  const currently=f.posts.length;f.notify('sleepycoderust.sendOnEnter');assert.equal(f.posts.length,currently);
  f.controller.dispose();assert.equal(f.settingsListeners.size,0);
});
test('local resource stats is explicit, needs no transcript or account, and never exports data',async t=>{
  const f=setup();t.after(()=>f.controller.dispose());
  assert.deepEqual(f.toasts,[]);
  f.controller.draft='private draft fixture';
  await f.run('localResourceStats');
  assert.match(f.toasts.at(-1),/^Shared extension host memory: \d+ MiB RSS \(all extensions in this host\)\. Reusable Rust chat worker: not running\./);
  f.controller.worker={dead:false,close(){}};
  await f.run('localResourceStats');
  assert.match(f.toasts.at(-1),/Reusable Rust chat worker: running\./);
  assert(!f.toasts.join(' ').includes('private draft fixture'));
  assert.deepEqual(f.operations,[]);assert.deepEqual(f.posts,[]);assert.equal(f.controller.accountInstance,undefined);
});
