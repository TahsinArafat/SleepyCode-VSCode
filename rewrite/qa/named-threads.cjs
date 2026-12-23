'use strict';
// Run against the extracted, matching-platform release binary:
// node --max-old-space-size=64 rewrite/qa/named-threads.cjs /path/to/sleepycore
// Calls only the native one-request threads entry point, in one private fixture root.
// The extension, a model/provider, the normal editor and real profiles are not used.
const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PAIRS = 512;
const ITEM_BYTES = 4096;
const MAX_THREADS = 128;
const LIST_ITEMS = 12;
const TAIL_ITEMS = 32;
const PAGE_ITEMS = 8;
const WIRE_BYTES = 64 * 1024;
const REPLY_LIMIT = 80 * 1024;
const MAX_RUNTIME_MS = 90_000;
const started = performance.now();
const size = value => Buffer.byteLength(JSON.stringify(value));
const ms = n => Math.round(n * 100) / 100;
const validPositive = n => Number.isSafeInteger(n) && n > 0;
const validNatural = n => Number.isSafeInteger(n) && n >= 0;

if (process.argv.length !== 3) throw Error('Usage: named-threads.cjs /absolute/path/to/packaged/sleepycore');
const bin = fs.realpathSync(path.resolve(process.argv[2]));
assert.ok(fs.statSync(bin).isFile(), 'sidecar must be the actual executable file');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sleepy-threads-fixture-'));
const root = fs.realpathSync(temp);
const env = {LANG:'C', LC_ALL:'C'};
if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
let requests = 0;
let maxTailEntries = 0;
let maxTailWire = 0;
let maxPageWire = 0;
let maxListWire = 0;

function options() {
  const left = MAX_RUNTIME_MS - (performance.now() - started);
  assert.ok(left > 0, 'overall named-threads fixture timeout');
  return {cwd:root, env, timeout:Math.max(1, Math.min(5000, Math.floor(left))), maxBuffer:REPLY_LIMIT, encoding:'buffer', windowsHide:true, shell:false};
}

function decode(op, out) {
  const data = Buffer.from(out);
  assert.ok(data.length > 1 && data.length <= REPLY_LIMIT, op + ' did not return a bounded reply');
  assert.equal(data.at(-1), 10, op + ' reply must end in a newline');
  assert.equal(data.indexOf(10), data.length-1, op + ' must return exactly one JSONL reply');
  const result = JSON.parse(data.toString('utf8'));
  assert.equal(typeof result.ok, 'boolean', op + ' reply needs an ok flag');
  return {result, bytes:data.length};
}

function call(req) {
  requests++;
  const proc = spawnSync(bin,['threads',root], {...options(),input:Buffer.from(JSON.stringify(req)+'\n','utf8'),stdio:['pipe','pipe','ignore']});
  assert.ifError(proc.error);
  assert.equal(proc.status,0,req.op+' process failed');
  return decode(req.op,proc.stdout);
}

function callAsync(req) {
  requests++;
  return new Promise((resolve,reject)=>{
    const child = execFile(bin,['threads',root],options(),(error,stdout)=>{
      if(error) { reject(new Error(req.op+' child failed: '+(error.code ?? error.signal ?? 'unknown'))); return; }
      try { resolve(decode(req.op,stdout)); } catch(e) { reject(e); }
    });
    child.stdin.on('error',e=>{if(e.code!=='EPIPE')reject(e);});
    child.stdin.end(JSON.stringify(req)+'\n');
  });
}

function accepted(reply) {
  const r=reply.result;
  assert.equal(r.ok,true,'unexpected native rejection: '+(r.error ?? 'unknown'));
  return r;
}

function refused(req,error) {
  const r=call(req).result;
  assert.equal(r.ok,false,req.op+' must be rejected');
  assert.equal(r.error,error,req.op+' returned wrong error');
}

function meta(thread) {
  assert.deepEqual(Object.keys(thread).sort(),['count','id','name','revision']);
  assert.ok(validPositive(thread.id) && validNatural(thread.revision) && validNatural(thread.count));
  assert.equal(typeof thread.name,'string');
  return thread;
}

function tail(reply,currentId,count) {
  const {thread,state}=accepted(reply);
  meta(thread);
  if (currentId !== undefined) assert.equal(thread.id,currentId);
  assert.equal(thread.count,count);
  assert.equal(state.busy,false);
  assert.ok(Array.isArray(state.entries) && state.entries.length<=TAIL_ITEMS,'tail exceeds 32 entries');
  assert.equal(state.entries.length % 2,0,'tail split a completed pair');
  assert.ok(size(state.entries)<=WIRE_BYTES,'tail entries exceeded 64 KiB of encoded JSON');
  assert.equal(state.omitted+state.entries.length,count,'tail has inconsistent omission/total');
  for(const [i,e] of state.entries.entries()) assert.equal(e.role,i%2?'assistant':'user');
  maxTailEntries=Math.max(maxTailEntries,state.entries.length);
  maxTailWire=Math.max(maxTailWire,reply.bytes);
  return {thread,state};
}

function text(role,i) {
  return ('synthetic-'+role+'-'+i+':').padEnd(ITEM_BYTES,role==='user'?'u':'a');
}

function checkList(expected) {
  let before;
  let previous=Infinity;
  const seen=new Set();
  let pages=0;
  do {
    const reply=call({op:'list',...(before===undefined?{}:{before})});
    const list=accepted(reply);
    maxListWire=Math.max(maxListWire,reply.bytes);
    assert.ok(reply.bytes<=WIRE_BYTES,'one metadata page exceeded 64 KiB');
    assert.deepEqual(Object.keys(list).sort(),['before','ok','threads'],'list must not hydrate any transcript');
    assert.ok(Array.isArray(list.threads) && list.threads.length<=LIST_ITEMS,'metadata page exceeds 12 rows');
    for(const row of list.threads) {
      meta(row);
      assert.ok(row.id<previous,'list rows must descend by ID across pages');
      previous=row.id;
      assert.ok(!seen.has(row.id) && expected.has(row.id),'list repeated or invented a thread');
      assert.deepEqual(row,expected.get(row.id),'metadata differs from reopened thread');
      seen.add(row.id);
    }
    before=list.before;
    if (before!==null) assert.ok(list.threads.length>0 && validPositive(before),'list did not advance the cursor');
    assert.ok(++pages<=MAX_THREADS+1,'unbounded list pagination');
  } while(before!==null);
  assert.equal(seen.size,expected.size,'list dropped a named thread');
  return pages;
}

function checkPages(id) {
  let before, initialBefore, lastSequence;
  let remaining=PAIRS*2;
  let upper=Infinity;
  let pages=0;
  do {
    const reply=call({op:'page',id,...(before===undefined?{}:{before})});
    const r=accepted(reply);
    maxPageWire=Math.max(maxPageWire,reply.bytes);
    assert.ok(reply.bytes<=WIRE_BYTES,'page exceeded the complete 64 KiB wire limit');
    assert.ok(Array.isArray(r.entries) && r.entries.length>0 && r.entries.length<=PAGE_ITEMS,'invalid page size');
    const hi=r.entries.at(-1).seq;
    assert.ok(validPositive(hi) && hi<upper,'older page repeated or did not advance');
    remaining-=r.entries.length;
    assert.ok(remaining>=0,'too many history entries');
    let previous=0;
    for (const [i,e] of r.entries.entries()) {
      const n=remaining+i;
      const role=n%2?'assistant':'user';
      assert.ok(validPositive(e.seq) && e.seq>previous,'page entries are not in chronological order');
      previous=e.seq;
      assert.equal(e.role,role);
      assert.equal(e.text,text(role,Math.floor(n/2)),'older page changed or crossed thread data');
    }
    if(pages===0){initialBefore=r.before;lastSequence=hi;}
    upper=r.entries[0].seq;
    before=r.before;
    if(before!==null) assert.equal(before,upper,'page cursor must identify its first entry (exclusive)');
    assert.ok(++pages<=PAIRS*2,'unbounded history pagination');
  } while(before!==null);
  assert.equal(remaining,0,'paging missed earlier content');
  assert.ok(validPositive(initialBefore));
  return {pages,initialBefore,lastSequence};
}

(async()=>{
  try {
    assert.equal(checkList(new Map()),1);
    assert.deepEqual(fs.readdirSync(root),[],'listing an empty workspace initialized storage');

    // Colliding human-readable titles identify separate histories. One can be renamed
    // without rewriting the other by matching a title.
    const title='Fixture duplicate লেখা';
    let a=tail(call({op:'create',name:title}),undefined,0).thread;
    let b=tail(call({op:'create',name:title}),undefined,0).thread;
    assert.notEqual(a.id,b.id);
    assert.equal(a.name,title);
    assert.equal(b.name,title);
    checkList(new Map([[a.id,a],[b.id,b]]));

    const oldB=b.revision;
    b=tail(call({op:'complete',id:b.id,revision:b.revision,user:'Independent বাবল\n"test"',assistant:'Thread B only.'}),b.id,2).thread;
    assert.equal(b.revision,oldB+1);
    const beforeRename=b.revision;
    b=meta(accepted(call({op:'rename',id:b.id,revision:b.revision,name:'Renamed fixture B'})).thread);
    assert.equal(b.name,'Renamed fixture B');
    assert.equal(b.revision,beforeRename+1);
    refused({op:'clear',id:b.id,revision:oldB},'conflict');
    refused({op:'rename',id:b.id,revision:oldB,name:'Stale rename'},'conflict');
    refused({op:'complete',id:b.id,revision:oldB,user:'Stale prompt',assistant:'Stale answer'},'conflict');

    // Two genuine one-shot processes contend using the same revision. The loser
    // may see the bounded writer lease busy or the newer durable revision.
    const contenders=['One','Two'].map(tag=>({op:'complete',id:b.id,revision:b.revision,user:'Contender '+tag,assistant:'Won '+tag}));
    const settled=await Promise.allSettled(contenders.map(callAsync));
    for (const outcome of settled) if(outcome.status==='rejected') throw outcome.reason;
    const race=settled.map(outcome=>outcome.value);
    const won=race.findIndex(x=>x.result.ok);
    assert.ok(won>=0 && race.filter(x=>x.result.ok).length===1,'both or neither concurrent commits won');
    assert.ok(['busy','conflict'].includes(race[1-won].result.error));
    const bState=tail(call({op:'load',id:b.id}),b.id,4);
    assert.equal(bState.thread.name,'Renamed fixture B','failing stale rename affected current title');
    assert.equal(bState.thread.revision,b.revision+1,'exactly one concurrent revision may become durable');
    assert.deepEqual(bState.state.entries,[
      {role:'user',text:'Independent বাবল\n"test"'},
      {role:'assistant',text:'Thread B only.'},
      {role:'user',text:contenders[won].user},
      {role:'assistant',text:contenders[won].assistant}
    ]);
    b=bState.thread;

    const seeding=performance.now();
    let newest;
    for(let i=0;i<PAIRS;i++){
      const completed=tail(call({op:'complete',id:a.id,revision:a.revision,user:text('user',i),assistant:text('assistant',i)}),a.id,(i+1)*2);
      assert.equal(completed.thread.revision,a.revision+1);
      assert.equal(completed.state.entries.at(-1).text,text('assistant',i));
      a=completed.thread;
      newest=completed.state;
    }
    const seedElapsedMs=ms(performance.now()-seeding);
    const reopened=call({op:'load',id:a.id});
    const {thread:loaded,state:live}=tail(reopened,a.id,PAIRS*2);
    assert.ok(reopened.bytes<=WIRE_BYTES,'loading fixture tail exceeded 64 KiB');
    assert.deepEqual(loaded,a);
    assert.deepEqual(live,newest,'new child did not recover the same tail');
    const older=checkPages(a.id);

    let short=tail(call({op:'create',name:'Count cap fixture'}),undefined,0);
    for(let i=0;i<22;i++){
      const prev=short.thread;
      short=tail(call({op:'complete',id:prev.id,revision:prev.revision,user:'Question '+i,assistant:'Answer '+i}),prev.id,(i+1)*2);
      assert.equal(short.thread.revision,prev.revision+1);
    }
    assert.equal(short.state.entries.length,TAIL_ITEMS,'count limit and byte limit must apply independently');
    assert.equal(short.state.omitted,44-TAIL_ITEMS);
    assert.ok(size(short.state.entries)<2*1024);
    // These fit each role's plain UTF-8 limit, but not the combined escaped window.
    const overWire={op:'complete',id:short.thread.id,revision:short.thread.revision,user:'"'.repeat(16*1024),assistant:String.fromCharCode(92).repeat(24*1024)};
    refused(overWire,'invalid_text');
    assert.deepEqual(tail(call({op:'load',id:short.thread.id}),short.thread.id,44),short,'rejected pair mutated history');

    const expected=new Map([[a.id,a],[b.id,b],[short.thread.id,short.thread]]);
    for(let i=expected.size;i<MAX_THREADS;i++){
      const row=tail(call({op:'create',name:'Unused fixture '+i}),undefined,0).thread;
      assert.ok(!expected.has(row.id),'thread slot collision');
      expected.set(row.id,row);
    }
    refused({op:'create',name:'One slot too many'},'quota');
    const listingPages=checkList(expected);
    assert.deepEqual(tail(call({op:'load',id:b.id}),b.id,4),bState,'loading or changing thread A touched B');
    const cleared=tail(call({op:'clear',id:a.id,revision:a.revision}),a.id,0);
    assert.equal(cleared.thread.revision,a.revision+1);
    assert.equal(cleared.thread.name,a.name,'clearing content must retain the named slot');
    const expired=accepted(call({op:'page',id:a.id,before:older.initialBefore}));
    assert.deepEqual(expired.entries,[],'clear exposed old page data');
    assert.equal(expired.before,null);
    const restarted=tail(call({op:'complete',id:a.id,revision:cleared.thread.revision,user:'After clear',assistant:'Fresh only.'}),a.id,2);
    const freshPage=accepted(call({op:'page',id:a.id}));
    assert.ok(freshPage.entries[0].seq>older.lastSequence,'clear reused stale sequence numbers');
    assert.deepEqual(freshPage.entries.map(({role,text})=>({role,text})),restarted.state.entries);
    assert.deepEqual(tail(call({op:'load',id:b.id}),b.id,4),bState,'clearing A touched B');
    console.log(JSON.stringify({fixture:'native-named-threads',passes:true,pairs:PAIRS,logicalTextBytes:PAIRS*ITEM_BYTES*2,
      loadBytes:reopened.bytes,maxTailEntries,maxTailWire,maxPageWire,maxListWire,olderPages:older.pages,listingPages,threadSlots:expected.size,
      byteLimitedTailEntries:live.entries.length,countLimitedTailEntries:short.state.entries.length,
      duplicateTitlesAreDistinct:true,staleRevisionsRejected:true,oneConcurrentWriter:true,clearInvalidatesOldPages:true,
      independentThreadsAcrossProcesses:true,requests,seedElapsedMs,totalMs:ms(performance.now()-started)}));
  } finally {
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
