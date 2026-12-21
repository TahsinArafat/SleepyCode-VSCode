'use strict';
// UI-only review of one immutable, host-selected file edit. The caller owns the
// attachment brand and the independently checked workspace/file identity.
const path=require('node:path');
const {randomUUID}=require('node:crypto');

const SCHEME='sleepycoderust-edit-review';
const LIMIT=16*1024;
const MAX_TABS=1024;
const CONTINUE='Continue to confirmation';
const APPLY='Apply this file';
const DISCARD='Discard';
const EDIT_OPTIONS=Object.freeze({undoStopBefore:true,undoStopAfter:true});
const SHOW_OPTIONS=Object.freeze({preview:false,preserveFocus:false});
const CONTROL=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f\ud800-\udfff\ufeff]/u;
let reviewing=false;

function localUri(u) {
  return u?.scheme==='file'&&!u.authority&&!u.query&&!u.fragment&&
    typeof u.fsPath==='string'&&path.isAbsolute(u.fsPath)&&!u.fsPath.startsWith('//')&&!u.fsPath.startsWith('\\\\');
}
function isUri(u,id) {return !!u&&u.toString()===id;}
function textMode(s) {
  if(typeof s!=='string'||s.length>LIMIT||Buffer.byteLength(s)>LIMIT||CONTROL.test(s)||/\r(?!\n)/u.test(s))return null;
  const crlf=s.includes('\r\n');
  if(crlf&&/(^|[^\r])\n/u.test(s))return null;
  return crlf?'crlf':s.includes('\n')?'lf':'single';
}
function labelOk(s) {
  return typeof s==='string'&&s.length>0&&s.length<=240&&Buffer.byteLength(s)<=240&&
    !/[\r\n\t\\]/u.test(s)&&!CONTROL.test(s)&&s.split('/').every(p=>p&&p!=='.'&&p!=='..');
}
function autoSaveOff(v,doc) {
  return v.workspace.getConfiguration('files',doc).get('autoSave')==='off';
}
function wouldSaveOnFocus(v) {
  const prev=v.window.activeTextEditor?.document;
  return prev?.isDirty===true&&!autoSaveOff(v,prev);
}
function goodSource(doc,id,text,version,eol) {
  return doc?.isClosed===false&&doc.isDirty===false&&localUri(doc.uri)&&isUri(doc.uri,id)&&
    doc.version===version&&doc.eol===eol&&doc.getText()===text;
}
function cancelled(choice) {return choice===DISCARD?'discarded':'cancelled';}

function tabsMatching(v,match) {
  const found=[];
  let count=0;
  for(const g of v.window.tabGroups.all){
    if(++count>MAX_TABS)throw Error('Review tabs unavailable');
    for(const tab of g.tabs){
      if(++count>MAX_TABS)throw Error('Review tabs unavailable');
      if(match(tab))found.push(tab);
    }
  }
  return found;
}

async function plainDocument(v,uri,id,expected) {
  let doc=await v.workspace.openTextDocument(uri);
  if(!isUri(doc?.uri,id)||doc.isClosed!==false)throw Error('Review unavailable');
  if(doc.languageId!=='plaintext')doc=await v.languages.setTextDocumentLanguage(doc,'plaintext');
  if(!isUri(doc?.uri,id)||doc.isClosed!==false||doc.languageId!=='plaintext'||doc.getText()!==expected)
    throw Error('Review unavailable');
  return doc;
}

async function confirmDiff(v,{name,before,after,check,verify,signal}) {
  let a,b,match,provider,events,tabListener,onAbort;
  let contents=null;
  try{
    const group=v.window.tabGroups;
    if(typeof group?.close!=='function'||typeof group?.onDidChangeTabs!=='function'||!Array.isArray(group.all))
      return 'unavailable';
    tabsMatching(v,()=>false); // Ensure exact-tab cleanup is available before opening.
    const nonce=randomUUID();
    a=v.Uri.from({scheme:SCHEME,path:'/Before.txt',query:nonce});
    b=v.Uri.from({scheme:SCHEME,path:'/After.txt',query:nonce});
    const first=a.toString(),second=b.toString();
    if(first===second)return 'unavailable';
    match=t=>isUri(t.input?.original,first)&&isUri(t.input?.modified,second);
    contents=new Map([[first,before],[second,after]]);
    events=new v.EventEmitter();
    provider=v.workspace.registerTextDocumentContentProvider(SCHEME,{
      onDidChange:events.event,
      provideTextDocumentContent:u=>contents?.get(u.toString())??'',
    });
    const beforeDoc=await plainDocument(v,a,first,before);
    let state=check();if(state)return state;
    const afterDoc=await plainDocument(v,b,second,after);
    state=check();if(state)return state;
    let stop;
    const interrupted=new Promise(resolve=>{stop=resolve;});
    onAbort=()=>stop(undefined);
    signal?.addEventListener('abort',onAbort,{once:true});
    tabListener=group.onDidChangeTabs(e=>{
      if(e.closed.some(match))stop(undefined);
    });
    state=check();if(state)return state;
    if(wouldSaveOnFocus(v))return 'autosave';
    await v.commands.executeCommand('vscode.diff',a,b,'SleepyCode · '+name,SHOW_OPTIONS);
    state=check();if(state)return state;
    const reviewOpen=()=>!beforeDoc.isClosed&&!afterDoc.isClosed&&tabsMatching(v,match).length>0;
    if(!reviewOpen())return 'unavailable';

    // Let the user scroll the read-only diff before the blocking native modal.
    const opened=await Promise.race([interrupted,v.window.showWarningMessage(
      'Review the Before/After diff for '+name+' before continuing.',
      {modal:false},CONTINUE,DISCARD,
    )]);
    state=check();if(state)return state;
    if(opened!==CONTINUE)return cancelled(opened);
    if(!reviewOpen())return 'cancelled';
    if(await verify()!==true)return check()??'stale';
    state=check();if(state)return state;
    if(!reviewOpen())return 'cancelled';
    const answer=await Promise.race([interrupted,v.window.showWarningMessage(
      'Apply this edit to '+name+'?',
      {modal:true,detail:'Only this editor buffer changes. Use Undo to revert it, or save manually when you are ready.'},
      APPLY,DISCARD,
    )]);
    state=check();if(state)return state;
    if(answer!==APPLY)return cancelled(answer);
    if(!reviewOpen())return 'cancelled';
    return 'approved'; // Private to this module; never sent to the UI.
  }catch{
    return check()??'unavailable';
  }finally{
    // Do not leave a content-producing provider after either dialog resolves.
    // Release this immutable pair before letting the real document be edited.
    contents=null;
    let ok=true;
    try{if(onAbort)signal?.removeEventListener('abort',onAbort);}catch{ok=false;}
    try{tabListener?.dispose();}catch{ok=false;}
    try{if(a)events?.fire(a);if(b)events?.fire(b);}catch{ok=false;}
    try{
      if(match){
        const ours=tabsMatching(v,match);
        if(ours.length&&await v.window.tabGroups.close(ours,true)!==true)ok=false;
      }
    }catch{ok=false;}
    try{provider?.dispose();}catch{ok=false;}
    try{events?.dispose();}catch{ok=false;}
    if(!ok)return 'unavailable';
  }
}

async function reviewOne(v,proposal,{stillCurrent,signal,verifyTarget}={}) {
  if(signal?.aborted)return 'cancelled';
  if(reviewing||typeof stillCurrent!=='function'||typeof verifyTarget!=='function')return 'unavailable';
  reviewing=true;
  const current=()=>{
    if(signal?.aborted)return 'cancelled';
    try{
      if(v.workspace.isTrusted!==true||v.env?.remoteName||stillCurrent()!==true)return 'stale';
    }catch{return 'stale';}
    return null;
  };
  try{
    let state=current();if(state)return state;
    const {target,replacement}=proposal??{};
    if(!target||!Number.isSafeInteger(target.index)||target.index<1||target.index>3||
       !localUri(target.uri)||!labelOk(target.name))return 'unavailable';
    const {uri,text,name}=target;
    const id=uri.toString(),beforeMode=textMode(text),afterMode=textMode(replacement);
    if(!beforeMode||!afterMode||!replacement.trim())return 'unavailable';
    // Only the attachment owner can revalidate the actual disk/root identities.
    const verify=async()=>{
      try{return await verifyTarget()===true;}catch{return false;}
    };
    if(await verify()!==true)return current()??'stale';
    state=current();if(state)return state;
    const doc=await v.workspace.openTextDocument(uri);
    state=current();if(state)return state;
    const version=doc?.version,eol=doc?.eol;
    if(!Number.isSafeInteger(version)||!goodSource(doc,id,text,version,eol))return 'stale';
    const docMode=eol===v.EndOfLine.LF?'lf':eol===v.EndOfLine.CRLF?'crlf':null;
    if(!docMode||(beforeMode!=='single'&&beforeMode!==docMode))return 'unavailable';
    const after=replacement.replace(/\r?\n/g,docMode==='lf'?'\n':'\r\n');
    if(Buffer.byteLength(after)>LIMIT)return 'unavailable';
    const check=()=>current()??(!goodSource(doc,id,text,version,eol)?'stale':!autoSaveOff(v,doc)?'autosave':null);
    state=check();if(state)return state;
    if(after===text)return 'unchanged';
    if(wouldSaveOnFocus(v))return 'autosave';
    const answer=await confirmDiff(v,{name,before:text,after,check,verify,signal});
    if(answer!=='approved')return answer;
    state=check();if(state)return state;
    if(wouldSaveOnFocus(v))return 'autosave';
    const editor=await v.window.showTextDocument(doc,SHOW_OPTIONS);
    state=check();if(state)return state;
    if(editor?.document!==doc||typeof editor.edit!=='function')return 'stale';
    const range=new v.Range(doc.positionAt(0),doc.positionAt(text.length));
    // From the result of this last independent verify to TextEditor.edit, no
    // await/callback-to-another-task. VS Code rejects a stale native version.
    let verified=false;
    try{verified=await verifyTarget()===true;}catch{}
    state=check();if(state)return state;
    if(!verified||editor.document!==doc||v.window.activeTextEditor!==editor)return 'stale';
    const applied=await editor.edit(edit=>edit.replace(range,after),EDIT_OPTIONS);
    return applied===true?'applied':'stale';
  }catch{
    return current()??'unavailable';
  }finally{
    reviewing=false;
  }
}

module.exports={reviewOne};
