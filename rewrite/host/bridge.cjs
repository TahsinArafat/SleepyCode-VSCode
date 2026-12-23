'use strict';
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const {validCall}=require('./workspace-call.cjs');
const MAX_FRAME = 384 * 1024;
const INFER_LIMIT = 160 * 1024;
function platformId(platform = process.platform, arch = process.arch, glibc) {
  if (platform === 'linux' && glibc === undefined) glibc = true;
  const name = platform === 'linux' && !glibc ? 'alpine' : platform;
  if (!['linux','alpine','darwin','win32'].includes(name) || !['arm64','x64'].includes(arch)) throw new Error('This extension host has no supported native build.');
  return name + '-' + arch;
}
// Check only our bundled compile-time target label, never a diagnostic process
// report (which collects environment and unrelated open files). A GNU ELF cannot
// run its inference or file helpers at all without its matching C runtime.
function supportsWorkspaceTools(root,platform=process.platform,arch=process.arch,load=require) {
  if(platform==='darwin')return arch==='arm64';
  if(platform!=='linux'||arch!=='x64'||typeof root!=='string'||!root.startsWith('/'))return false;
  try{const tag=load(join(root,'rewrite','bin','platform.json'));
    return tag?.target==='linux-x64'&&tag?.workspaceReader===2;
  }catch{return false;}
}
function executable(root) {
  // VS Code selects the platform-specific artifact; read just its own tiny label,
  // not process.report (which would also collect the entire process environment).
  const manifest=require(join(root,'rewrite','bin','platform.json'));
  const glibc=typeof manifest?.target==='string'&&!manifest.target.startsWith('alpine-');
  const id=platformId(process.platform,process.arch,glibc);
  if(id!==manifest.target)throw new Error('This package does not match the extension host.');
  return join(root,'rewrite','bin',id,'sleepycore'+(process.platform==='win32'?'.exe':''));
}
function spawnChild(bin,arg) {
  // No shell, inherited credential variables or proxy overrides. On Windows the
  // system runtime uses SystemRoot. stdin is the only secret-bearing channel.
  const env = {};
  if (process.platform==='win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return spawn(bin,[arg],{env,windowsHide:true,stdio:['pipe','pipe','ignore'],shell:false});
}
function jsonLine(obj,max) {
  const line=Buffer.from(JSON.stringify(obj)+'\n');
  if(line.length>max) throw new Error('Request exceeded the local size limit.');
  return line;
}
function reader(limit,onFrame,onFail) {
  let chunks=[], bytes=0, stopped=false;
  return (buf) => {
    if(stopped)return;
    let start=0;
    while(start<buf.length){
      const end=buf.indexOf(10,start),part=buf.subarray(start,end<0?buf.length:end);
      if(part.length){bytes+=part.length;if(bytes>limit){stopped=true;onFail();return;}chunks.push(part);}
      if(end<0)return;
      try{const data=JSON.parse(Buffer.concat(chunks,bytes).toString('utf8'));chunks=[];bytes=0;onFrame(data);}
      catch{stopped=true;onFail();return;}
      start=end+1;
    }
  };
}
class Bridge {
  constructor(bin, create=spawnChild) { this.child=create(bin,'serve');this.pending=new Map();this.next=0;this.dead=false;
    this.child.stdout.on('data',reader(MAX_FRAME,(v)=>{
      const slot=this.pending.get(v?.id);
      if(!slot||v.v!==1||typeof v.ok!=='boolean')return this.close();
      this.pending.delete(v.id);clearTimeout(slot.timer);
      if(v.ok)slot.resolve(v);else slot.reject(new Error('Core rejected this request ('+String(v.error).slice(0,40)+').'));
    },()=>this.close()));
    this.child.on('error',()=>this.close());this.child.once('exit',()=>this.close());this.child.stdin.on('error',()=>this.close());
  }
  request(op,fields={}) {
    if(this.dead||this.pending.size>=4)return Promise.reject(new Error('Native core is unavailable or busy.'));
    const id=++this.next;
    try {
      const frame=jsonLine({v:1,id,op,...fields},MAX_FRAME);
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>this.close(),6000);timer.unref?.();
        this.pending.set(id,{resolve,reject,timer});
        this.child.stdin.write(frame,e=>{if(e)this.close();});
      });
    }catch(e){return Promise.reject(e);}
  }
  close(){if(this.dead)return;this.dead=true;for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('Native core stopped. Check that the package matches the extension host platform.'));}
    this.pending.clear();try{this.child.stdin.destroy();this.child.kill();}catch{} }
}
function inference(bin,payload,signal,onPartial=()=>{},create=spawnChild){return modelPipe('infer',bin,payload,signal,onPartial,create);}
function agentInference(bin,payload,signal,onPartial=()=>{},create=spawnChild){return modelPipe('infer-agent',bin,payload,signal,onPartial,create);}
function modelPipe(mode,bin,payload,signal,onPartial,create){
  const agent=mode==='infer-agent';
  if(signal.aborted)return Promise.reject(new Error('Cancelled.'));
  let frame;
  try{frame=jsonLine(payload,768*1024);}catch(e){return Promise.reject(e);}
  return new Promise((resolve,reject)=>{
    const child=create(bin,mode); let done=false,got=null,parts=0,total=0;
    const settle=(error,value)=>{if(done)return;done=true;clearTimeout(timer);signal.removeEventListener('abort',abort);
      try{child.stdin.destroy();child.kill();}catch{} if(error)reject(new Error(error));else resolve(value);};
    const abort=()=>settle('Cancelled.');
    const timer=setTimeout(()=>settle('The request timed out.'),100000);timer.unref?.(); signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted){abort();return;}
    child.stdout.on('data',reader(INFER_LIMIT,(v)=>{if(done)return;
      if(v?.type==='delta'){
        if(got!==null||typeof v.text!=='string'||++parts>64||(total+=Buffer.byteLength(v.text))>24*1024)return settle('Invalid provider response.');
        if(!signal.aborted)onPartial(v.text);return;
      }
      if(got!==null || typeof v?.ok!=='boolean')return settle('Invalid provider response.');got=v;},()=>settle('Invalid or oversized provider response.')));
    child.once('error',()=>settle('The native model transport could not start.'));
    child.once('close',(code)=>{
      if(!got?.ok || code!==0) {
        // Only map fixed transport labels. Never echo upstream bodies, URLs or credentials.
        const msg={'The gateway rejected this credential or model.':'The provider rejected the account session or model.','The gateway reported an account or credit limit.':'The provider reported an account or credit limit.','The gateway is rate-limiting requests. Try again later.':'The provider rate limit was reached.','The gateway is temporarily unavailable.':'The provider is temporarily unavailable.'};
        msg['The gateway response was interrupted or timed out.']='The provider response was interrupted or timed out before it completed.';
        msg['The gateway returned an unsupported response type.']='The provider returned a response format SleepyCode does not support.';
        msg["The gateway reply exceeded the extension's size limit."]='The provider reply exceeded the local limit.';
        msg['The gateway timed out.']='The provider request timed out.';
        msg['The gateway requested a tool instead of a text reply. No tool was run.']='The provider requested a tool in Chat mode. No tool was run.';
        if(agent){msg['The gateway rejected the chat request.']='The provider rejected this Agent request. The model or route may not accept tools. Choose another model or switch to Chat.';
          msg['The model returned an invalid or unsupported workspace tool call.']='The provider returned an unsupported or invalid tool call. No unreviewed action ran.';
          msg['The model returned more than one workspace tool slot.']='The provider returned multiple tool slots. SleepyCode reviews one tool at a time, so these calls were not run.';
          msg['The gateway returned an unsupported structured stream frame.']='The provider stream did not match the supported Agent format. No incomplete call ran.';
          msg['The gateway reported a provider error in the tool stream.']='The provider reported an error during the Agent stream. No incomplete call ran.';
          msg['The model reached its token limit during a workspace tool call.']='The provider reached its token limit before completing a tool call. That call did not run.';
          msg['The workspace tool limit was reached before the model finished.']='The request reached the workspace tool limit before the model finished.';}
        return settle(Object.hasOwn(msg,got?.error)?msg[got.error]:'The request failed. Check your SleepyAI account, model and connection.');
      }
      if(!agent){
        if(typeof got.text!=='string'||Buffer.byteLength(got.text)>24*1024)return settle('The provider reply exceeded the local limit.');
        return settle(null,got.text);
      }
      if(Object.hasOwn(got,'text')&&!Object.hasOwn(got,'tool')&&Object.keys(got).length===2&&typeof got.text==='string'&&got.text.trim()&&Buffer.byteLength(got.text)<=24*1024)return settle(null,{text:got.text});
      const t=got.tool;
      if(!Object.hasOwn(got,'text')&&Object.keys(got).length===2&&validCall(t))return settle(null,{tool:t});
      settle('Invalid provider tool response.');
    });
    child.stdin.on('error',()=>settle('The native model transport stopped.'));
    child.stdin.end(frame);
  });
}
// One short-lived process per official account HTTP operation. Tokens never go
// in argv, env, errors, logs, filesystem or webview messages. SecretStorage is
// owned by the account layer. This deliberately never takes a caller-supplied URL.
function account(bin,op,args={},signal,create=spawnChild){
  const fail=code=>Object.assign(new Error('SleepyAI account operation did not complete.'),{code});
  const fields={start:[],poll:['deviceCode'],refresh:['refreshToken'],models:['accessToken']};
  if(!Object.hasOwn(fields,op)||!args||typeof args!=='object'||Array.isArray(args)||
    Object.keys(args).length!==fields[op].length||
    fields[op].some(k=>!Object.hasOwn(args,k)||typeof args[k]!=='string'||!args[k]||args[k].length>8192)){
    return Promise.reject(fail('invalid'));
  }
  if(signal?.aborted)return Promise.reject(fail('cancelled'));
  let frame;try{frame=jsonLine({op,...args},32*1024);}catch{return Promise.reject(fail('invalid'));}
  return new Promise((resolve,reject)=>{
    let child;try{child=create(bin,'account');}catch{return reject(fail('unavailable'));}
    let length=0,chunks=[],done=false;
    const finish=(error,value)=>{
      if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      chunks=[];try{child.stdin.destroy();child.kill();}catch{}
      if(error)reject(fail(error));else resolve(value);
    };
    const abort=()=>finish('cancelled');
    const timer=setTimeout(()=>finish('network'),18000);timer.unref?.();
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted){abort();return;}
    child.stdout.on('data',chunk=>{
      if(done)return;length+=chunk.length;if(length>65536){finish('invalid');return;}chunks.push(chunk);
    });
    child.once('error',()=>finish('unavailable'));
    child.once('close',code=>{
      if(done)return;
      const raw=Buffer.concat(chunks,length);chunks=[];
      if(!raw.length||raw.indexOf(10)!==raw.length-1){finish('invalid');return;}
      let value;try{value=JSON.parse(raw.subarray(0,-1));}catch{return finish('invalid');}
      if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.ok!=='boolean')return finish('invalid');
      if(!value.ok)return finish(['unauthorized','invalid','network','unavailable'].includes(value.error)?value.error:'invalid');
      if(code!==0)return finish('unavailable');
      const {ok:_,...result}=value;finish(null,result);
    });
    child.stdin.once('error',()=>finish('unavailable'));child.stdin.end(frame);
  });
}
// Selected local workspace facts are supplied by a guarded editor callback;
// this generic transport can only start the fixed, packaged workspace worker.
function workspacePipe(bin, mode, payload, maxRequest, maxReply, signal, create, decode){
  const fail=()=>new Error('Local workspace input unavailable.');
  if(signal?.aborted)return Promise.reject(fail());
  let frame;
  try{frame=jsonLine(payload,maxRequest);}catch{return Promise.reject(fail());}
  return new Promise((resolve,reject)=>{
    const child=create(bin,mode);let done=false,length=0,chunks=[];
    const settle=value=>{
      if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',stop);chunks=[];
      try{child.stdin.destroy();child.kill();}catch{}
      if(value!==undefined)resolve(value);else reject(fail());
    };
    const stop=()=>settle(),timer=setTimeout(stop,3500);timer.unref?.();
    signal?.addEventListener('abort',stop,{once:true});
    if(signal?.aborted){stop();return;}
    child.stdout.on('data',chunk=>{
      if(done)return;length+=chunk.length;
      if(length>maxReply){stop();return;}chunks.push(chunk);
    });
    child.once('error',stop);child.stdin.once('error',stop);
    child.once('close',code=>{
      if(done)return;
      try{
        const raw=Buffer.concat(chunks,length);
        if(code!==0||!raw.length||raw.indexOf(10)!==raw.length-1)return stop();
        settle(decode(JSON.parse(raw.toString('utf8'))));
      }catch{return stop();}
    });
    child.stdin.end(frame);
  });
}
const dec=s=>typeof s==='string'&&/^[0-9]{1,20}$/.test(s);
const ns=s=>typeof s==='string'&&/^-?[0-9]{1,24}$/.test(s);
const boundedPath=p=>typeof p==='string'&&p.startsWith('/')&&!p.startsWith('//')&&Buffer.byteLength(p)<=4096;
const boundedParents=(parents,max=63)=>Array.isArray(parents)&&parents.length>0&&parents.length<=25&&parents.every(p=>
  p&&Object.keys(p).length===3&&Number.isSafeInteger(p.depth)&&p.depth>=1&&p.depth<=max&&dec(p.dev)&&dec(p.ino));
function listSearchLocal(bin,directory,parents,limit,signal,create=spawnChild){
  if(!boundedPath(directory)||!boundedParents(parents,64)||!Number.isInteger(limit)||limit<1||limit>96)
    return Promise.reject(new Error('Local workspace input unavailable.'));
  const leaf=parents.at(-1);
  const payload={path:directory,parents,device:leaf.dev,inode:leaf.ino,limit};
  return workspacePipe(bin,'list-local',payload,16*1024,64*1024,signal,create,v=>{
    if(Object.keys(v).length!==4||v.ok!==true||typeof v.complete!=='boolean'||!Number.isInteger(v.visited)||
       v.visited<0||v.visited>limit||(!v.complete&&v.visited!==limit)||
       !Array.isArray(v.entries)||v.entries.length>v.visited||
       v.entries.some(e=>!e||Object.keys(e).length!==2||typeof e.directory!=='boolean'||typeof e.name!=='string'||
         !e.name||Buffer.byteLength(e.name)>240))return undefined;
    const {entries,complete,visited}=v;return {entries,complete,visited};
  });
}
function listLocal(bin,directory,device,inode,signal,create=spawnChild){
  if(!boundedPath(directory)||!dec(device)||!dec(inode))return Promise.reject(new Error('Local workspace input unavailable.'));
  return workspacePipe(bin,'list-local',{path:directory,device,inode},8*1024,64*1024,signal,create,v=>{
    if(Object.keys(v).length!==3||v.ok!==true||typeof v.complete!=='boolean'||!Array.isArray(v.entries)||
       v.entries.length>96||v.entries.some(e=>!e||Object.keys(e).length!==2||typeof e.directory!=='boolean'||
         typeof e.name!=='string'||!e.name||Buffer.byteLength(e.name)>240))return undefined;
    return {entries:v.entries,complete:v.complete};
  });
}
function readLocal(bin,absolute,evidence,signal,create=spawnChild){
  const fail=()=>Promise.reject(new Error('Local workspace input unavailable.'));
  if(!boundedPath(absolute)||!evidence||Object.keys(evidence).length!==2||!boundedParents(evidence.parents))return fail();
  const f=evidence.file;
  if(!f||Object.keys(f).length!==7||!dec(f.dev)||!dec(f.ino)||f.nlink!=='1'||!dec(f.size)||
     Number(f.size)>16*1024||!dec(f.mode)||!ns(f.mtime)||!ns(f.ctime))return fail();
  const payload={path:absolute,parents:evidence.parents,file:f};
  return workspacePipe(bin,'read-local',payload,16*1024,100*1024,signal,create,v=>{
    // An identified non-UTF-8 ordinary file is ineligible, not permission
    // to read a replacement path or to conceal an unavailable native worker.
    if(Object.keys(v).length===2&&v.ok===false&&v.error==='not_text')return null;
    if(Object.keys(v).length!==2||v.ok!==true||typeof v.text!=='string')return undefined;
    const text=Buffer.from(v.text,'utf8');
    if(text.length!==Number(f.size)||text.toString('utf8')!==v.text)return undefined;
    return text;
  });
}
module.exports={Bridge,inference,agentInference,listLocal,listSearchLocal,readLocal,account,executable,platformId,supportsWorkspaceTools,reader};
