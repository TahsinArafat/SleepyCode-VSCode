'use strict';
// Synthetic saved files only. No actual editor, language server, real workspace,
// provider, browser, account, or network participates in these tests.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {runQuery}=require('./workspace-query.cjs');

const FAIL='Workspace query unavailable.';
const uri=p=>({scheme:'file',authority:'',query:'',fragment:'',fsPath:p});
async function fixture(t) {
  const anchor=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'sleepy-query-fixture-')));
  t.after(()=>fs.rm(anchor,{recursive:true,force:true}));
  const root=path.join(anchor,'workspace');await fs.mkdir(root);
  const f={anchor,root,diagCalls:[],records:[]};
  f.v={
    env:{},
    workspace:{isTrusted:true,workspaceFolders:[{uri:uri(root)}],textDocuments:[],
      openTextDocument(){assert.fail('cached diagnostics must not open documents');}},
    Uri:{file:uri},
    window:{showQuickPick(){assert.fail('this module never requests UI approval');}},
    commands:{executeCommand(){assert.fail('this module never executes editor commands');}},
    languages:{getDiagnostics(u){
      assert(u?.scheme==='file'&&u.fsPath,'lookup must be for one exact local URI');
      f.diagCalls.push(u.fsPath);return f.onDiagnostics?f.onDiagnostics(u):f.records;
    }},
  };
  f.write=async(relative,data)=>{
    const p=path.join(root,...relative.split('/'));await fs.mkdir(path.dirname(p),{recursive:true});
    await fs.writeFile(p,data);return p;
  };
  f.native={readLocal:async(p,mark)=>{
    assert(Array.isArray(mark.parents)&&mark.parents.length>0);
    const b=await fs.readFile(p);
    assert.equal(b.length,Number(mark.file.size));
    return b;
  },listLocal:async(p,parents,limit)=>{
    assert(Array.isArray(parents)&&parents.length>0);
    const records=await fs.readdir(p,{withFileTypes:true});
    return {visited:Math.min(limit,records.length),complete:records.length<limit,
      entries:records.slice(0,limit).filter(x=>x.isFile()||x.isDirectory()).map(x=>({name:x.name,directory:x.isDirectory()}))};
  }};
  f.searchResult=(p,q,options)=>runQuery(f.v,{name:'search_workspace_text',path:p,query:q},{...f.native,...options});
  f.diagResult=(p,options)=>runQuery(f.v,{name:'get_workspace_diagnostics',path:p},{...f.native,...options});
  f.search=async(p,q,options)=>(await f.searchResult(p,q,options))?.text??FAIL;
  f.diag=async(p,options)=>(await f.diagResult(p,options))?.text??FAIL;
  return f;
}
function diagnostic(message,severity=0,start={line:0,character:2},end={line:0,character:5}) {
  return {message,severity,range:{start,end}};
}

test('literal case-sensitive UTF-8 search reads only one approved saved directory',async t=>{
  const f=await fixture(t);
  await f.write('src/feature.ts','আগে\nlet x = "বাংলা.+ 🎯";\r\n// বাংলাZZ and ৵\n');
  await f.write('src/other.js','Literal regex characters: [a-z]+.');
  await f.write('elsewhere/config.md','বাংলা.+ must not enter the result');
  let out=await f.search('src','বাংলা.+');
  assert.match(out,/^Local saved-file search/);
  assert.ok(out.includes('src/feature.ts:2:10: let x = "বাংলা.+ 🎯";'));
  assert.ok(!out.includes('বাংলাZZ')&&!out.includes('elsewhere'));
  assert.ok(!out.includes(f.root)&&!out.includes(f.anchor));
  out=await f.search('src','[a-z]+');
  assert.ok(out.includes('src/other.js:1:27: Literal regex characters: [a-z]+.'));
  assert.match(await f.search('src','primitive'),/No matches/);
  assert.match(await f.search('.','Literal regex'),/src\/other\.js/);
  assert.match(await f.search('.','literal regex'),/No matches/);
  assert.equal(f.diagCalls.length,0);
});
test('skips hidden/credential files or contents, dirty buffers, generated trees and binary bytes',async t=>{
  const f=await fixture(t);
  await f.write('src/main.rs','needle safe document');
  await f.write('src/dirty.ts','needle original-to-ignore');
  f.v.workspace.textDocuments.push({uri:uri(path.join(f.root,'src','dirty.ts')),isDirty:true});
  await f.write('src/.private/hidden.ts','needle hidden folder');
  await f.write('src/credentials.json','{"ordinary":"needle credential path"}');
  await f.write('src/node_modules/foreign.js','needle generated dependency');
  await f.write('src/missing.png','needle non-text extension');
  await f.write('src/signature.txt','needle fake-\0-binary');
  await f.write('src/invalid.rs',Buffer.from([0xff,0xfe,0x6e,0x65,0x65,0x64,0x6c,0x65]));
  await f.write('src/unsafe.ts','needle don\'t reveal fake assigned secret\nconst password = "SYNTHETIC_ONLY_VALUE";');
  await f.write('src/url.md','needle transcript with synthetic link\npostgres://fixture:test@fixture.invalid/data');
  await f.write('src/outside-line.md','needle /private/example.txt');
  await f.write('src/dirty-unrelated.md','needle safe unrelated');
  const out=await f.search('src','needle');
  assert.ok(out.includes('src/main.rs:1:1: needle safe document'));
  assert.ok(out.includes('src/dirty-unrelated.md:1:1: needle safe unrelated'));
  for(const p of ['original-to-ignore','.private','credentials.json','node_modules','missing.png','signature.txt',
    'invalid.rs','unsafe.ts','SYNTHETIC_ONLY_VALUE','url.md','outside-line.md','/private/example.txt']){
    assert.ok(!out.includes(p),p+' was not disclosed');
  }
  assert.equal(await f.search('src/.private','needle'),FAIL);
  assert.equal(await f.search('src/node_modules','needle'),FAIL);
});
test('links, hard-linked files, and linked workspace roots are not followed',async t=>{
  const f=await fixture(t);
  await f.write('src/tidy.ts','needle approved');
  const outside=path.join(f.anchor,'outside');await fs.mkdir(outside);
  await fs.writeFile(path.join(outside,'private.ts'),'needle synthetic outside body');
  try{
    await fs.symlink(outside,path.join(f.root,'src','outside-link'),'junction');
    await fs.symlink(path.join(outside,'private.ts'),path.join(f.root,'src','outside-file.ts'),'file');
    await fs.symlink(f.root,path.join(f.anchor,'alias'),'junction');
    await fs.link(path.join(outside,'private.ts'),path.join(f.root,'src','hard.ts'));
  }catch(e){
    if(process.platform==='win32'&&['EPERM','EACCES','ENOSYS'].includes(e?.code)){t.skip('test host cannot create fixture links');return;}
    throw e;
  }
  const out=await f.search('.','needle');
  assert.match(out,/src\/tidy\.ts:1:1: needle approved/);
  assert.ok(!/outside|hard\.ts/.test(out));
  assert.equal(await f.search('src/outside-link','needle'),FAIL);
  assert.equal(await f.diag('src/outside-file.ts'),FAIL);
  assert.equal(await f.diag('src/hard.ts'),FAIL);
  f.v.workspace.workspaceFolders=[{uri:uri(path.join(f.anchor,'alias'))}];
  assert.equal(await f.search('.','needle'),FAIL);
  assert.equal(f.diagCalls.length,0);
});
test('malformed requests and ambiguous/nonlocal workspaces return only a fixed status',async t=>{
  const f=await fixture(t);
  await f.write('approved.ts','needle');
  for(const relative of ['', './', '/private/example', 'src/..', 'src//foo', 'src/.', 'src\\old',
    'C:/Somewhere', 'src/foo\u202Ebar', 'src/.. ', 'src/dir.','src/\uff0e\uff0e','src/CON','src/%2E%2E']){
    assert.equal(await f.search(relative,'needle'),FAIL,relative);
  }
  for(const q of ['',null,'x'.repeat(129),'🙂'.repeat(33),'a\0b','a\nb','\ud800']){
    assert.equal(await f.search('.',q),FAIL);
  }
  assert.equal(await runQuery(f.v,{name:'different_tool',path:'.'},f.native),null);
  assert.equal(await runQuery(f.v,{name:'get_workspace_diagnostics',path:'approved.ts',query:'needle'},f.native),null);
  assert.equal(await f.diag('.'),FAIL);
  assert.equal(await f.diag('missing.ts'),FAIL);
  f.v.workspace.isTrusted=false;assert.equal(await f.search('.','needle'),FAIL);
  f.v.workspace.isTrusted=true;f.v.env.remoteName='fixture';
  assert.equal(await f.search('.','needle'),FAIL);delete f.v.env.remoteName;
  f.v.workspace.workspaceFolders.push({uri:uri(f.anchor)});
  assert.equal(await f.search('.','needle'),FAIL);
  f.v.workspace.workspaceFolders=[{uri:{...uri(f.root),scheme:'untitled'}}];
  assert.equal(await f.search('.','needle'),FAIL);
  assert.equal(f.diagCalls.length,0);
});
test('search bounds matching lines, UTF-8 snippets and scanned files',async t=>{
  const f=await fixture(t);
  await f.write('many.md',('a'.repeat(59)+'🌙needle'+ 'ম'.repeat(100)+'\n').repeat(35));
  const out=await f.search('.','needle');
  assert.ok(Buffer.byteLength(out)<=16*1024);
  assert.match(out,/limit reached/i);
  assert.equal(out.split('\n').filter(row=>row.startsWith('many.md:')).length,32);
  assert.ok(out.includes('🌙needle'));
  assert.ok(!out.includes('\ufffd'));
  const b=await fixture(t);
  await b.write('oversized.cpp','needle '+ 'x'.repeat(18*1024));
  for(let i=0;i<98;i++)await b.write('many/item'+i+'.ts','nothing matching');
  const bOut=await b.search('.','needle');
  assert.match(bOut,/No matches/);assert.match(bOut,/Scan limit reached/);assert.ok(!bOut.includes('oversized.cpp:'));
});
test('only existing diagnostics for the exact safe file, sanitized to position and message',async t=>{
  const f=await fixture(t);
  const saved=await f.write('src/report.ts','one line with code\nsecond line');
  f.records=[
    {...diagnostic('  Missing   conversion\nuse a safer type. ',1),source:'source field not shared',code:'diagnostic code not shared',
      relatedInformation:[{message:'related message must not be visible',location:{uri:uri(f.anchor)}}]},
    diagnostic('unsafe /private/fixture/outside.ts',0),
    diagnostic('fixture protocol https://example.invalid',0),
    diagnostic('Authorization: Bearer SYNTHETICSECRET12345',0),
    diagnostic('bad \u206f control',1),
    diagnostic('invalid rank',7),
    diagnostic('stale outside file',0,{line:9,character:0},{line:9,character:0}),
    diagnostic('reversed range',0,{line:1,character:0},{line:0,character:4}),
  ];
  const out=await f.diag('src/report.ts');
  assert.deepEqual(f.diagCalls,[saved]);
  assert.match(out,/^Existing editor diagnostics/);
  assert.match(out,/src\/report\.ts:1:3: Warning: Missing conversion use a safer type\./);
  for(const text of ['not shared','not be visible','outside','fixture protocol','Authorization',
    'SYNTHETICSECRET','control','invalid rank','reversed range',f.root,f.anchor]){
    assert.ok(!out.includes(text),text+' was not disclosed');
  }
  f.records=[];
  assert.match(await f.diag('src/report.ts'),/No eligible cached diagnostics/);
});
test('refuses cached diagnostics from dirty, credential-bearing or changed files',async t=>{
  const f=await fixture(t),dirty=await f.write('target.ts','original');
  f.v.workspace.textDocuments.push({uri:uri(dirty),isDirty:true});
  assert.equal(await f.diag('target.ts'),FAIL);
  const secret=await f.write('safe-name.ts','const password = "SYNTHETIC_SECRET_ONLY";');
  assert.equal(await f.diag('safe-name.ts'),FAIL);
  await f.write('credentials.json','ordinary');
  assert.equal(await f.diag('credentials.json'),FAIL);
  assert.deepEqual(f.diagCalls,[]);
  f.v.workspace.textDocuments=[];
  f.onDiagnostics=()=>{
    f.v.workspace.textDocuments=[{uri:uri(dirty),isDirty:true}];
    return [diagnostic('dirty buffer result should not escape')];
  };
  assert.equal(await f.diag('target.ts'),FAIL);
  assert.deepEqual(f.diagCalls,[dirty]);
  assert.ok(secret.startsWith(f.root));
});
test('cancellation, changing trust, or changing roots disclose no partial result',async t=>{
  const f=await fixture(t);
  await f.write('scratch.ts','needle');
  const signal=new AbortController();
  signal.abort();
  assert.equal(await f.search('.','needle',{signal:signal.signal}),FAIL);
  assert.equal(await f.diag('scratch.ts',{signal:signal.signal}),FAIL);
  const mid=new AbortController();
  f.onDiagnostics=()=>{mid.abort();return [diagnostic('never disclose late diagnostic')];};
  assert.equal(await f.diag('scratch.ts',{signal:mid.signal}),FAIL);
  f.onDiagnostics=()=>{f.v.workspace.isTrusted=false;return [diagnostic('wrong trust')];};
  assert.equal(await f.diag('scratch.ts'),FAIL);
  f.v.workspace.isTrusted=true;
  f.onDiagnostics=()=>{f.v.workspace.workspaceFolders=[{uri:uri(f.anchor)}];return [diagnostic('wrong scope')];};
  assert.equal(await f.diag('scratch.ts'),FAIL);
});

test('read and directory operations fail closed with missing, broken or malformed native helpers',async t=>{
  const f=await fixture(t);await f.write('one.ts','canary exact text');
  const s={name:'search_workspace_text',path:'.',query:'exact'};
  assert.equal(await runQuery(f.v,s),null);
  assert.equal(await f.searchResult('.','exact',{listLocal:undefined}),null);
  assert.equal(await f.searchResult('.','exact',{listLocal:async()=>({visited:0,complete:true,entries:[{name:'one.ts',directory:false}]})}),null);
  assert.equal(await f.searchResult('.','exact',{readLocal:async()=>{throw Error('synthetic native failure');}}),null);
  assert.equal(await f.diagResult('one.ts',{readLocal:undefined}),null);
  assert.deepEqual(f.diagCalls,[]);
});
test('post-preview recheck does not enumerate or open unreviewed sources; refuses changed hits and can be used only once',async t=>{
  const f=await fixture(t),x=await f.write('src/one.ts','needle exact text');
  const calls=[];
  const listLocal=async(...args)=>{calls.push('list');return f.native.listLocal(...args);};
  const readLocal=async(...args)=>{calls.push(args[0]);return f.native.readLocal(...args);};
  const s=await f.searchResult('src','needle',{listLocal,readLocal});
  assert.ok(s.text.includes('needle exact text'));
  assert.deepEqual(calls,['list',x]);
  assert.equal(await s.recheck(),true);assert.deepEqual(calls,['list',x,x]);
  assert.equal(await s.recheck(),false);
  const stale=await f.searchResult('src','needle',{listLocal,readLocal});
  await fs.writeFile(x,'needle new text');
  assert.equal(await stale.recheck(),false);
  assert.ok(stale.text.includes('needle exact text')&&!stale.text.includes('needle new text'));
  const changedScope=await f.searchResult('src','needle');
  await f.write('src/new.ts','never read after approval');
  assert.equal(await changedScope.recheck(),false);
});
test('cache-only diagnostics rechecks exact saved file and declines replaced cache without sending either version',async t=>{
  const f=await fixture(t),p=await f.write('a.ts','valid source here');
  f.records=[diagnostic('previous cached message')];
  const s=await f.diagResult('a.ts');
  assert.match(s.text,/may be stale/);assert(s.text.includes('previous cached message'));
  f.records=[diagnostic('different cached message')];
  assert.equal(await s.recheck(),false);assert.deepEqual(f.diagCalls,[p,p]);
  const current=await f.diagResult('a.ts');
  assert.equal(await current.recheck(),true);
  const dirty=await f.diagResult('a.ts');f.v.workspace.textDocuments=[{uri:uri(p),isDirty:true}];
  assert.equal(await dirty.recheck(),false);
});
test('a cancelled or stale reader result cannot publish any partial hits',async t=>{
  const f=await fixture(t);await f.write('one.ts','needle');
  const a=new AbortController();
  const s=await f.searchResult('.','needle',{signal:a.signal,readLocal:async(_file,_mark,nativeSignal)=>{
    assert.equal(nativeSignal.aborted,false);a.abort();assert.equal(nativeSignal.aborted,true);return Buffer.from('needle');
  }});
  assert.equal(s,null);
});
test('native visited budget includes dot, ignored and non-returned entries and never exceeds 384',async t=>{
  const f=await fixture(t);for(let i=0;i<6;i++)await f.write('dir'+i+'/keep.txt','ordinary text');
  const seen=[];let visited=0;
  const out=await f.search('.','needle',{listLocal:async(p,parents,max)=>{
    seen.push(max);if(p===f.root){
      const six=await f.native.listLocal(p,parents,max);visited+=six.visited;return six;
    }
    visited+=max;return {visited:max,complete:false,entries:[]};
  }});
  assert.equal(visited,384);assert.deepEqual(seen,[96,96,96,96,90]);assert.match(out,/Scan limit reached/);
});
