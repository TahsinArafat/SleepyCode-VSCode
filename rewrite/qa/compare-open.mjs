/**
 * Bounded, offline experiment. Does not start VS Code or any configured provider.
 * Node >=22.18 (for the 0.11.1 TypeScript reference), no npm install.
 * node --max-old-space-size=64 rewrite/qa/compare-open.mjs legacy "/path/to/0.11.1"
 * node --max-old-space-size=64 rewrite/qa/compare-open.mjs native "/path/to/sleepycore"
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, target] = process.argv.slice(2);
if (!['legacy','native'].includes(mode) || !target) throw Error('usage: compare-open.mjs legacy <old-checkout> | native <core-executable>');
const checkpoints = [32, 256, 1024];
const text = i => ('fixture-' + i + ':').padEnd(4096, 'x');
const item = i => ({id:String(i), role:i%2?'assistant':'user', text:text(i),timestamp:i});
const byteSize = val => Buffer.byteLength(JSON.stringify(val));
const output = value => console.log(JSON.stringify(value));
const ms = value => Math.round(value * 1000) / 1000;

if (mode === 'legacy') {
  const dir = path.resolve(target);
  const source = rel => import(pathToFileURL(path.join(dir, rel)).href);
  const [{itemsToTurns,buildInitialState},{webviewTranscriptItems},{initialWindow}] = await Promise.all([
    source('src/webview-adapter.ts'),source('src/webview-payload-core.ts'),source('webview-ui/sidebar/windowing.ts')]);
  for (const n of checkpoints) {
    const items=Array.from({length:n},(_,i)=>item(i));
    const start=performance.now();
    const turns=itemsToTurns(webviewTranscriptItems(items));
    const bytes=byteSize(buildInitialState({turns,activeId:'fixture'}));
    const elapsed=ms(performance.now()-start);
    const band=initialWindow(n/2);
    assert.equal(turns.length,n);
    output({mode:'legacy-bootstrap-projection',totalItems:n,inputTextBytes:n*4096,initialIpcJsonBytes:bytes,
      initiallyMountedGroups:band.end-band.start,projectAndSizeMs:elapsed,
      nodeProcessRssKiB:Math.round(process.memoryUsage.rss()/1024)});
  }
} else {
  // This executable speaks the offline in-process state protocol, not the network/provider.
  // Clean env, piped stdio, never launch a shell, never use/modify a real user profile.
  const spawning=performance.now();
  const child=spawn(path.resolve(target),['serve'],{cwd:path.dirname(path.resolve(target)),env:{LANG:'C',LC_ALL:'C'},stdio:['pipe','pipe','pipe'],windowsHide:true});
  const operationTimeoutMs=4000, overallTimeoutMs=30_000;
  let pending=null, seq=0, carry=Buffer.alloc(0), maxSampledRss=0;
  let stopped=false, failure=null;
  const poison = e => {
    if (!failure) failure=e;
    if(pending) { const p=pending; pending=null; clearTimeout(p.timer); p.reject(e); }
    if(!stopped) child.kill();
  };
  const maxLine=192*1024;
  child.on('error',poison);
  child.on('exit',(code,signal)=>{if(!stopped)poison(Error('core exited '+(signal??code)));});
  child.stdin.on('error',poison);
  child.stderr.resume();
  child.stdout.on('data',buf=>{
    try {
      carry=Buffer.concat([carry,buf]); if(carry.length>maxLine)throw Error('reply exceeded bounded fixture buffer');
      const i=carry.indexOf(10); if(i<0)return;
      const line=carry.subarray(0,i); carry=carry.subarray(i+1);
      if(!pending||carry.length)throw Error('unexpected reply framing');
      const obj=JSON.parse(line); const p=pending;
      assert.equal(obj.id,p.id);assert.equal(obj.v,1);
      pending=null;clearTimeout(p.timer);p.resolve({obj,lineBytes:line.length+1});
    }catch(e){poison(e);}
  });
  const timer=setTimeout(()=>poison(Error('overall fixture timeout')),overallTimeoutMs);
  function call(op,parameters={}) {
    if(failure) return Promise.reject(failure);
    if(pending) return Promise.reject(Error('fixture does not pipeline requests'));
    return new Promise((resolve,reject)=>{
      const id=++seq; pending={id,resolve,reject,timer:setTimeout(()=>poison(Error(op+' timeout')),operationTimeoutMs)};
      child.stdin.write(JSON.stringify({v:1,id,op,...parameters})+'\n');
    });
  }
  function rss() {
    if (process.platform==='win32' || !child.pid) return null;
    try {
      const kb=Number(execFileSync('/bin/ps',['-o','rss=','-p',String(child.pid)],{timeout:500,stdio:['ignore','pipe','ignore']}).toString().trim());
      if(!(kb>0)) return null; maxSampledRss=Math.max(kb,maxSampledRss); return kb;
    } catch {return null;}
  }
  function good(r) {assert.equal(r.obj.ok,true,'core operation rejected');return r.obj;}
  function stateCheck(s,n) {
    assert.ok(Array.isArray(s.entries)&&s.entries.length<=32);
    assert.ok(byteSize(s.entries)<=65536,'windowed entries exceed 64 KiB JSON');
    assert.equal(s.omitted+s.entries.length,n,'history count'); assert.equal(s.busy,false);
    if(n) {assert.equal(s.entries.at(-1).text,text(n-1));assert.equal(s.entries.at(-1).role,'assistant');}
  }
  try {
    const first=await call('state');
    const spawnToReplyMs=ms(performance.now()-spawning);
    stateCheck(good(first).state,0);
    output({mode:'native-cold-fresh-process',spawnToFirstStateMs:spawnToReplyMs,replyBytes:first.lineBytes,idleChildRssKiB:rss()});
    for(let i=0;i<checkpoints.at(-1);i+=2) {
      const begin=good(await call('begin',{text:text(i)}));
      assert.ok(Number.isSafeInteger(begin.turn),'missing turn');
      good(await call('finish',{turn:begin.turn,text:text(i+1)}));
      const n=i+2;
      if(checkpoints.includes(n)){
        const t=performance.now(),r=await call('state');
        const stateRoundTripMs=ms(performance.now()-t);
        stateCheck(good(r).state,n);
        output({mode:'native-windowed-state',totalItems:n,inputTextBytes:n*4096,residentEntries:r.obj.state.entries.length,
          omitted:r.obj.state.omitted,stateReplyBytes:r.lineBytes,stateRoundTripMs,childRssKiB:rss(),maxSampledChildRssKiB:maxSampledRss||null});
      }
    }
    const begin=good(await call('begin',{text:'cancel-fixture'}));
    const t=performance.now(), cancelled=good(await call('cancel',{turn:begin.turn}));
    assert.equal(cancelled.state.busy,false);
    const elapsed=ms(performance.now()-t);
    const late=await call('finish',{turn:begin.turn,text:'stale synthetic reply'});
    assert.equal(late.obj.ok,false,'stale completion should be rejected');
    output({mode:'native-cancel',cancelRoundTripMs:elapsed,staleCompletionRejected:true});
  } finally {
    stopped=true;clearTimeout(timer);if(pending)clearTimeout(pending.timer);child.stdin.end();
    const kill=setTimeout(()=>child.kill(),250);kill.unref();
  }
}
