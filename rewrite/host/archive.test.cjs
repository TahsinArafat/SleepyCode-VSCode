'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {spawn,spawnSync}=require('node:child_process');
const {createHash,randomUUID}=require('node:crypto');
const {Archive,LIMITS}=require('./archive.cjs');
const FOLDER='rust-history-archive-v1',rec=n=>'entry-'+String(n).padStart(4,'0')+'.bin';
async function fixture(t){
  // Only this mkdtemp tree is used; no VS Code setting, profile or real history.
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'sleepy-archive-test-'));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,'workspace-storage'),d=path.join(root,FOLDER);
  return {tmp,root,d,a:new Archive(root)};
}
const msg=(text,role='user')=>({role,text,at:1700000000000});
async function add(a,s){assert.deepEqual(await a.append(msg(s)),{saved:true});}
async function all(a){let cur=null,out=[];do{const p=await a.page(cur);out.push(...p.entries);cur=p.before;}while(cur);return out;}
async function exists(p){try{await fs.lstat(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
async function mkFixtureRecord(id,n,total,body){
  // Independent construction of published v1 bytes for quota and crash fixtures.
  const b=Buffer.from(body,'utf8'),p=Buffer.alloc(61);p.write('SCAR');p.write(id,4);p.writeUInt32BE(n,40);p[44]=1;p.writeDoubleBE(0,45);p.writeUInt32BE(b.length,53);p.writeUInt32BE(total,57);
  return Buffer.concat([p,createHash('sha256').update(p).update(b).digest(),b]);
}
test('constructor, empty pager and archive-off viewer never create or enumerate storage',async t=>{
  const {root,a}=await fixture(t);assert.equal(await exists(root),false);
  assert.deepEqual(await a.page(),{entries:[],before:null,total:0});
  let note;await a.show({workspace:{getConfiguration:()=>({get:()=>false})},window:{showInformationMessage:async s=>{note=s;}}});
  assert.match(note,/Recording off/);assert.equal(await exists(root),false);
  assert.equal((await new Archive(null).append(msg('x'))).reason,'unavailable');
});
test('foreground snapshot size is independent of history; four newest per page and exact Unicode on reopen',async t=>{
  const {a,root}=await fixture(t);const list=[];
  for(let i=0;i<43;i++){const s=i+' '+(i%2?'অভ্র 😴\n':'\ufeff 👩🏽‍💻 ');list.push(s);await add(a,s);}
  const opens=fs.open;let recordReads=0, requestedBytes=0;
  fs.open=async(p,...args)=>{const h=await opens.call(fs,p,...args);
    if(/entry-\d{4}\.bin$/.test(p)){recordReads++;const read=h.read.bind(h);h.read=(b,offset,len,...rest)=>{requestedBytes+=len;return read(b,offset,len,...rest);};}return h;};
  let first;
  try{const cold=new Archive(root);assert.equal(recordReads,0);first=await cold.page();}finally{fs.open=opens;}
  assert.equal(first.total,43);assert.equal(first.entries.length,LIMITS.page);assert.ok(recordReads<=LIMITS.page+1);assert.ok(requestedBytes<(LIMITS.page+1)*(LIMITS.assistant+100));
  assert.deepEqual((await all(new Archive(root))).map(x=>x.text),list.reverse());
});
test('role, UTF-8 bytes and dates are bounded; only the explicitly supplied visible text is saved',async t=>{
  const {a,d}=await fixture(t);for(const m of [msg('a'.repeat(16385)),msg('😀'.repeat(4097)),msg('\ud800'),msg('   '),{...msg('a'),at:'bad'},msg('x','system'),msg('x','constructor')])assert.equal((await a.append(m)).reason,'invalid');
  const m={...msg('visible only'),context:'synthetic attachment must not be stored',other:'hidden canary'};
  assert.deepEqual(await a.append(m),{saved:true});assert.deepEqual(await a.append(msg('a'.repeat(24576),'assistant')),{saved:true});
  assert.ok(!(await fs.readFile(path.join(d,rec(1)))).includes(Buffer.from('synthetic attachment')));
  assert.deepEqual((await a.page()).entries[1],{n:1,...msg('visible only')});
});
test('committed orphan rolls forward once, pending incomplete bytes do not displace acknowledged turns',async t=>{
  const {a,root,d}=await fixture(t);await add(a,'one');const old=await fs.readFile(path.join(d,'index.json'));
  await add(a,'two');await fs.writeFile(path.join(d,'index.json'),old);await fs.writeFile(path.join(d,'.record.pending'),'partial, never published');
  const reopened=new Archive(root);assert.deepEqual((await reopened.page()).entries.map(x=>x.text),['two','one']);
  assert.equal(JSON.parse(await fs.readFile(path.join(d,'index.json'))).n,2);assert.equal(await exists(path.join(d,'.record.pending')),false);
  await add(reopened,'three');assert.deepEqual((await all(reopened)).map(x=>x.n),[3,2,1]);
});
test('index repair validates whole immutable chain, refuses missing/damaged records without rewriting them',async t=>{
  const {a,d}=await fixture(t);for(const s of ['alpha','beta','gamma'])await add(a,s);
  const m=path.join(d,'index.json');await fs.writeFile(m,'{');
  await assert.rejects(a.page(),{kind:'damaged'});assert.deepEqual(await a.repair(),{count:3});
  assert.equal((await a.page()).total,3);
  const last=path.join(d,rec(3)),good=await fs.readFile(last),head=await fs.readFile(m);
  await fs.unlink(last);await assert.rejects(a.repair(),{kind:'damaged'});assert.deepEqual(await fs.readFile(m),head);
  const flipped=Buffer.from(good);flipped[flipped.length-1]^=1;await fs.writeFile(last,flipped);
  await assert.rejects(a.page(),{kind:'damaged'});assert.deepEqual(await a.append(msg('no overwrite')),{saved:false,reason:'damaged'});
  assert.deepEqual(await fs.readFile(last),flipped);
});
test('active and abandoned writes cannot cross a confirmed clear; interrupted clear resumes in its own directory',async t=>{
  const {a,root,d}=await fixture(t);for(let i=0;i<5;i++)await add(a,'old '+i);
  const old=(await a.page()).before;
  const first=a.append(msg('before')),cleared=a.clear(),last=a.append(msg('after'));
  assert.deepEqual(await Promise.all([first,cleared,last]),[{saved:true},{cleared:true},{saved:true}]);
  assert.deepEqual((await all(a)).map(e=>e.text),['after']);await assert.rejects(a.page(old),{kind:'changed'});
  await fs.rename(d,path.join(root,'.'+FOLDER+'.clearing'));const fresh=new Archive(root);await add(fresh,'post-crash');
  assert.deepEqual((await all(fresh)).map(e=>e.text),['post-crash']);assert.equal(await exists(path.join(root,'.'+FOLDER+'.clearing')),false);
});
test('root links, record links, hard-linked and unrelated files fail closed without modifying their targets',async t=>{
  const {tmp,a,root,d}=await fixture(t);const reference=path.join(tmp,'unrelated.txt');await fs.writeFile(reference,'preserve');await add(a,'one');
  await fs.unlink(path.join(d,rec(1)));await fs.link(reference,path.join(d,rec(1)));
  assert.equal((await a.clear()).reason,'damaged');assert.equal(await fs.readFile(reference,'utf8'),'preserve');
  await fs.unlink(path.join(d,rec(1)));await fs.writeFile(path.join(d,'foreign.txt'),'unowned');
  assert.equal((await a.clear()).reason,'damaged');assert.equal(await fs.readFile(path.join(d,'foreign.txt'),'utf8'),'unowned');
  let linked=true;try{await fs.symlink(root,path.join(tmp,'root-alias'),process.platform==='win32'?'junction':'dir');}catch(e){if(process.platform==='win32'&&e.code==='EPERM')linked=false;else throw e;}
  if(linked){assert.equal((await new Archive(path.join(tmp,'root-alias')).append(msg('no'))).reason,'damaged');}
});
test('a dead owner is recoverable, a live owner is never evicted',async t=>{
  const {root,a}=await fixture(t);await add(a,'first');const l=path.join(root,'.'+FOLDER+'.lock');
  const dead=spawnSync(process.execPath,['-e',''],{stdio:'ignore'}).pid;assert.ok(dead>0);
  const stale={pid:dead,token:randomUUID()};await fs.writeFile(l,JSON.stringify(stale));await add(a,'second');
  const mine=JSON.stringify({pid:process.pid,token:randomUUID()});await fs.writeFile(l,mine);
  assert.equal((await a.append(msg('busy'))).reason,'busy');assert.equal(await fs.readFile(l,'utf8'),mine);await fs.unlink(l);
  assert.deepEqual((await all(a)).map(e=>e.text),['second','first']);
});
test('concurrent independent extension hosts never acknowledge overwritten or duplicated records',async t=>{
  const {a,root}=await fixture(t);await add(a,'parent');
  const worker="const {Archive}=require(process.argv[1]);(async()=>{const a=new Archive(process.argv[2]);for(let i=0;i<10;i++){const text=process.argv[3]+i;let o;for(let j=0;j<8;j++){o=await a.append({role:'user',text});if(o.saved)break;if(o.reason!=='busy')throw Error(o.reason);}if(!o.saved)throw Error('busy');}})().catch(e=>{console.error(e.message);process.exitCode=1;});";
  const launch=id=>new Promise((ok,no)=>{const p=spawn(process.execPath,['-e',worker,require.resolve('./archive.cjs'),root,id],{stdio:['ignore','ignore','pipe']});let stderr='';p.stderr.on('data',b=>stderr+=b);p.on('error',no);p.on('close',code=>code?no(Error('worker: '+stderr)):ok());});
  await Promise.all(['A','B','C'].map(launch));
  const e=await all(a);assert.equal(e.length,31);assert.equal(new Set(e.map(x=>x.text)).size,31);assert.deepEqual(e.map(x=>x.n),Array.from({length:31},(_,i)=>31-i));
});
test('full 32 MiB synthetic record chain refuses the next save and leaves its oldest entry intact',async t=>{
  const {a,d}=await fixture(t);await add(a,'keep');
  const h=JSON.parse(await fs.readFile(path.join(d,'index.json'))),latest='a'.repeat(LIMITS.assistant);
  let total=h.bytes,n=1;
  while(total+93+1<=LIMITS.bytes){
    const batch=[];
    for(let chunk=0;chunk<16&&total+94<=LIMITS.bytes;chunk++){
      const size=Math.min(LIMITS.assistant,LIMITS.bytes-total-93),body=size===latest.length?latest:latest.slice(0,size);total+=size+93;n++;
      batch.push(fs.writeFile(path.join(d,rec(n)),await mkFixtureRecord(h.id,n,total,body)));
    }
    await Promise.all(batch);
  }
  await fs.writeFile(path.join(d,'index.json'),JSON.stringify({id:h.id,n,bytes:total}));assert.equal(total,LIMITS.bytes);
  assert.deepEqual(await a.append(msg('over limit')),{saved:false,reason:'limit'});
  assert.equal((await a.page({id:h.id,end:1})).entries[0].text,'keep');assert.equal((await a.page()).total,n);
});
test('entry count is capped independently from disk bytes',async t=>{
  const {a,d}=await fixture(t);await add(a,'keep');const h=JSON.parse(await fs.readFile(path.join(d,'index.json'))),old=h.bytes;
  for(let n=2;n<=LIMITS.entries;){const batch=[];for(let i=0;i<32&&n<=LIMITS.entries;i++,n++)batch.push(fs.writeFile(path.join(d,rec(n)),await mkFixtureRecord(h.id,n,old+(n-1)*94,'x')));await Promise.all(batch);}
  await fs.writeFile(path.join(d,'index.json'),JSON.stringify({id:h.id,n:LIMITS.entries,bytes:old+(LIMITS.entries-1)*94}));
  assert.equal((await a.append(msg('over count'))).reason,'limit');assert.equal((await a.page()).total,LIMITS.entries);
});
test('read-only native UI pages on demand, not on cold open, and provides only the chosen entry text',async t=>{
  const {a}=await fixture(t);for(let i=1;i<=6;i++)await add(a,'entry '+i+' আমি 😴');
  const rendered=[],titles=[];let provider,picks=0,disposed=false;
  const v={Uri:{from:obj=>({...obj,toString:()=>obj.scheme+':'+obj.path+'?'+obj.query})},
    workspace:{getConfiguration:k=>{assert.equal(k,'sleepycoderust');return {get:key=>{assert.equal(key,'archiveHistory');return false;}};},registerTextDocumentContentProvider:(scheme,p)=>{assert.equal(scheme,'sleepycode-archive-entry');provider=p;return{dispose:()=>{disposed=true;}};},
      openTextDocument:async uri=>({text:provider.provideTextDocumentContent(uri),uri})},
    window:{showQuickPick:async(items,o)=>{titles.push(o.placeHolder);return picks++===0?items.find(i=>i.dir==='older'):items.find(i=>i.entry?.n===1);},
      showTextDocument:async(doc,opts)=>{assert.equal(opts.preview,true);rendered.push(doc.text);assert.equal(provider.provideTextDocumentContent({toString:()=>'/unrelated'}),'');},
      showWarningMessage:async m=>{assert.fail(m);}}};
  await a.show(v);assert.deepEqual(rendered,['entry 1 আমি 😴']);assert.ok(disposed);assert.equal(picks,2);assert.match(titles[0],/Recording off.*Read-only/);
});

test('clear in another host while a picker is open cannot reopen an obsolete entry',async t=>{
  const {a,root}=await fixture(t);await add(a,'old private entry');const notices=[];
  const v={workspace:{getConfiguration:()=>({get:()=>true}),registerTextDocumentContentProvider:()=>assert.fail('stale provider')},
    window:{showQuickPick:async items=>{await new Archive(root).clear();return items[0];},showWarningMessage:s=>{notices.push(s);}}};
  await a.show(v);assert.ok(notices.some(s=>s.includes('cleared')));
});
