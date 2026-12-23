'use strict';
// This host-only boundary does not advertise a tool, request file contents, or
// open native review on its own. The integrating controller may bind scope
// only after its dedicated local user consent and before asking the model.
// A branded EDIT snapshot alone is not consent for this separate Agent path.
const path=require('node:path');
const {editTargets,verifyEditTarget}=require('./attachments.cjs');
const {reviewOne}=require('./review-edits.cjs');

const LIMIT=16*1024,MAX_DOCS=1024;
const CONTROL=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f\ud800-\udfff\ufeff]/u;
const authorizations=new WeakMap(),receipts=new WeakMap();
const usedSnapshots=new WeakSet(),usedApprovals=new WeakSet();
const result=status=>({status});
const local=u=>u?.scheme==='file'&&!u.authority&&!u.query&&!u.fragment&&typeof u.fsPath==='string';
const pathKey=p=>{
  const n=path.normalize(p);
  return process.platform==='darwin'||process.platform==='win32'?n.normalize('NFC').toLowerCase():n;
};

function textMode(text){
  if(typeof text!=='string'||text.length>LIMIT||Buffer.byteLength(text)>LIMIT||
     CONTROL.test(text)||/\r(?!\n)/u.test(text))return null;
  if(!text.includes('\r\n'))return text.includes('\n')?'lf':'single';
  return /(^|[^\r])\n/u.test(text)?null:'crlf';
}
function replacementOf(proposal){
  if(!proposal||typeof proposal!=='object'||Array.isArray(proposal))return;
  const proto=Object.getPrototypeOf(proposal);
  if((proto!==null&&proto!==Object.prototype)||Reflect.ownKeys(proposal).length!==2)return;
  const file=Object.getOwnPropertyDescriptor(proposal,'file'),replacement=Object.getOwnPropertyDescriptor(proposal,'replacement');
  if(file?.value!==1||!file?.enumerable||!replacement?.enumerable||
     !textMode(replacement.value)||!replacement.value.trim())return;
  return replacement.value;
}

function oneRoot(v){
  const folders=v.workspace.workspaceFolders;
  if(!Array.isArray(folders)||folders.length!==1||!local(folders[0]?.uri))return null;
  return folders[0].uri.toString();
}
function oneTarget(snapshot){
  const members=editTargets(snapshot);
  return Array.isArray(members)&&members.length===1&&members[0]?.index===1?members[0]:null;
}
function observeDocument(f){
  const {v,source,target}=f,open=v.workspace.textDocuments;
  if(!Array.isArray(open)||open.length>MAX_DOCS)return false;
  let doc;
  for(const d of open){
    const u=d?.uri;
    if(u?.toString()!==source){
      // A local casing/URI alias is not a second, unpinned editor.
      if(u?.scheme==='file'&&typeof u.fsPath==='string'&&pathKey(u.fsPath)===f.path)return false;
      continue;
    }
    if(doc)return false;
    doc=d;
  }
  if(!doc)return !f.document;
  if(!local(doc.uri)||doc.isDirty!==false||doc.isClosed!==false||
     !Number.isSafeInteger(doc.version)||doc.version<1||
     (doc.eol!==v.EndOfLine.LF&&doc.eol!==v.EndOfLine.CRLF))return false;
  if(f.document&&(doc!==f.document.doc||doc.version!==f.document.version||doc.eol!==f.document.eol))return false;
  // A newly opened document is not authority. Observe only the pinned file
  // and do not copy a different-sized live buffer just to check equality.
  if(doc.offsetAt(doc.positionAt(target.text.length+1))!==target.text.length||doc.getText()!==target.text)return false;
  f.document??=Object.freeze({doc,version:doc.version,eol:doc.eol});
  return true;
}
function state(f){
  if(f.signal.aborted)return 'cancelled';
  try{
    if(f.v.workspace.isTrusted!==true||f.v.env?.remoteName||f.stillCurrent()!==true)return 'stale';
    const uri=f.target.uri,root=f.v.workspace.getWorkspaceFolder(uri)?.uri;
    if(!local(uri)||uri.toString()!==f.source||!local(root)||root.toString()!==f.root||
       oneRoot(f.v)!==f.root||oneTarget(f.snapshot)!==f.target||!observeDocument(f))return 'stale';
    return f.signal.aborted?'cancelled':null;
  }catch{return f.signal.aborted?'cancelled':'stale';}
}
async function fenceFile(f){
  const before=state(f);if(before)return before;
  let valid=false;
  try{valid=await verifyEditTarget(f.v,f.target,{signal:f.signal})===true;}catch{}
  return state(f)??(!valid?'stale':null);
}

async function bindAgentEditAuthorization(v,options){
  const {snapshot,approveScope,stillCurrent,signal}=options??{};
  if(signal?.aborted)return result('cancelled');
  if(typeof approveScope!=='function'||typeof stillCurrent!=='function'||!(signal instanceof AbortSignal))
    return result('unavailable');
  try{
    if(usedApprovals.has(approveScope)||usedSnapshots.has(snapshot))return result('unavailable');
    const target=oneTarget(snapshot),uri=target?.uri,root=oneRoot(v);
    if(!target||!textMode(target.text)||!local(uri)||!root)return result('unavailable');
    const f={v,snapshot,target,root,source:uri.toString(),path:pathKey(uri.fsPath),stillCurrent,signal,document:null};
    const before=state(f);if(before)return result(before);
    usedApprovals.add(approveScope);usedSnapshots.add(snapshot);
    // The caller vends this synchronous, one-use native edit-intent grant
    // for precisely (snapshot, target). A read/share approval, webview value,
    // auth string, or provider response cannot serve as that grant.
    if(approveScope(snapshot,target)!==true)return result('unavailable');
    const after=await fenceFile(f);if(after)return result(after);
    // A wrapper is an opaque local capability, not a serializable request.
    const useAuthorization=Object.freeze(()=>{});
    authorizations.set(useAuthorization,f);
    return {status:'authorized',useAuthorization};
  }catch{return result(signal.aborted?'cancelled':'unavailable');}
}

async function stageAgentEdit(v,proposal,options){
  const {snapshot,useAuthorization,stillCurrent,signal}=options??{};
  const f=authorizations.get(useAuthorization);
  if(!f||f.v!==v||f.snapshot!==snapshot||f.signal!==signal||f.stillCurrent!==stillCurrent)
    return result(signal?.aborted?'cancelled':'unavailable');
  // Consume before either validation or an await. A failed or cancelled
  // response needs fresh selection/approval; there is no alternate edit path.
  authorizations.delete(useAuthorization);
  try{
    const before=state(f);if(before)return result(before);
    const replacement=replacementOf(proposal);if(replacement===undefined)return result('unavailable');
    const status=await fenceFile(f);if(status)return result(status);
    const sourceMode=textMode(f.target.text);
    const mode=f.document?(f.document.eol===v.EndOfLine.CRLF?'crlf':'lf'):sourceMode;
    // With no loaded document and no newline in the source, budget for
    // either editor line ending. Native review still chooses the actual one.
    const normalized=replacement.replace(/\r?\n/gu,mode==='lf'?'\n':'\r\n');
    if(Buffer.byteLength(normalized)>LIMIT)return result('unavailable');
    if(normalized===f.target.text)return result('unchanged');
    const receipt=Object.freeze(Object.create(null));
    receipts.set(receipt,{f,replacement});
    return {status:'staged',receipt};
  }catch{return result(f.signal.aborted?'cancelled':'unavailable');}
}

async function reviewAgentEdit(v,receipt){
  const row=receipts.get(receipt);
  if(!row||row.f.v!==v)return 'unavailable';
  receipts.delete(receipt);
  const {f,replacement}=row;
  const status=await fenceFile(f);if(status)return status;
  // Called only on a separate deliberate Review action. The existing, exact
  // plaintext diff + distinct Apply/Discard modal remains the only mutation
  // authority. Native editor Undo works; this path never saves or calls Undo
  // itself. In particular a tool call does not open a diff or change focus.
  return reviewOne(v,{target:f.target,replacement},{
    signal:f.signal,stillCurrent:()=>state(f)===null,
    verifyTarget:async()=>await fenceFile(f)===null,
  });
}
function discardAgentEdit(receipt){return receipts.delete(receipt);}

module.exports={bindAgentEditAuthorization,stageAgentEdit,reviewAgentEdit,discardAgentEdit};
