'use strict';
/* Actual module(s), synthetic VS Code API. No editor, credentials, saves, files outside
 * source tree, or providers. Run from a fresh Node process under --permission. See README.
 * The legacy mode deliberately stops at activate: resolving the old view tries account and
 * configured-server work, outside this fixture. Never start it in a normal user profile. */
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');
const assert = require('node:assert/strict');
const [mode, relative] = process.argv.slice(2);
if (!['legacy','rust'].includes(mode)||!relative) throw Error('usage: host-probe.cjs legacy|rust <entry-file>');
if (!process.permission || process.permission.has('child') || process.permission.has('fs.write')) throw Error('Run with --permission, scoped reads only, no child or write permission');
const entry=path.resolve(relative), reads=[], writes=[], secrets=[], requested=[], spawned=[], sent=[], watchers=[],commands=new Set();
let provider, onMessage, onDispose;
const reg=()=>({dispose(){}});
const uri=(fsPath)=>({fsPath,scheme:'file',path:fsPath,toString:()=>pathToFileURL(fsPath).href});
const state={get(k,f){reads.push(k);return f;},update(k){writes.push(k);throw Error('unexpected storage write');},keys(){return[];}};
const sdk={
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},
  workspace:{
    workspaceFolders:[], isTrusted:false,registerTextDocumentContentProvider:reg,onDidChangeWorkspaceFolders:reg,onDidChangeConfiguration:reg,onDidGrantWorkspaceTrust:reg,
    getConfiguration(){return{get(_k,f){return f;},inspect(){return undefined;}};},
    createFileSystemWatcher(){watchers.push(1);throw Error('unexpected workspace watcher');}
  },
  window:{
    registerWebviewViewProvider(id,p){assert.ok(!provider);provider=p;return reg();},
    registerUriHandler:reg,onDidChangeActiveTextEditor:reg,onDidChangeTextEditorSelection:reg
  },
  commands:{registerCommand(id){commands.add(id);return reg();}},env:{},UIKind:{Desktop:1,Web:2}
};
const sourceRoot=mode==='legacy'?path.join(path.dirname(entry),'..'):path.join(path.dirname(entry),'..','..');
const context={subscriptions:[],globalState:state,workspaceState:state,extensionPath:sourceRoot,extensionUri:uri(sourceRoot),
  asAbsolutePath:p=>path.join(sourceRoot,p),
  secrets:{get(){secrets.push(1);throw Error('unexpected SecretStorage access');},store(){throw Error('unexpected secret modification');}},
  extensionMode:3
};
const view={
 visible:true, onDidDispose(fn){onDispose=fn;return reg();},onDidChangeVisibility:reg,
 webview:{html:'',cspSource:'https://fixture.invalid',options:{},
   asWebviewUri(value){return {toString:()=> 'https://fixture.invalid/'+path.basename(value.fsPath)};},
   onDidReceiveMessage(fn){onMessage=fn;return reg();},postMessage(obj){sent.push(obj);return Promise.resolve(true);}}
};
const orig=Module._load;
Module._load=function(n,...args){
  if(n==='vscode')return sdk;
  if(n==='node:child_process'||n==='child_process') return new Proxy(orig.call(this,n,...args),{get(obj,k){
    return ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'].includes(k)?()=>{spawned.push(1);throw Error('unexpected child startup');}:obj[k];}});
  return orig.call(this,n,...args);};
globalThis.fetch=async()=>{requested.push(1);throw Error('network restricted in fixture');};
(async()=>{
 const start=performance.now(),b=process.memoryUsage(),ext=require(entry),imported=performance.now();
 await ext.activate(context);const active=performance.now();assert.ok(provider,'view provider not registered');
 const after=process.memoryUsage();
 const result={mode:'mock-host-'+mode,entryImportMs:+(imported-start).toFixed(3),activateMs:+(active-imported).toFixed(3),
   rssDeltaThroughActivationKiB:Math.round((after.rss-b.rss)/1024),heapUsedDeltaThroughActivationKiB:Math.round((after.heapUsed-b.heapUsed)/1024)};
 if(mode==='rust'){
   assert.ok(commands.has('sleepycoderust.previewLegacyHistory'),'legacy-history viewer registration');
   await provider.resolveWebviewView(view,{},{});assert.ok(view.webview.html.includes('SleepyCode'));
   assert.equal(typeof onMessage,'function');
   await onMessage({type:'ready'});await new Promise(resolve=>setTimeout(resolve,25));
   result.coldShellBytes=Buffer.byteLength(view.webview.html);
   result.bootstrapMessageTypes=sent.map(o=>o.type||o.op||'other');
   result.bootstrapTotalJsonBytes=sent.reduce((n,o)=>n+Buffer.byteLength(JSON.stringify(o)),0);
   assert.ok(result.bootstrapTotalJsonBytes<=66000,'empty bootstrap too large');
   assert.equal(result.bootstrapMessageTypes.includes('state'),true);assert.equal(spawned.length,0);assert.equal(writes.length,0);assert.equal(requested.length,0);assert.equal(secrets.length,0);assert.equal(watchers.length,0);
   if(onDispose)onDispose();
 }
 result.childStarts=spawned.length;result.fakeStateReads=reads.length;result.storageWrites=writes.length;result.fetchCalls=requested.length;result.registeredWatchers=watchers.length;result.secretReads=secrets.length;
 console.log(JSON.stringify(result));
})().catch(e=>{console.error(e.message);process.exitCode=1;});
