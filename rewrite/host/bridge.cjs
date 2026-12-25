'use strict';
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const MAX_FRAME = 384 * 1024;
const INFER_LIMIT = 160 * 1024;
function platformId(platform = process.platform, arch = process.arch, glibc) {
  if (platform === 'linux' && glibc === undefined) glibc = true;
  const name = platform === 'linux' && !glibc ? 'alpine' : platform;
  if (!['linux','alpine','darwin','win32'].includes(name) || !['arm64','x64'].includes(arch)) throw new Error('This extension host has no supported native build.');
  return name + '-' + arch;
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
const MAX_TOKENS = 1000000000000;
function boundedCount(v){return Number.isSafeInteger(v)&&v>=0&&v<=MAX_TOKENS?v:undefined;}
function boundedUsage(v){
  if(!v||typeof v!=='object')return undefined;
  const usage={input:boundedCount(v.input_tokens),output:boundedCount(v.output_tokens),total:boundedCount(v.total_tokens),cacheRead:boundedCount(v.cache_read_tokens)};
  return Object.values(usage).some(x=>x!==undefined)?usage:undefined;
}
function inference(bin,payload,signal,onPartial=()=>{},create=spawnChild){
  if(signal.aborted)return Promise.reject(new Error('Cancelled.'));
  let frame;
  try{frame=jsonLine(payload,768*1024);}catch(e){return Promise.reject(e);}
  return new Promise((resolve,reject)=>{
    const child=create(bin,'infer'); let done=false,got=null,parts=0,total=0;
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
        return settle(msg[got?.error] || 'The request failed. Check your SleepyAI account, model and connection.');
      }
      if(typeof got.text!=='string'||Buffer.byteLength(got.text)>24*1024)return settle('The provider reply exceeded the local limit.');
      settle(null,{text:got.text,usage:boundedUsage(got)});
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
  const fields={start:[],poll:['deviceCode'],refresh:['refreshToken'],models:['accessToken'],usage:['accessToken']};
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
module.exports={Bridge,inference,account,executable,platformId,reader,boundedUsage};
