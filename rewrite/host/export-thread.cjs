'use strict';
// User-approved, local-only export of one immutable named-thread revision.
// No editor, webview, gateway, archive enumeration or background reads.
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const path=require('node:path');

const APPROVE='Export local transcript';
const MAX_RECORDS=8192;
const MAX_TEXT=32*1024*1024;
const MAX_PAGE=16;
const PAGE_WIRE=64*1024;
const MAX_NATIVE_REPLY=72*1024;
// Exact JSONL may escape a byte to six ASCII bytes. Add enough for one
// bounded header and up to 8,192 message objects and their sequence fields.
const MAX_OUTPUT=6*MAX_TEXT+MAX_RECORDS*128+1024;
const MAX_PATH=4096;
const MAX_DEPTH=32;
const FILE={user:16*1024,assistant:24*1024};
class ExportFailure extends Error{
  constructor(status){super('Local transcript export did not complete.');this.status=status;}
}
function fail(status){throw new ExportFailure(status);}
const positive=n=>Number.isSafeInteger(n)&&n>0;
const natural=n=>Number.isSafeInteger(n)&&n>=0;
function exact(obj,required,optional=[]){
  if(!obj||typeof obj!=='object'||Array.isArray(obj))return false;
  const keys=Object.keys(obj);
  return keys.length>=required.length&&keys.length<=required.length+optional.length
    &&required.every(k=>Object.hasOwn(obj,k))&&keys.every(k=>required.includes(k)||optional.includes(k));
}
function validString(s,cap){return typeof s==='string'&&s.length<=cap&&Buffer.byteLength(s)<=cap&&Buffer.from(s).toString('utf8')===s;}
function meta(t){
  if(!t||!positive(t.id)||!positive(t.revision)||!natural(t.count)||t.count>MAX_RECORDS||t.count%2!==0
      ||!validString(t.name,128)||!t.name.trim()||[...t.name].length>64||/[\u0000-\u001f\u007f-\u009f]/u.test(t.name))fail('invalid');
  return Object.freeze({id:t.id,revision:t.revision,name:t.name,count:t.count});
}
function equalsMeta(a,b){
  return a.id===b.id&&a.revision===b.revision&&a.name===b.name&&a.count===b.count;
}
function checkedReply(raw,fields,pin){
  if(!exact(raw,['thread',...fields],['ok'])||(Object.hasOwn(raw,'ok')&&raw.ok!==true)
      ||!exact(raw.thread,['id','revision','name','count']))fail('invalid');
  const actual=meta(raw.thread);
  if(!equalsMeta(actual,pin))fail('changed');
}
function jsonText(data){
  // Keep Unicode formatting controls, including the JavaScript line
  // separators, represented by escapes rather than invisible raw glyphs.
  return JSON.stringify(data).replace(/[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu,
    c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
}
function line(data){return jsonText(data)+'\n';}
function pageOf(raw,pin,state){
  checkedReply(raw,['entries','after'],pin);
  if(!Array.isArray(raw.entries)||raw.entries.length>MAX_PAGE)fail('invalid');
  const remaining=pin.count-state.count;
  if(raw.entries.length>remaining||(!raw.entries.length&&remaining!==0))fail('invalid');
  let previous=state.previous, logical=state.logical, count=state.count, wire=2;
  // At most this one verified page; no full-thread array or joined string.
  const lines=[];
  for(const e of raw.entries){
    if(!exact(e,['seq','role','text'])||!positive(e.seq)
        ||(previous!==null?e.seq!==previous+1:e.seq%2!==1)
        ||e.role!==(count%2===0?'user':'assistant')
        ||!validString(e.text,FILE[e.role])||!e.text.trim())fail('invalid');
    logical+=Buffer.byteLength(e.text);
    if(logical>MAX_TEXT)fail('invalid');
    wire+=Buffer.byteLength(JSON.stringify({seq:e.seq,role:e.role,text:e.text}))+Number(lines.length!==0);
    if(wire>MAX_NATIVE_REPLY||(wire>PAGE_WIRE&&raw.entries.length!==1))fail('invalid');
    lines.push(line({type:'message',seq:e.seq,role:e.role,text:e.text}));
    previous=e.seq;count++;
  }
  const after=count===pin.count?null:previous;
  if(raw.after!==after||after!==null&&!positive(after))fail('invalid');
  const envelope={...(Object.hasOwn(raw,'ok')?{ok:true}:{}),thread:pin,entries:[],after};
  const encoded=wire-2+Buffer.byteLength(JSON.stringify(envelope))+1;
  if(encoded>MAX_NATIVE_REPLY||(encoded>PAGE_WIRE&&raw.entries.length!==1))fail('invalid');
  return {lines,after,state:{previous,logical,count}};
}
function localWorkspace(v){return v?.workspace?.isTrusted===true&&!v.env?.remoteName;}
function local(u){return u?.scheme==='file'&&!u.authority&&!u.query&&!u.fragment&&typeof u.fsPath==='string';}
const reserved=/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
const bad=/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff<>:"/\\|?*]/u;
function full(u){
  if(!local(u))fail('invalid');
  const p=u.fsPath;
  if(!p||p.length>MAX_PATH||Buffer.byteLength(p)>MAX_PATH||!path.isAbsolute(p)||p.startsWith('\\\\')||p.startsWith('//'))fail('invalid');
  const root=path.parse(p).root;
  if(!root||root===p||process.platform==='win32'&&!/^[A-Za-z]:[\\/]$/.test(root))fail('invalid');
  const rest=p.slice(root.length);
  for(const raw of process.platform==='win32'?rest.split(/[\\/]/):rest.split('/')){
    const name=raw.normalize('NFKC');
    if(!name||name.startsWith('.')||name.endsWith('.')||name!==name.trim()||bad.test(raw)||bad.test(name)||reserved.test(name))fail('invalid');
  }
  return path.normalize(p);
}
function key(p){const n=path.normalize(p);return process.platform==='win32'?n.toLowerCase():n;}
function route(v,u){
  const file=full(u);
  if(path.extname(file).toLowerCase()!=='.jsonl')fail('invalid');
  const folder=v.workspace.getWorkspaceFolder(u);
  const root=full(folder?.uri), rel=path.relative(root,file);
  if(!rel||path.isAbsolute(rel)||rel==='..'||rel.startsWith('..'+path.sep)||Buffer.byteLength(rel)>512)fail('invalid');
  const parts=rel.split(path.sep).slice(0,-1);
  if(parts.length>MAX_DEPTH)fail('invalid');
  return {file,root,parts,parent:path.dirname(file)};
}
function dirId(s){
  if(!s.isDirectory()||s.isSymbolicLink()||s.ino===0n)fail('invalid');
  return {dev:s.dev,ino:s.ino,mode:s.mode,uid:s.uid,gid:s.gid};
}
async function info(p){try{return await fs.lstat(p,{bigint:true});}catch(e){if(e?.code==='ENOENT')return null;throw e;}}
function fileId(s){
  if(!s?.isFile()||s.isSymbolicLink()||s.ino===0n)fail('invalid');
  return {dev:s.dev,ino:s.ino,mode:s.mode,uid:s.uid,gid:s.gid};
}
function inode(a,b){return a.dev===b.dev&&a.ino===b.ino;}
function same(a,b){return inode(a,b)&&a.mode===b.mode&&a.uid===b.uid&&a.gid===b.gid;}
function anchored(a,b){return a.length===b.length&&a.every((x,i)=>same(x,b[i]));}
async function dirAt(p){
  const s=await info(p);
  if(!s)fail('invalid');
  return dirId(s);
}
async function inspectDestination(r){
  if(key(await fs.realpath(r.root))!==key(r.root))fail('invalid');
  const chain=[await dirAt(r.root)];
  let current=r.root;
  for(const name of r.parts){current=path.join(current,name);chain.push(await dirAt(current));}
  if(key(await fs.realpath(r.parent))!==key(r.parent))fail('invalid');
  if(await info(r.file))fail('exists');
  return chain;
}
async function destinationAgain(v,u,r,stamp,guard){
  guard();
  let live,next;
  try{live=route(v,u);next=await inspectDestination(live);}
  catch(e){if(e instanceof ExportFailure&&e.status==='exists')throw e;fail('changed');}
  guard();
  if(key(live.root)!==key(r.root)||key(live.file)!==key(r.file)||!anchored(stamp,next))fail('changed');
}
function currentGuard(v,thread,pin,current,signal){
  return()=>{
    if(signal?.aborted)fail('cancelled');
    if(!localWorkspace(v))fail('changed');
    let valid=false;
    try{valid=equalsMeta(thread,pin)&&current(pin)===true;}catch{}
    if(!valid)fail('changed');
  };
}
function withAbort(p,signal){
  return new Promise((resolve,reject)=>{
    let done=false;
    const settle=(ok,v)=>{if(done)return;done=true;signal.removeEventListener('abort',abort);ok?resolve(v):reject(v);};
    const abort=()=>settle(false,new ExportFailure('cancelled'));
    Promise.resolve(p).then(v=>settle(true,v),e=>settle(false,e));
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted)abort();
  });
}
async function native(book,op,fields,guard,signal){
  guard();
  try{
    const value=await withAbort(book.call(op,fields,{signal}),signal);
    guard();return value;
  }catch(e){
    if(e instanceof ExportFailure)throw e;
    guard();
    let code;try{code=e?.code;}catch{}
    fail(['conflict','not_found'].includes(code)?'changed':code==='invalid_request'?'invalid':'unavailable');
  }
}
async function stageIn(r,stamp,guard){
  // Create the private stage only in the explicitly chosen destination's
  // verified parent. Never make even a temporary transcript elsewhere.
  const parent={base:r.parent,id:stamp.at(-1)};
  guard();
  if(key(await fs.realpath(parent.base))!==key(parent.base)||!same(parent.id,await dirAt(parent.base)))fail('changed');
  guard();
  const s={base:parent.base,baseId:parent.id,dir:await fs.mkdtemp(path.join(parent.base,'.sleepycoderust-export-'))};
  try{
    s.dirId=await dirAt(s.dir);
    if(key(await fs.realpath(s.dir))!==key(s.dir)||!same(s.baseId,await dirAt(s.base)))fail('changed');
    if(process.platform!=='win32'&&(s.dirId.mode&0o077n)!==0n)fail('unavailable');
    guard();
    s.path=path.join(s.dir,'transcript.tmp');
    s.fd=await fs.open(s.path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW||0),0o600);
    s.fileId=fileId(await s.fd.stat({bigint:true}));
    guard();
    return s;
  }catch(e){await tidy(s);throw e;}
}
async function tidy(s){
  if(!s)return;
  try{await s.fd?.close();}catch{}
  try{
    // Only remove a path that still names our directory/file. Never recurse.
    if(!s.dirId||!inode(s.baseId,await dirAt(s.base))||!inode(s.dirId,await dirAt(s.dir))
        ||key(await fs.realpath(s.dir))!==key(s.dir))return;
    if(s.fileId){
      const st=await info(s.path);
      if(st&&inode(s.fileId,fileId(st)))await fs.unlink(s.path);
    }
    await fs.rmdir(s.dir);
  }catch{}
}
async function writeLine(s,text,disk,guard){
  guard();
  const b=Buffer.from(text,'utf8');
  const total=disk+b.length;
  if(total>MAX_OUTPUT)fail('invalid');
  let n=0;
  while(n<b.length){
    guard();
    const {bytesWritten}=await s.fd.write(b,n,b.length-n,disk+n);
    if(!bytesWritten)fail('unavailable');
    n+=bytesWritten;
  }
  return total;
}
async function ensureStage(s,disk){
  const fd=await s.fd.stat({bigint:true}), p=await info(s.path);
  if(!same(s.fileId,fileId(fd))||!same(s.fileId,fileId(p))||fd.nlink!==1n||p.nlink!==1n
      ||fd.size!==BigInt(disk)||p.size!==fd.size
      ||!same(s.baseId,await dirAt(s.base))||!same(s.dirId,await dirAt(s.dir))
      ||key(await fs.realpath(s.dir))!==key(s.dir))fail('changed');
}
async function publish(s,r){
  try{await fs.link(s.path,r.file);}
  catch(e){if(e?.code==='EEXIST')fail('exists');fail('unavailable');}
  // The link is the commit point. A late Cancel must not erase the new file.
  try{
    const final=await info(r.file);
    if(!same(s.fileId,fileId(final)))fail('changed');
  }catch{fail('changed');}
}
async function save(v,book,thread,pin,u,r,stamp,current,signal,progress,token){
  const stop=new AbortController();
  let sub,s;
  try{
    if(token?.isCancellationRequested)stop.abort();
    sub=token?.onCancellationRequested?.(()=>stop.abort());
    const both=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
    const guard=currentGuard(v,thread,pin,current,both);
    await destinationAgain(v,u,r,stamp,guard);
    s=await stageIn(r,stamp,guard);
    let state={previous:null,count:0,logical:0},after=null,disk=0;
    disk=await writeLine(s,line({type:'sleepycode.named-thread',version:1,thread:pin}),disk,guard);
    for(;;){
      const fields={id:pin.id,revision:pin.revision,...(after!==null?{after}:{})};
      const raw=await native(book,'export_page',fields,guard,both);
      const page=pageOf(raw,pin,state);
      for(const item of page.lines)disk=await writeLine(s,item,disk,guard);
      progress?.report?.({increment:100*(page.state.count-state.count)/Math.max(1,pin.count),
        message:page.state.count+' of '+pin.count+' messages'});
      state=page.state;after=page.after;
      if(after===null)break;
      await new Promise(resolve=>setImmediate(resolve));
      guard();
    }
    if(state.count!==pin.count)fail('invalid');
    guard();
    await s.fd.sync();
    await ensureStage(s,disk);
    await destinationAgain(v,u,r,stamp,guard);
    // Read the native revision again immediately before the exclusive local
    // publication. The export is pinned, not a write lock across the OS call.
    const checked=await native(book,'check',{id:pin.id,revision:pin.revision},guard,both);
    checkedReply(checked,[],pin);
    await destinationAgain(v,u,r,stamp,guard);
    await ensureStage(s,disk);
    guard();
    await publish(s,r);
    return {status:'exported',count:state.count};
  }finally{
    try{sub?.dispose();}catch{}
    await tidy(s);
  }
}
async function exportThread(v,book,thread,{signal,stillCurrent}={}){
  try{
    if(signal?.aborted)fail('cancelled');
    if(!localWorkspace(v)||typeof v.workspace.getWorkspaceFolder!=='function'||typeof v.window?.showSaveDialog!=='function'
        ||typeof v.window.withProgress!=='function'||typeof v.window.showWarningMessage!=='function'||typeof v.Uri?.file!=='function'
        ||!v.ProgressLocation?.Notification)fail('unavailable');
    if(typeof stillCurrent!=='function'||typeof book?.call!=='function')fail('invalid');
    const pin=meta(thread),guard=currentGuard(v,thread,pin,stillCurrent,signal);
    guard();
    let root;
    for(const f of v.workspace.workspaceFolders?.slice(0,64)||[]){
      try{root=full(f.uri);break;}catch{}
    }
    if(!root)fail('unavailable');
    const u=await v.window.showSaveDialog({
      title:'Export local transcript',saveLabel:'Choose transcript file',filters:{'JSON Lines':['jsonl']},
      defaultUri:v.Uri.file(path.join(root,'sleepycode-thread-'+pin.id+'.jsonl')),
    });
    guard();
    if(!u)fail('cancelled');
    const r=route(v,u),stamp=await inspectDestination(r);
    guard();
    const yes=await v.window.showWarningMessage(
      'Export this named conversation to a new local file?',
      {modal:true,detail:[
        'Thread #'+pin.id+' · revision '+pin.revision+' · '+pin.count+' messages',
        'Name: '+jsonText(pin.name),
        'Destination: '+r.file,
        '',
        'The transcript is plain text. Chat can include private content. Repository or sync tools can copy it.',
        'Nothing is sent, and existing files are not replaced.',
      ].join('\n')},
      APPROVE,
    );
    guard();
    if(yes!==APPROVE)fail('cancelled');
    return await v.window.withProgress(
      {location:v.ProgressLocation.Notification,title:'Exporting local transcript',cancellable:true},
      (progress,token)=>save(v,book,thread,pin,u,r,stamp,stillCurrent,signal,progress,token),
    );
  }catch(e){
    return {status:e instanceof ExportFailure?e.status:'unavailable'};
  }
}
module.exports={exportThread};
