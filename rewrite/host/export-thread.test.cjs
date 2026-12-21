'use strict';
// Fake native UI and bridge, real filesystem only inside disposable test
// workspaces/private staging. No real editor profile or account is opened.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {exportThread}=require('./export-thread.cjs');
const approved='Export local transcript';
function uri(p,opts={}){
  return {scheme:'file',fsPath:p,authority:'',query:'',fragment:'',...opts};
}
async function exists(p){try{await fs.lstat(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function later(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};}
async function until(fn){for(let i=0;i<150;i++){if(fn())return;await new Promise(r=>setTimeout(r,1));}assert.fail('synthetic checkpoint did not arrive');}
function row(n,text='Example '+n){return {seq:n,role:n%2?'user':'assistant',text};}
function defined(code){return Object.assign(new Error('fixture private-not-for-error message'),{code});}
async function fixture(t,{count=2,rows}={}){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'sleepy-export-fixture-')));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const f={root,dest:path.join(root,'transcript.jsonl'),thread:{id:3,revision:9,name:'Fixture thread',count},
    active:true,confirmed:[],save:[],progress:[],native:[],hooks:{},tokenCancel:new Set(),nativeSignals:[],meter:[],
    rows:rows??Array.from({length:Math.min(count,32)},(_,i)=>row(i+1))};
  f.cancelProgress=()=>{f.progressToken.isCancellationRequested=true;for(const fn of f.tokenCancel)fn();};
  f.progressToken={
    isCancellationRequested:false,
    onCancellationRequested(fn){f.tokenCancel.add(fn);return{dispose:()=>f.tokenCancel.delete(fn)};}
  };
  const v={
    Uri:{file:p=>uri(p)},ProgressLocation:{Notification:15},env:{openExternal:()=>assert.fail('export cannot open an external destination')},
    workspace:{
      isTrusted:true,workspaceFolders:[{uri:uri(root)}],
      getWorkspaceFolder:()=>f.rootUri===null?undefined:{uri:f.rootUri||uri(root)},
      openTextDocument:()=>assert.fail('export should not open a document'),
    },
    window:{
      showSaveDialog:async opts=>{f.save.push(opts);assert.equal(f.native.length,0);return f.hooks.save?f.hooks.save():uri(f.dest);},
      showWarningMessage:async(...args)=>{f.confirmed.push(args);assert.equal(f.native.length,0);return f.hooks.confirm?f.hooks.confirm():approved;},
      withProgress:async(opts,work)=>{
        f.progress.push(opts);
        return work({report:x=>f.meter.push(x)},f.progressToken);
      },
    },
  };
  const book={call:async(op,fields,{signal}={})=>{
    assert.ok(['export_page','check'].includes(op));
    assert.ok(signal instanceof AbortSignal,'all reads must propagate cancellation');
    f.nativeSignals.push(signal);f.native.push({op,fields});
    if(f.hooks[op])return f.hooks[op](fields,signal);
    if(op==='check')return {ok:true,thread:{...f.thread}};
    const rows=f.rows.filter(x=>fields.after===undefined||x.seq>fields.after);
    const entries=rows.slice(0,16);
    return {ok:true,thread:{...f.thread},entries,after:rows.length>entries.length?entries.at(-1).seq:null};
  }};
  f.v=v;f.book=book;
  f.export=(opts={})=>exportThread(v,book,f.thread,{stillCurrent:()=>f.active,...opts});
  return f;
}
function stageSpy(testCtx){
  const paths=[],native=fs.mkdtemp;
  fs.mkdtemp=async(prefix,...rest)=>{
    const created=await native.call(fs,prefix,...rest);
    if(prefix.includes('.sleepycoderust-export-'))paths.push(created);
    return created;
  };
  testCtx.after(()=>{fs.mkdtemp=native;});
  return paths;
}
async function cleaned(dirs){for(const d of dirs)assert.equal(await exists(d),false,'owned staging directory should be removed');}
function outcome(x,status){assert.deepEqual(x,{status});}

test('native Save As and separate consent precede any history read; exact chronological JSONL is published once',async t=>{
  const f=await fixture(t,{count:20});
  f.thread.name='Chat \\ "नाम" বাংলা';
  f.thread.name+='\u202e';
  f.rows[0]=row(15,'\u0000\ufeffLine one\r\nতথ্য 🌙\u2028\n<a href="javascript:no">');
  for(let i=1;i<20;i++)f.rows[i]=row(15+i,i===1?'Code \n\`\`\`\nthis is inert\n\`\`\`':'entry '+i);
  const dirs=stageSpy(t);
  f.hooks.check=async(fields)=>{
    assert.equal(await exists(f.dest),false,'there is no intermediate transcript under its final name');
    assert.equal(dirs.length,1);
    assert.equal(path.dirname(dirs[0]),path.dirname(f.dest));
    assert.equal(await exists(path.join(dirs[0],'transcript.tmp')),true);
    assert.deepEqual(fields,{id:3,revision:9});
    return {ok:true,thread:{...f.thread}};
  };
  assert.deepEqual(await f.export(),{status:'exported',count:20});
  assert.equal(f.save[0].title,approved);
  assert.equal(f.save[0].defaultUri.fsPath,path.join(f.root,'sleepycode-thread-3.jsonl'));
  assert.deepEqual(f.save[0].filters,{'JSON Lines':['jsonl']});
  assert.equal(f.confirmed[0][1].modal,true);
  assert.match(f.confirmed[0][1].detail,/plain text.*private content.*Repository or sync/i);
  assert.ok(f.confirmed[0][1].detail.includes('Thread #3 · revision 9 · 20 messages'));
  assert.ok(f.confirmed[0][1].detail.includes('Destination: '+f.dest));
  assert.ok(f.confirmed[0][1].detail.includes('Name: ')&&f.confirmed[0][1].detail.includes('\\u202e'));
  assert.ok(!f.confirmed[0][1].detail.includes('\u202e'));
  assert.equal(f.confirmed[0][2],approved);
  assert.deepEqual(f.progress,[{location:15,title:'Exporting local transcript',cancellable:true}]);
  assert.ok(f.meter.at(-1).message.includes('20 of 20'));
  assert.equal(f.tokenCancel.size,0);
  assert.deepEqual(f.native,[
    {op:'export_page',fields:{id:3,revision:9}},
    {op:'export_page',fields:{id:3,revision:9,after:30}},
    {op:'check',fields:{id:3,revision:9}},
  ]);
  const raw=await fs.readFile(f.dest,'utf8');
  assert.ok(raw.endsWith('\n')&&raw.includes('\\u2028')&&!raw.includes(f.root));
  const lines=raw.trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(lines[0],{type:'sleepycode.named-thread',version:1,thread:{...f.thread}});
  assert.deepEqual(lines.slice(1),f.rows.map(e=>({type:'message',...e})));
  const st=await fs.stat(f.dest);
  if(process.platform!=='win32')assert.equal(st.mode&0o777,0o600);
  assert.equal(st.nlink,1);
  await cleaned(dirs);
});
test('empty named thread has explicit count and one metadata line',async t=>{
  const f=await fixture(t,{count:0,rows:[]});
  assert.deepEqual(await f.export(),{status:'exported',count:0});
  const raw=(await fs.readFile(f.dest,'utf8')).split('\n');
  assert.equal(raw.length,2);
  assert.equal(JSON.parse(raw[0]).thread.count,0);
  assert.deepEqual(f.native.map(x=>x.op),['export_page','check']);
});
test('decline, Save As dismissal, missing current guard, unavailable trust and pre-abort never read or stage',async t=>{
  const dirs=stageSpy(t);
  const a=await fixture(t);a.hooks.save=()=>undefined;
  outcome(await a.export(),'cancelled');
  assert.equal(a.confirmed.length,0);
  const b=await fixture(t);b.hooks.confirm=()=> 'Save anyway';
  outcome(await b.export(),'cancelled');
  assert.equal(b.progress.length,0);
  const c=await fixture(t);
  outcome(await c.export({stillCurrent:undefined}),'invalid');assert.deepEqual(c.save,[]);
  c.v.workspace.isTrusted=false;
  outcome(await c.export(),'unavailable');assert.deepEqual(c.save,[]);
  c.v.workspace.isTrusted=true;c.v.env.remoteName='remote-ssh';
  outcome(await c.export(),'unavailable');assert.deepEqual(c.save,[]);
  const stop=new AbortController();stop.abort();c.v.env.remoteName=undefined;
  outcome(await c.export({signal:stop.signal}),'cancelled');assert.deepEqual(c.save,[]);
  assert.deepEqual(dirs,[]);
  for(const f of [a,b,c]){assert.deepEqual(f.native,[]);assert.equal(await exists(f.dest),false);}
});
test('unavailable initial destinations and collisions cannot reach approval or open a transcript',async t=>{
  const f=await fixture(t);
  for(const u of [
    uri(path.join(path.dirname(f.root),'outside-unopened.jsonl')),
    uri(path.join(f.root,'x.json')),
    uri(path.join(f.root,'.private','file.jsonl')),
    uri(f.root+'/tmp/../test.jsonl'),
    uri(f.dest,{authority:'elsewhere'}),
    uri(f.dest,{scheme:'vscode-remote'}),
    uri(f.dest,{query:'redirect'}),
  ]){
    f.hooks.save=()=>u;
    outcome(await f.export(),'invalid');
  }
  const existing='fixture must remain';
  await fs.writeFile(f.dest,existing);
  f.hooks.save=undefined;
  outcome(await f.export(),'exists');
  assert.equal(await fs.readFile(f.dest,'utf8'),existing);
  assert.deepEqual(f.native,[]);assert.deepEqual(f.confirmed,[]);
});
test('linked path components and a final symlink cannot be used',async t=>{
  if(process.platform==='win32'){t.skip('Junction creation can require Windows Developer Mode');return;}
  const f=await fixture(t);
  const other=path.join(f.root,'native-dir'),alias=path.join(f.root,'alias');
  await fs.mkdir(other);
  await fs.symlink(other,alias,'dir');
  f.hooks.save=()=>uri(path.join(alias,'result.jsonl'));
  outcome(await f.export(),'invalid');
  const victim=path.join(other,'existing.txt');
  await fs.writeFile(victim,'do not modify fixture');
  await fs.symlink(victim,f.dest);
  f.hooks.save=undefined;
  outcome(await f.export(),'exists');
  assert.equal(await fs.readFile(victim,'utf8'),'do not modify fixture');
  assert.equal(f.native.length,0);
});
test('replacing the destination directory during affirmative dialog fails before any native read',async t=>{
  const f=await fixture(t),d=path.join(f.root,'chosen');
  await fs.mkdir(d);
  f.dest=path.join(d,'backup.jsonl');
  f.hooks.confirm=async()=>{
    await fs.rename(d,path.join(f.root,'old'));
    await fs.mkdir(d);
    return approved;
  };
  outcome(await f.export(),'changed');
  assert.equal(await exists(f.dest),false);
  assert.deepEqual(f.native,[]);
});
test('a changed current thread/revision stops during pages or during the last native check',async t=>{
  const dirs=stageSpy(t);
  const a=await fixture(t);
  a.hooks.export_page=()=>{
    const old={...a.thread};a.thread.revision++;
    return {thread:old,entries:a.rows,after:null};
  };
  outcome(await a.export(),'changed');
  assert.equal(await exists(a.dest),false);
  const b=await fixture(t);
  b.hooks.check=()=>{throw defined('conflict');};
  outcome(await b.export(),'changed');
  assert.equal(await exists(b.dest),false);
  assert.deepEqual(b.native.map(x=>x.op),['export_page','check']);
  const c=await fixture(t);
  c.hooks.check=()=>({thread:{...c.thread,revision:c.thread.revision+1}});
  outcome(await c.export(),'changed');assert.equal(await exists(c.dest),false);
  await cleaned(dirs);
});
test('native progress cancellation invalidates pending reads and ignores their eventual responses',async t=>{
  const dirs=stageSpy(t);
  const f=await fixture(t);const pending=later();
  f.hooks.export_page=()=>pending.promise;
  const task=f.export();await until(()=>f.native.length===1);
  f.cancelProgress();
  outcome(await task,'cancelled');
  assert.ok(f.nativeSignals[0].aborted);
  pending.resolve({ok:true,thread:{...f.thread},entries:f.rows,after:null});
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(f.native.map(x=>x.op),['export_page']);
  assert.equal(f.tokenCancel.size,0);
  assert.equal(await exists(f.dest),false);
  await cleaned(dirs);
});
test('caller AbortSignal prevents publish even while optimistic native check is waiting',async t=>{
  const dirs=stageSpy(t);
  const f=await fixture(t),pending=later(),stop=new AbortController();
  f.hooks.check=()=>pending.promise;
  const running=f.export({signal:stop.signal});await until(()=>f.native.length===2);stop.abort();
  outcome(await running,'cancelled');
  pending.resolve({thread:{...f.thread}});
  assert.ok(f.nativeSignals[1].aborted);
  assert.equal(await exists(f.dest),false);
  await cleaned(dirs);
});
test('invalid helper pages never expose rows or create a final file',async t=>{
  const dirs=stageSpy(t);
  const bad=[
    f=>({thread:f.thread,entries:[row(2),row(3)],after:null}),
    f=>({thread:f.thread,entries:[row(1),row(1)],after:null}),
    f=>({thread:f.thread,entries:[row(1),row(4)],after:null}),
    f=>({thread:f.thread,entries:[row(1)],after:null}),
    f=>({thread:f.thread,entries:[row(1)],after:99}),
    f=>({thread:f.thread,entries:[row(1),row(2)],after:2}),
    f=>({thread:f.thread,entries:[row(1,'\ud800'),row(2)],after:null}),
    f=>({thread:f.thread,entries:[row(1,'a'.repeat(16385)),row(2)],after:null}),
    f=>({thread:f.thread,entries:[{...row(1),token:'test-private'},row(2)],after:null}),
    f=>({thread:f.thread,entries:[row(1),row(2)],after:null,folder:f.root}),
    f=>({ok:false,thread:f.thread,entries:[row(1),row(2)],after:null}),
    f=>({thread:f.thread,entries:Array.from({length:17},(_,i)=>row(i+1)),after:null}),
    f=>({thread:{...f.thread,url:f.root},entries:[row(1),row(2)],after:null}),
  ];
  for(const response of bad){
    const f=await fixture(t);f.hooks.export_page=()=>response(f);
    outcome(await f.export(),'invalid');
    assert.equal(await exists(f.dest),false);
    assert.deepEqual(f.native.map(x=>x.op),['export_page']);
  }
  await cleaned(dirs);
});
test('one above-target escaped record may use the hard 72 KiB singleton envelope, but cannot share it',async t=>{
  const a=await fixture(t);
  const long='\u0000'.repeat(11_350)+' retained text';
  a.hooks.export_page=fields=>({thread:a.thread,entries:fields.after?[row(2,long)]:[row(1)],after:fields.after?null:1});
  assert.deepEqual(await a.export(),{status:'exported',count:2});
  const out=(await fs.readFile(a.dest,'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(out.at(-1).text,long);
  const b=await fixture(t);b.hooks.export_page=()=>({thread:b.thread,entries:[row(1),row(2,long)],after:null});
  outcome(await b.export(),'invalid');assert.equal(await exists(b.dest),false);
  const c=await fixture(t);c.hooks.export_page=fields=>({thread:c.thread,entries:fields.after?[row(2,'\0'.repeat(12_400))]:[row(1)],after:fields.after?null:1});
  outcome(await c.export(),'invalid');assert.equal(await exists(c.dest),false);
});
test('actual logical 32 MiB can stream, +1 byte is refused, and record count is independently capped',async t=>{
  const dirs=stageSpy(t),a=await fixture(t,{count:2048,rows:[]});
  const body='x'.repeat(16*1024);
  function next(f,extra){
    return({after=0})=>{
      const end=Math.min(after+3,f.thread.count),entries=[];
      for(let n=after+1;n<=end;n++)entries.push(row(n,n===f.thread.count&&extra?body+'x':body));
      return {thread:f.thread,entries,after:end===f.thread.count?null:end};
    };
  }
  a.hooks.export_page=next(a,false);
  assert.deepEqual(await a.export(),{status:'exported',count:2048});
  const size=(await fs.stat(a.dest)).size;
  assert.ok(size>32*1024*1024&&size<33*1024*1024);
  const b=await fixture(t,{count:2048,rows:[]});b.hooks.export_page=next(b,true);
  outcome(await b.export(),'invalid');assert.equal(await exists(b.dest),false);
  const c=await fixture(t,{count:8194,rows:[]});
  outcome(await c.export(),'invalid');assert.deepEqual(c.save,[]);
  await cleaned(dirs);
});
test('a target collision at the exclusive publish call keeps the competing file byte-for-byte',async t=>{
  const dirs=stageSpy(t),f=await fixture(t);
  const org=fs.link;
  fs.link=async(a,b)=>{
    if(b===f.dest)await fs.writeFile(b,'not our file',{flag:'wx'});
    return org.call(fs,a,b);
  };
  try{
    outcome(await f.export(),'exists');
    assert.equal(await fs.readFile(f.dest,'utf8'),'not our file');
  }finally{fs.link=org;}
  assert.deepEqual(f.native.map(x=>x.op),['export_page','check']);await cleaned(dirs);
});
test('unsupported hard links fail without replacing the destination or leaving owned staging',async t=>{
  const dirs=stageSpy(t),f=await fixture(t);
  const org=fs.link;
  fs.link=async()=>{throw defined('ENOTSUP');};
  try{
    outcome(await f.export(),'unavailable');
    assert.equal(await exists(f.dest),false);
  }finally{fs.link=org;}
  await cleaned(dirs);
});
test('cleanup does not erase a substituted non-owned staging file',async t=>{
  const dirs=stageSpy(t),f=await fixture(t);
  f.hooks.export_page=async()=>{
    assert.equal(dirs.length,1);
    const p=path.join(dirs[0],'transcript.tmp');
    await fs.unlink(p);
    await fs.writeFile(p,'a different inode owned by the synthetic test',{flag:'wx'});
    return {thread:f.thread,entries:f.rows,after:null};
  };
  t.after(async()=>{for(const d of dirs)await fs.rm(d,{recursive:true,force:true});});
  outcome(await f.export(),'changed');
  assert.equal(await exists(f.dest),false);
  assert.equal(await fs.readFile(path.join(dirs[0],'transcript.tmp'),'utf8'),'a different inode owned by the synthetic test');
});
