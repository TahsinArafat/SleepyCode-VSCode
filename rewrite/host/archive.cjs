'use strict';
// Optional, workspace-local archive. The bounded Rust conversation is separate.
// Archive records are immutable. Only index.json is replaced after its record is
// synced. A lost index update can be reconstructed from the next committed record.
const fs = require('node:fs/promises');
const {constants:C} = require('node:fs');
const path = require('node:path');
const {randomUUID,createHash} = require('node:crypto');
const {TextDecoder} = require('node:util');

const LIMITS=Object.freeze({entries:4096, bytes:32*1024*1024, page:4, user:16*1024, assistant:24*1024});
const BASE='rust-history-archive-v1', INDEX='index.json', MARK='format.json', DATA='.record.pending', NEXT='.index.pending';
const MAGIC='SCAR', FORMAT='sleepycode/workspace-history/1', HEADER=93, UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const recordName=n=>'entry-'+String(n).padStart(4,'0')+'.bin';
const reasonText={limit:'Archive full (32 MiB or 4,096 entries). Older messages have not been removed.',busy:'Another history operation is in progress. Try again.',unavailable:'This workspace has no usable local archive storage.',invalid:'This message cannot be archived.',damaged:'Archive data could not be verified; existing records have been left in place.',changed:'The archive was cleared. Reopen history for the current archive.',io:'Local archive storage is unavailable or full. Check its permissions and disk space.'};
function fail(code){throw Object.assign(new Error(reasonText[code]||code),{kind:code});}
const why=e=>e?.kind||'io';
const absent=e=>e?.code==='ENOENT';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function info(p){try{return await fs.lstat(p);}catch(e){if(absent(e))return null;throw e;}}
async function file(p,shared=false){const s=await info(p);if(!s||!s.isFile()||(!shared&&s.nlink!==1))fail('damaged');return s;}
async function dir(p){const s=await info(p);if(s&&!s.isDirectory())fail('damaged');return s;}
async function read(p,cap,shared=false){
  const st=await file(p,shared);if(st.size>cap)fail('damaged');
  const fd=await fs.open(p,C.O_RDONLY|(C.O_NOFOLLOW||0)|(C.O_NONBLOCK||0));
  try{
    const s=await fd.stat();if(!s.isFile()||s.ino!==st.ino||s.dev!==st.dev||s.size!==st.size)fail('damaged');
    const b=Buffer.alloc(s.size+1);let n=0;
    while(n<b.length){const {bytesRead}=await fd.read(b,n,b.length-n,null);if(!bytesRead)break;n+=bytesRead;}
    if(n!==s.size)fail('damaged');return b.subarray(0,n);
  }finally{await fd.close();}
}
async function createFile(p,b){const f=await fs.open(p,'wx',0o600);try{await f.writeFile(b);await f.sync();}finally{await f.close();}}
async function syncDir(d){
  let f;try{f=await fs.open(d,'r');await f.sync();}catch(e){
    // Windows has no portable directory fsync in Node. Individual files still sync.
    if(process.platform!=='win32'||!['EISDIR','EPERM','EACCES','EINVAL','ENOTSUP','EBADF'].includes(e.code))throw e;
  }finally{await f?.close();}
}
async function removeFile(p){if(await info(p)){await file(p);await fs.unlink(p);}}
function parse(b){try{return JSON.parse(b.toString('utf8'));}catch{fail('damaged');}}
async function owner(p){const x=parse(await read(p,180,true));if(!x||!Number.isSafeInteger(x.pid)||x.pid<1||!UUID.test(x.token||''))fail('damaged');return x;}
function alive(pid){try{process.kill(pid,0);return true;}catch(e){return e.code!=='ESRCH';}}
// An exclusive link publishes a fully written owner ticket. A single elected
// reaper may remove a dead process's ticket, never a live/new owner's lock.
// Local NTFS/APFS/ext-family storage supports hard links; fail closed otherwise.
async function reap(lock,ticket,root,depth=0){
  if(depth>=3)return;
  const prior=await info(lock);if(!prior)return;if(!prior.isFile())fail('damaged');
  let o;try{o=await owner(lock);}catch(e){const now=await info(lock);if(absent(e)||!now||prior.dev!==now.dev||prior.ino!==now.ino)return;throw e;}
  if(alive(o.pid))return;
  const claim=path.join(root,'.'+BASE+'.reap-'+o.token);
  try{await fs.link(ticket,claim);}catch(e){if(e.code==='EEXIST'){await reap(claim,ticket,root,depth+1);return;}throw e;}
  try{
    const current=await info(lock);if(current&&(await owner(lock)).token===o.token)await fs.unlink(lock);
  }finally{await fs.unlink(claim).catch(e=>{if(!absent(e))throw e;});}
}
async function lease(root,run){
  const tok=randomUUID(), lock=path.join(root,'.'+BASE+'.lock'), ticket=path.join(root,'.'+BASE+'.ticket-'+tok);
  let got=false;await createFile(ticket,JSON.stringify({pid:process.pid,token:tok}));
  try{
    for(let i=0;i<44;i++){
      try{await fs.link(ticket,lock);got=true;break;}catch(e){if(e.code!=='EEXIST')throw e;}
      await reap(lock,ticket,root);await pause(6+i%11);
    }
    if(!got)fail('busy');
    return await run();
  }finally{
    try{if(got)await fs.unlink(lock);}finally{await fs.unlink(ticket).catch(e=>{if(!absent(e))throw e;});}
  }
}
function input(m){
  if(!m||(m.role!=='user'&&m.role!=='assistant')||typeof m.text!=='string')fail('invalid');
  const cap=LIMITS[m.role];if(!cap||m.text.length<1||m.text.length>cap)fail('invalid');
  const b=Buffer.from(m.text,'utf8');if(b.length>cap||b.toString('utf8')!==m.text||!m.text.trim())fail('invalid');
  const at=m.at==null?Date.now():typeof m.at==='string'&&m.at.length<=32?Date.parse(m.at):m.at;
  if(!Number.isSafeInteger(at)||at<0||at>8640000000000000)fail('invalid');return {role:m.role,b,at};
}
function encode(id,n,total,{role,b,at}){
  const a=Buffer.alloc(HEADER+b.length);a.write(MAGIC,0,'ascii');a.write(id,4,36,'ascii');a.writeUInt32BE(n,40);
  a[44]=role==='assistant'?1:0;a.writeDoubleBE(at,45);a.writeUInt32BE(b.length,53);a.writeUInt32BE(total,57);
  b.copy(a,HEADER);createHash('sha256').update(a.subarray(0,61)).update(b).digest().copy(a,61);return a;
}
async function entry(d,id,n){
  const a=await read(path.join(d,recordName(n)),HEADER+LIMITS.assistant);
  if(a.length<=HEADER||a.toString('ascii',0,4)!==MAGIC||a.toString('ascii',4,40)!==id||a.readUInt32BE(40)!==n||a[44]>1)fail('damaged');
  const role=a[44]?'assistant':'user', at=a.readDoubleBE(45),total=a.readUInt32BE(57),body=a.subarray(HEADER);
  if(!Number.isSafeInteger(at)||at<0||at>8640000000000000||body.length>LIMITS[role]||body.length!==a.readUInt32BE(53)||total<a.length||total>LIMITS.bytes)fail('damaged');
  if(!createHash('sha256').update(a.subarray(0,61)).update(body).digest().equals(a.subarray(61,HEADER)))fail('damaged');
  let text;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(body);}catch{fail('damaged');}
  return {n,role,text,at,total,cost:a.length};
}
async function mark(d){const m=parse(await read(path.join(d,MARK),192));if(m?.format!==FORMAT||!UUID.test(m?.id||''))fail('damaged');return m.id;}
function validHead(x,id){return x?.id===id&&Number.isSafeInteger(x.n)&&x.n>=0&&x.n<=LIMITS.entries&&Number.isSafeInteger(x.bytes)&&x.bytes>=x.n*(HEADER+1)&&x.bytes<=LIMITS.bytes&&(x.n!==0||x.bytes===0);}
async function putHead(d,h){
  const tmp=path.join(d,NEXT),target=path.join(d,INDEX);
  await removeFile(tmp);if(await info(target))await file(target);
  await createFile(tmp,JSON.stringify(h));await fs.rename(tmp,target);await syncDir(d);
}
async function initial(root,d){
  const staging=path.join(root,'.'+BASE+'.initializing');
  if(await dir(staging)){
    // Only disposable metadata from an interrupted initial creation may be removed.
    const names=await named(staging,true);for(const name of names)await removeFile(path.join(staging,name));
    await fs.rmdir(staging);
  }
  await fs.mkdir(staging,{mode:0o700});const id=randomUUID();
  await createFile(path.join(staging,MARK),JSON.stringify({format:FORMAT,id}));await putHead(staging,{id,n:0,bytes:0});
  if(await info(d))fail('damaged');await fs.rename(staging,d);await syncDir(root);
}
async function state(d){
  const id=await mark(d), h=parse(await read(path.join(d,INDEX),192));if(!validHead(h,id))fail('damaged');
  if(h.n){const last=await entry(d,id,h.n);if(last.total!==h.bytes)fail('damaged');}
  // An incomplete temporary frame was never committed. A published and synced
  // immutable frame is rolled forward, not replayed or silently overwritten.
  await removeFile(path.join(d,DATA));await removeFile(path.join(d,NEXT));
  if(h.n<LIMITS.entries&&await info(path.join(d,recordName(h.n+1)))){
    const extra=await entry(d,id,h.n+1);
    if(extra.total!==h.bytes+extra.cost||(h.n+1<LIMITS.entries&&await info(path.join(d,recordName(h.n+2)))))fail('damaged');
    h.n++;h.bytes=extra.total;await putHead(d,h);
  }
  return h;
}
async function named(d,initialOnly=false){
  const names=[],it=await fs.opendir(d);
  for await(const e of it){
    const n=/^entry-(\d{4})\.bin$/.exec(e.name);
    if(names.length>=LIMITS.entries+4||!e.isFile()||!([MARK,INDEX,NEXT,...(initialOnly?[]:[DATA])].includes(e.name)||(!initialOnly&&n&&+n[1]>0&&+n[1]<=LIMITS.entries)))fail('damaged');
    await file(path.join(d,e.name));names.push(e.name);
  }
  return names;
}
async function purge(d){
  if(!await dir(d))return;
  const names=await named(d);if(names.length){await mark(d);for(const name of names)if(name!==MARK)await removeFile(path.join(d,name));await removeFile(path.join(d,MARK));}
  await fs.rmdir(d);await syncDir(path.dirname(d));
}
class Archive{
  constructor(storageFsPath){this.root=typeof storageFsPath==='string'&&path.isAbsolute(storageFsPath)&&path.resolve(storageFsPath)!==path.parse(storageFsPath).root?path.resolve(storageFsPath):null;this.tail=Promise.resolve();this.queued=0;this.showing=false;}
  async where(create){
    if(!this.root)fail('unavailable');
    if(!await dir(this.root)){if(!create)return null;await fs.mkdir(this.root,{recursive:true,mode:0o700});if(!await dir(this.root))fail('unavailable');}
    // storageFsPath is supplied by VS Code, never by a workspace, webview or record.
    return fs.realpath(this.root);
  }
  async queuedRun(create,fn){
    if(this.queued>=8)fail('busy');this.queued++;
    const p=this.tail.then(async()=>{const root=await this.where(create);if(!root)return fn(null,null);const d=path.join(root,BASE);
      if(!create&&!await dir(d)&&!await dir(path.join(root,'.'+BASE+'.clearing')))return fn(null,null);
      return lease(root,()=>fn(root,d));});
    this.tail=p.catch(()=>{});try{return await p;}finally{this.queued--;}
  }
  async append(m){
    try{
      const value=input(m);
      return await this.queuedRun(true,async(root,d)=>{
        // Complete a previously confirmed clear, if interrupted. Never silently evict.
        await purge(path.join(root,'.'+BASE+'.clearing'));if(!await dir(d))await initial(root,d);
        const h=await state(d),cost=HEADER+value.b.length;
        if(h.n>=LIMITS.entries||h.bytes+cost>LIMITS.bytes)fail('limit');
        const n=h.n+1,total=h.bytes+cost,tmp=path.join(d,DATA),dest=path.join(d,recordName(n));
        if(await info(dest))fail('damaged');
        await createFile(tmp,encode(h.id,n,total,value));await fs.rename(tmp,dest);await syncDir(d);
        await putHead(d,{id:h.id,n,bytes:total});return {saved:true};
      });
    }catch(e){return {saved:false,reason:why(e)};}
  }
  async page(before=null){
    return this.queuedRun(false,async(root,d)=>{
      if(!d||!await dir(d)){if(before)fail('changed');return {entries:[],before:null,total:0};}
      const h=await state(d);if(before!==null&&(!before||before.id!==h.id||!Number.isSafeInteger(before.end)||before.end<1||before.end>h.n))fail('changed');
      const end=before?.end??h.n, bottom=Math.max(1,end-LIMITS.page+1),entries=[];
      let expected=end===h.n?h.bytes:null;
      for(let n=end;n>=bottom;n--){
        const s=await entry(d,h.id,n);if(expected!==null&&s.total!==expected)fail('damaged');
        expected=s.total-s.cost;entries.push({n:s.n,role:s.role,at:s.at,text:s.text});
      }
      if(end&&bottom===1&&expected!==0)fail('damaged');
      return {entries,before:bottom>1?{id:h.id,end:bottom-1}:null,total:h.n,id:h.id};
    });
  }
  async repair(){
    // Used only after explicit native confirmation. Never scans during startup,
    // never edits a record. If any record is missing or damaged, leave the index.
    return this.queuedRun(false,async(root,d)=>{
      if(!d||!await dir(d))return {count:0};
      const id=await mark(d),names=await named(d),nums=names.filter(s=>s.startsWith('entry-')).sort();
      let total=0;for(let i=0;i<nums.length;i++){
        if(nums[i]!==recordName(i+1))fail('damaged');const e=await entry(d,id,i+1);total+=e.cost;if(e.total!==total)fail('damaged');
      }
      let old;if(await info(path.join(d,INDEX))){try{old=parse(await read(path.join(d,INDEX),192));}catch(e){if(why(e)!=='damaged')throw e;}}
      // An intact index claiming more entries is evidence that a committed file
      // was lost. Rebuilding a shorter index would mask that loss; refuse it.
      if(validHead(old,id)&&(old.n>nums.length||old.bytes>total))fail('damaged');
      await putHead(d,{id,n:nums.length,bytes:total});return {count:nums.length};
    });
  }
  async clear(){
    try{return await this.queuedRun(false,async(root,d)=>{
      if(!d)return {cleared:true};
      const tomb=path.join(root,'.'+BASE+'.clearing');await purge(tomb);
      if(!await dir(d))return {cleared:true};
      await mark(d);await named(d);await fs.rename(d,tomb);await syncDir(root);await purge(tomb);return {cleared:true};
    });}catch(e){return {cleared:false,reason:why(e)};}
  }
  async show(v,{signal,stillCurrent=()=>true,preview:guardedPreview}={}){
    const active=()=>!signal?.aborted&&stillCurrent();if(!active())return;
    if(this.showing)return;this.showing=true;
    try{
      const enabled=v.workspace.getConfiguration('sleepycoderust').get('archiveHistory',false);
      const status=enabled?'Recording enabled':'Recording off';
      const pages=[null];let pos=0;
      for(;;){
        if(!active())return;let page;try{page=await this.page(pages[pos]);}catch(e){
          if(!active())return;
          if(why(e)!=='damaged')throw e;
          const yes=await v.window.showWarningMessage(reasonText.damaged+' Rebuild only the index from verified records?',{modal:true},'Verify and rebuild index');
          if(!active()||yes!=='Verify and rebuild index')return;await this.repair();pages.splice(1);pos=0;page=await this.page();
        }
        if(!active())return;
        if(!page.total){await v.window.showInformationMessage('No messages in the new local archive. '+status+'. Previous-version history is separate.');return;}
        const items=page.entries.map(e=>({label:(e.role==='user'?'You':'SleepyCode')+' · '+new Date(e.at).toLocaleString(),description:preview(e.text),entry:e}));
        if(page.before)items.push({label:'Older messages',dir:'older'});
        if(pos)items.push({label:'Newer messages',dir:'newer'});
        const chosen=await require('./threads.cjs').scopedPicker(v,signal,'showQuickPick',items,{title:'SleepyCode · Local history ('+page.total+' entries)',placeHolder:status+' · Read-only · Select a message to read it. Limit: 32 MiB or 4,096 entries.'});
        if(!chosen||!active()||!items.includes(chosen))return;
        if(chosen.dir==='older'){pages[++pos]=page.before;continue;}
        if(chosen.dir==='newer'){pos--;continue;}
        if(chosen.entry){
          // A concurrent Clear must not reopen a stale chooser's old contents.
          const current=await this.page({id:page.id,end:chosen.entry.n});if(!active())return;if(guardedPreview)await guardedPreview(current.entries[0].text);else await showEntry(v,current.entries[0]);return;
        }
      }
    }catch(e){if(active())await v.window.showWarningMessage(reasonText[why(e)]||reasonText.io);}
    finally{this.showing=false;}
  }
}
function preview(s){return Array.from(s.slice(0,200).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').replace(/\$\(/g,'(')).slice(0,120).join('');}
async function showEntry(v,e){
  const scheme='sleepycode-archive-entry',uri=v.Uri.from({scheme,path:'/Message-'+e.n+'.txt',query:randomUUID()}),key=uri.toString();
  const provider=v.workspace.registerTextDocumentContentProvider(scheme,{provideTextDocumentContent:u=>u.toString()===key?e.text:''});
  try{const doc=await v.workspace.openTextDocument(uri);await v.window.showTextDocument(doc,{preview:true,preserveFocus:false});}finally{provider.dispose();}
}
module.exports={Archive,LIMITS,reasonText};
