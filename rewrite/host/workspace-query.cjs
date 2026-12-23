'use strict';
// One already-approved local workspace query. This module does not choose
// permissions, start an editor/language server, persist results, or send them.
// The caller must show the exact returned text before any external disclosure.
const fs=require('node:fs/promises');
const path=require('node:path');
const {TextDecoder}=require('node:util');
const {createHash}=require('node:crypto');

const SEARCH='search_workspace_text',DIAGNOSTICS='get_workspace_diagnostics';
const OUTPUT=16*1024,FILE_BYTES=16*1024,READ_BYTES=512*1024;
const MAX_ENTRIES=384,MAX_DIRS=48,MAX_LIST_ENTRIES=96,MAX_FILES=96,MAX_DEPTH=8,MAX_HITS=32;
const MAX_PATH=4096,MAX_RELATIVE=240,MAX_SEGMENTS=24,MAX_TABS=1024;
const digest=text=>createHash('sha256').update(text).digest('hex');
const MAX_DIAGNOSTICS=32,MAX_DIAGNOSTIC_INPUTS=256,DEADLINE_MS=2500;
const STOP=Symbol('workspace query stopped'),SKIP=Symbol('ineligible workspace data');
const UNSAFE=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f\ud800-\udfff\ufeff]/u;
const ENTRY_UNSAFE=/[\r\n\t\\/%<>:"|?*]/u;
const DEV=/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
const EXCLUDED=/^(?:node_modules|target|dist|build|out|bin|obj|vendor|coverage|__pycache__|private|credentials?|credential[-_]?store|secrets?|secret[-_]?store|private[-_]?keys?|keychains?|keyrings?)$/iu;
const CREDENTIAL=/^(?:(?:id_[a-z0-9_-]+|ssh_host_[a-z0-9_-]+_(?:key|cert)|secrets?|credentials?|auth|private[-_]?keys?|keychains?|keyrings?|kubeconfig|authorized_keys|known_hosts|passw(?:d|ords?)|passphrases?|shadow|htpasswd|access[-_]?tokens?|refresh[-_]?tokens?|tokens?|api[-_]?keys?|application_default_credentials|service[-_]?account(?:[-_]?keys?)?|firebase-adminsdk[-_a-z0-9]*)(?:\.[a-z0-9_-]+)*|terraform\.tfstate(?:\.backup)?)$/iu;
const KEY_FILE=/\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx|gpg|pgp|asc|env|tfstate)(?:\.|$)/iu;
const PACKAGED=/^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|cargo\.lock|bun\.lockb?|composer\.lock)$/iu;
const GENERATED=/\.min\.(?:js|css)$/iu;
const TEXT_EXT=new Set(('.c .h .cc .cpp .cxx .hh .hpp .hxx .go .rs .toml .js .mjs .cjs .jsx .ts .tsx .json .jsonc .md .mdx .txt .py .swift .java .kt .kts .cs .rb .php .vue .svelte .html .htm .css .scss .less .sql .graphql .gql .xml .yaml .yml .ini .lua .dart .r .sh .fish .zsh .bash .ps1 .bat .cmd .tex .lean .pl .ex .exs .erl .hrl .zig .cmake .proto .gradle .scala .hs .clj').split(' '));
const SPECIAL_TEXT=new Set(['dockerfile','makefile','gnumakefile','justfile','rakefile','gemfile']);
const KEY_BLOCK=/-----BEGIN (?:[A-Z0-9 ]{0,36} )?PRIVATE KEY(?: BLOCK)?-----/iu;
const KNOWN_SECRET=/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{14,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|sk-(?:proj-|svcacct-|ant-api[0-9]+-)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{25,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/u;
const AUTH_HEADER=/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{12,}\b/iu;
const AUTH_URL=/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s@/:?#"'<>]+:[^\s@/?#"'<>]+@/iu;
const CREDENTIAL_FIELD=/^(?:[a-z0-9]*apikey|[a-z0-9]*secret|[a-z0-9]*password|(?:access|refresh|auth|session|device|github|gitlab|slack|oauth)?token|passwd|privatekey(?:data)?|passphrase)$/iu;
const OUTSIDE_REFERENCE=/(?:\b[a-z][a-z0-9+.-]*:\/\/|(?:^|[\s("'=])(?:[A-Za-z]:[\\/]|\\\\|\/(?=[A-Za-z0-9_.-])))/u;
const VOLUMES=process.platform==='win32';

function containsCredentials(text) {
  if(KEY_BLOCK.test(text)||KNOWN_SECRET.test(text)||AUTH_HEADER.test(text)||AUTH_URL.test(text))return true;
  const assignment=/(?:^|[\s{,;])["']?([A-Za-z_][A-Za-z0-9_-]{1,63})["']?\s*[:=]\s*(?:"([^"\r\n]{1,2048})"|'([^'\r\n]{1,2048})'|([A-Za-z0-9._+\/=~-]{4,2048}))(?=$|[\s,;}\]])/gmu;
  for(const m of text.matchAll(assignment)){
    if(!CREDENTIAL_FIELD.test(m[1].replace(/[_-]/g,'')))continue;
    const value=(m[2]??m[3]??m[4]??'').trim();
    if(!value||/^(?:<[^>]+>|\$\{[^}]+\}|undefined|null|your[-_ ].*|change[-_ ]?me|placeholder|redacted)$/iu.test(value))continue;
    if(m[2]!==undefined||m[3]!==undefined)return true;
    // Dotted object references are not literal values. Treat other bare
    // assignments conservatively, even in lowercase binding/config fields.
    if(!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/u.test(value))return true;
  }
  return false;
}

function segment(name,isFile=false) {
  if(typeof name!=='string'||!name||name.length>MAX_RELATIVE||Buffer.byteLength(name)>MAX_RELATIVE||
     ENTRY_UNSAFE.test(name)||UNSAFE.test(name))return false;
  const normalized=name.normalize('NFKC');
  if(!normalized||normalized!==normalized.trim()||normalized.startsWith('.')||normalized.endsWith('.')||
     ENTRY_UNSAFE.test(normalized)||UNSAFE.test(normalized)||DEV.test(normalized)||
     EXCLUDED.test(normalized)||KEY_FILE.test(normalized)||containsCredentials(normalized))return false;
  return !isFile||(!CREDENTIAL.test(normalized)&&!PACKAGED.test(normalized)&&!GENERATED.test(normalized));
}
function textFilename(name) {
  const n=name.normalize('NFKC').toLowerCase();
  return SPECIAL_TEXT.has(n)||TEXT_EXT.has(path.extname(n));
}
function pathParts(p,rootAllowed) {
  if(rootAllowed&&p==='.')return [];
  if(typeof p!=='string'||!p||p.length>MAX_RELATIVE||Buffer.byteLength(p)>MAX_RELATIVE)return null;
  const pieces=p.split('/');
  if(pieces.length>MAX_SEGMENTS||!pieces.every((s,i)=>segment(s,!rootAllowed&&i===pieces.length-1)))return null;
  return pieces;
}
function queryOk(q) {
  return typeof q==='string'&&q.length>0&&q.length<=128&&Buffer.byteLength(q)<=128&&
    !!q.trim()&&!UNSAFE.test(q)&&!/[\r\n\t]/u.test(q)&&!containsCredentials(q)&&!OUTSIDE_REFERENCE.test(q);
}
function fileUri(u) {
  return !!(u?.scheme==='file'&&!u.authority&&!u.query&&!u.fragment&&typeof u.fsPath==='string');
}
function workspace(v) {
  const w=v?.workspace,folders=w?.workspaceFolders;
  if(w?.isTrusted!==true||v.env?.remoteName||!Array.isArray(folders)||folders.length!==1||!fileUri(folders[0]?.uri))return null;
  const p=folders[0].uri.fsPath,root=path.parse(p).root;
  if(!path.isAbsolute(p)||!root||p===root||p.length>MAX_PATH||Buffer.byteLength(p)>MAX_PATH||
     /[\x00-\x1f\x7f]/u.test(p)||path.normalize(p)!==p||p.startsWith('//')||p.startsWith('\\\\')||
     (VOLUMES&&!/^[A-Za-z]:[\\/]$/u.test(root)))return null;
  return p;
}
const volumeKey=p=>VOLUMES?p[0].toLowerCase()+p.slice(1):p;
function dirtyKey(p) {
  const fixed=path.normalize(p);
  return VOLUMES||process.platform==='darwin'?fixed.normalize('NFC').toLowerCase():fixed;
}
function cleanBuffer(ctx,p) {
  const docs=ctx.v.workspace.textDocuments;
  if(!Array.isArray(docs)||docs.length>MAX_TABS)throw STOP;
  const key=dirtyKey(p);
  return !docs.some(d=>d?.isDirty===true&&fileUri(d.uri)&&dirtyKey(d.uri.fsPath)===key);
}
function checkpoint(ctx) {
  if(ctx.stopped||ctx.signal.aborted||!ctx.current()||performance.now()>=ctx.deadline||workspace(ctx.v)!==ctx.root)throw STOP;
}
async function op(ctx,f) {
  checkpoint(ctx);
  const r=await f();
  checkpoint(ctx);
  return r;
}
async function exact(ctx,p) {
  const resolved=await op(ctx,()=>fs.realpath(p));
  if(volumeKey(resolved)!==volumeKey(p))throw SKIP;
}
function directoryStat(s,dev) {
  if(!s.isDirectory()||s.isSymbolicLink()||s.ino<=0n||(dev!==undefined&&s.dev!==dev))throw SKIP;
  return {dev:s.dev,ino:s.ino,mode:s.mode};
}
function fileStat(s,dev) {
  if(!s.isFile()||s.isSymbolicLink()||s.dev!==dev||s.ino<=0n||s.nlink!==1n||s.size<0n||s.size>BigInt(FILE_BYTES))throw SKIP;
  return {dev:s.dev,ino:s.ino,mode:s.mode,nlink:s.nlink,size:s.size,mtime:s.mtimeNs,ctime:s.ctimeNs};
}
const same=(a,b)=>Object.keys(a).every(k=>b[k]===a[k]);
const lstat=(ctx,p)=>op(ctx,()=>fs.lstat(p,{bigint:true}));
function stayInside(ctx,p) {
  const relative=path.relative(ctx.root,p);
  if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||
     p.length>MAX_PATH||Buffer.byteLength(p)>MAX_PATH)throw SKIP;
  return relative;
}
function sameChain(a,b){return a.length===b.length&&a.every((m,i)=>same(m,b[i]));}
async function directoryChain(ctx,p){
  const relative=stayInside(ctx,p);
  await exact(ctx,p);
  let cursor=ctx.root;
  const root=directoryStat(await lstat(ctx,cursor),ctx.rootId.dev);
  if(!same(ctx.rootId,root))throw STOP;
  const chain=[root];
  for(const name of relative?relative.split(path.sep):[]){
    cursor=path.join(cursor,name);
    chain.push(directoryStat(await lstat(ctx,cursor),ctx.rootId.dev));
  }
  if(ctx.startChain&&!sameChain(ctx.startChain,chain.slice(0,ctx.startChain.length)))throw STOP;
  return chain;
}
async function sameScope(ctx){await directoryChain(ctx,ctx.start);}
async function fileIdentity(ctx,p,expected) {
  stayInside(ctx,p);
  if(!cleanBuffer(ctx,p))throw SKIP;
  const chain=await directoryChain(ctx,path.dirname(p));
  await exact(ctx,p);
  const file=fileStat(await lstat(ctx,p),ctx.rootId.dev);
  if(expected&&(!same(expected.file,file)||!sameChain(expected.chain,chain)))throw SKIP;
  return {chain,file};
}
function directoryEvidence(ctx,chain){
  const rootDepth=ctx.root.slice(1).split('/').length;
  return chain.map((m,index)=>({depth:rootDepth+index,dev:String(m.dev),ino:String(m.ino)}));
}
function readEvidence(ctx,{chain,file}){
  return {parents:directoryEvidence(ctx,chain),file:Object.fromEntries(Object.entries(file).map(([k,n])=>[k,String(n)]))};
}
function decode(b) {
  let t;
  try{t=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b);}catch{throw SKIP;}
  if(UNSAFE.test(t)||/\r(?!\n)/u.test(t)||/^(?:%PDF-|GIF8[79]a|PK\x03\x04|\u007fELF)/u.test(t)||containsCredentials(t))throw SKIP;
  return t;
}
async function readFile(ctx,p,mark) {
  // Only the package-pinned native transport may open file content. O_NOFOLLOW
  // on an absolute JS file path would protect the leaf, not the parent chain.
  const checked=await fileIdentity(ctx,p,mark);
  let bytes;
  try{bytes=await op(ctx,()=>ctx.readLocal(p,readEvidence(ctx,checked),ctx.signal));}
  catch{throw STOP;}
  if(bytes===null)throw SKIP;
  if(!Buffer.isBuffer(bytes)||bytes.byteLength!==Number(checked.file.size)||bytes.byteLength>FILE_BYTES)throw STOP;
  const bounded=Buffer.from(bytes);
  await fileIdentity(ctx,p,checked);
  await sameScope(ctx);
  return decode(bounded);
}
async function directoryStamp(ctx,p){
  const chain=await directoryChain(ctx,p),before=await lstat(ctx,p),leaf=directoryStat(before,ctx.rootId.dev);
  if(!same(leaf,chain.at(-1)))throw STOP;
  return {chain,leaf,mtime:before.mtimeNs,ctime:before.ctimeNs};
}
function sameStamp(a,b){
  return a.mtime===b.mtime&&a.ctime===b.ctime&&sameChain(a.chain,b.chain)&&same(a.leaf,b.leaf);
}
async function directoryListing(ctx,item,limit){
  const stamp=await directoryStamp(ctx,item.p),leaf=stamp.leaf;
  if(!same(leaf,item.mark))throw STOP;
  const answer=await op(ctx,()=>ctx.listLocal(item.p,directoryEvidence(ctx,stamp.chain),limit,ctx.signal));
  if(!answer||typeof answer.complete!=='boolean'||!Number.isSafeInteger(answer.visited)||
     answer.visited<0||answer.visited>limit||(!answer.complete&&answer.visited!==limit)||
     !Array.isArray(answer.entries)||answer.entries.length>answer.visited||
     answer.entries.some(row=>!row||Object.keys(row).length!==2||typeof row.directory!=='boolean'||
       typeof row.name!=='string'||!row.name||Buffer.byteLength(row.name)>MAX_RELATIVE))throw STOP;
  if(!sameStamp(stamp,await directoryStamp(ctx,item.p)))throw STOP;
  return {answer,stamp};
}
function clipped(s,max) {
  if(Buffer.byteLength(s)<=max)return s;
  let result='',n=0;
  for(const c of s){
    const k=Buffer.byteLength(c);
    if(n+k+3>max)break;
    result+=c;n+=k;
  }
  return result+'…';
}
function excerpt(line,at,query) {
  let start=Math.max(0,at-64);
  if(start>0&&/[\udc00-\udfff]/u.test(line[start]))start--;
  let end=Math.min(line.length,at+query.length+210);
  if(end<line.length&&/[\ud800-\udbff]/u.test(line[end-1]))end--;
  return clipped((start>0?'…':'')+line.slice(start,end).replace(/\t/g,' ')+(end<line.length?'…':''),360);
}
function reply(title,rows,tail='') {
  const lines=[title],fallback='Output limit reached; some results were omitted.';
  let used=Buffer.byteLength(title);
  for(const row of rows){
    if(used+Buffer.byteLength(row)+1+Math.max(Buffer.byteLength(tail),Buffer.byteLength(fallback))+1>OUTPUT){tail=fallback;break;}
    lines.push(row);used+=Buffer.byteLength(row)+1;
  }
  if(tail)lines.push(tail);
  return lines.join('\n');
}

async function search(ctx,baseParts,query){
  const pending=[{p:ctx.start,parts:baseParts,depth:0,mark:ctx.startChain.at(-1)}];
  const directories=[],observed=[],matches=[];
  let entries=0,dirs=0,files=0,bytes=0,count=0,limited=false;
  while(pending.length&&count<MAX_HITS&&entries<MAX_ENTRIES&&dirs<MAX_DIRS){
    const item=pending.pop(),limit=Math.min(MAX_LIST_ENTRIES,MAX_ENTRIES-entries);
    dirs++;
    // Count *visited* native entries, including entries filtered by the worker.
    const {answer,stamp}=await directoryListing(ctx,item,limit);
    directories.push({p:item.p,stamp});
    entries+=answer.visited;
    limited ||= !answer.complete;
    const seen=new Set();
    for(const {name:filename,directory} of answer.entries){
      checkpoint(ctx);
      if(count>=MAX_HITS){limited=true;break;}
      if(!segment(filename,!directory))continue;
      const k=dirtyKey(filename);
      if(seen.has(k)){limited=true;continue;}
      seen.add(k);
      const parts=[...item.parts,filename],relative=parts.join('/');
      if(parts.length>MAX_SEGMENTS||Buffer.byteLength(relative)>MAX_RELATIVE){limited=true;continue;}
      const p=path.join(item.p,filename);
      try{
        stayInside(ctx,p);
        if(directory){
          if(item.depth>=MAX_DEPTH||dirs+pending.length>=MAX_DIRS){limited=true;continue;}
          const mark=directoryStat(await lstat(ctx,p),ctx.rootId.dev);
          pending.push({p,parts,depth:item.depth+1,mark});
          continue;
        }
        if(!textFilename(filename))continue;
        if(files>=MAX_FILES||bytes>=READ_BYTES){limited=true;break;}
        files++;
        const mark=await fileIdentity(ctx,p);
        // The native reader itself may consume one EOF-check byte per file.
        const cost=Number(mark.file.size)+1;
        if(bytes+cost>READ_BYTES){limited=true;continue;}
        bytes+=cost;
        observed.push({p,mark});
        const t=await readFile(ctx,p,mark),rows=[];
        for(const [i,raw] of t.split('\n').entries()){
          const line=raw.endsWith('\r')?raw.slice(0,-1):raw,at=line.indexOf(query);
          if(at<0)continue;
          const chunk=excerpt(line,at,query);
          if(containsCredentials(chunk)||OUTSIDE_REFERENCE.test(chunk))continue;
          rows.push(relative+':'+(i+1)+':'+(at+1)+': '+chunk);
          if(++count>=MAX_HITS){limited=true;break;}
        }
        if(rows.length)matches.push({p,mark,rows,digest:digest(t)});
      }catch(e){
        if(e===STOP)throw e;
        checkpoint(ctx);
      }
    }
    if(files>=MAX_FILES||bytes>=READ_BYTES){limited=true;break;}
  }
  limited ||= entries>=MAX_ENTRIES||pending.length>0||count>=MAX_HITS;
  async function verify(ctx,readAgain){
    for(const {p,stamp} of directories)if(!sameStamp(stamp,await directoryStamp(ctx,p)))throw STOP;
    for(const {p,mark} of observed)await fileIdentity(ctx,p,mark);
    if(readAgain){
      // No new scan, no new paths. Reconfirm only exact files that contributed
      // excerpts to the review. File read and byte limits cannot grow.
      for(const r of matches)if(digest(await readFile(ctx,r.p,r.mark))!==r.digest)throw STOP;
    }
    await sameScope(ctx);
    checkpoint(ctx);
  }
  await verify(ctx,false);
  const rows=matches.flatMap(h=>h.rows);
  const text=reply('Local saved-file search (literal, case-sensitive; eligible files only).',
    rows.length?rows:['No matches in the files examined.'],
    limited?'Scan limit reached; more matches may remain.':'');
  return {text,verify:ctx=>verify(ctx,true)};
}

const severity=['Error','Warning','Information','Hint'];
function point(p,lines) {
  return !!p&&Number.isSafeInteger(p.line)&&p.line>=0&&p.line<lines.length&&
    Number.isSafeInteger(p.character)&&p.character>=0&&p.character<=lines[p.line].length;
}
function diagnosticResult(ctx,p,name,lines){
  checkpoint(ctx);
  const uri=ctx.v.Uri.file(p);
  if(!fileUri(uri)||volumeKey(uri.fsPath)!==volumeKey(p))throw SKIP;
  // Exactly this URI over the existing VS Code cache. Never activate an
  // extension, open a document, or query diagnostics globally.
  const items=ctx.v.languages.getDiagnostics(uri);
  if(!Array.isArray(items))throw SKIP;
  const rows=[];
  for(let i=0;i<items.length&&i<MAX_DIAGNOSTIC_INPUTS&&rows.length<MAX_DIAGNOSTICS;i++){
    checkpoint(ctx);
    const d=items[i],p1=d?.range?.start,p2=d?.range?.end,m=d?.message;
    if(!Number.isInteger(d?.severity)||!severity[d.severity]||!point(p1,lines)||!point(p2,lines)||
       p2.line<p1.line||(p2.line===p1.line&&p2.character<p1.character)||typeof m!=='string'||
       m.length>2048||Buffer.byteLength(m)>2048||UNSAFE.test(m)||containsCredentials(m)||OUTSIDE_REFERENCE.test(m))continue;
    const label=m.replace(/\s+/gu,' ').trim();
    if(label)rows.push(name+':'+(p1.line+1)+':'+(p1.character+1)+': '+severity[d.severity]+': '+clipped(label,320));
  }
  return reply('Existing editor diagnostics for the saved file (may be stale).',
    rows.length?rows:['No eligible cached diagnostics for this file.'],
    (items.length>MAX_DIAGNOSTIC_INPUTS||rows.length>=MAX_DIAGNOSTICS)?'Diagnostics were limited.':'');
}
async function diagnostics(ctx,parts){
  const p=path.join(ctx.root,...parts),name=parts.join('/');
  if(!textFilename(parts.at(-1))||typeof ctx.v.languages?.getDiagnostics!=='function'||
     typeof ctx.v.Uri?.file!=='function')throw SKIP;
  const mark=await fileIdentity(ctx,p),source=await readFile(ctx,p,mark);
  const hash=digest(source),lines=source.split(/\r\n|\n/u);
  const text=diagnosticResult(ctx,p,name,lines);
  await fileIdentity(ctx,p,mark);
  await sameScope(ctx);
  return {text,verify:async ctx=>{
    const saved=await readFile(ctx,p,mark);
    if(digest(saved)!==hash||diagnosticResult(ctx,p,name,saved.split(/\r\n|\n/u))!==text)throw STOP;
    await fileIdentity(ctx,p,mark);
  }};
}
function queryArgs(args){
  const {name,path:requested,query}=args??{},isSearch=name===SEARCH;
  if((!isSearch&&name!==DIAGNOSTICS)||(isSearch?!queryOk(query):query!==undefined))return null;
  const parts=pathParts(requested,isSearch);
  return parts?{isSearch,parts,query}:null;
}
// This predicate does no I/O. The native dialog displays validated path and
// exact literal before any scan. Returns use private closure-bound evidence.
function canQuery(v,args){return path.sep==='/'&&workspace(v)!==null&&queryArgs(args)!==null;}
async function bounded(v,root,options,fn){
  const outer=options?.signal;
  if(outer&&(outer.aborted||typeof outer.addEventListener!=='function'||
     typeof outer.removeEventListener!=='function'))return null;
  const a=new AbortController(),current=options?.stillCurrent??(()=>true);
  const ctx={v,root,current,signal:a.signal,readLocal:options.readLocal,listLocal:options.listLocal,
    deadline:performance.now()+DEADLINE_MS,stopped:false};
  let timer,abort;
  try{
    const stop=new Promise(resolve=>{
      abort=()=>{ctx.stopped=true;a.abort();resolve(null);};
      timer=setTimeout(abort,DEADLINE_MS);
      outer?.addEventListener('abort',abort,{once:true});
      if(outer?.aborted)abort();
    });
    checkpoint(ctx);
    const out=await Promise.race([fn(ctx),stop]);
    checkpoint(ctx);
    return out;
  }catch{return null;}
  finally{clearTimeout(timer);if(abort)outer?.removeEventListener('abort',abort);a.abort();}
}
async function runQuery(v,args,options={}){
  const q=queryArgs(args),root=workspace(v);
  if(!q||!root||path.sep!=='/'||typeof options.readLocal!=='function'||
    (q.isSearch&&typeof options.listLocal!=='function'))return null;
  const found=await bounded(v,root,options,async ctx=>{
    await exact(ctx,root);
    ctx.rootId=directoryStat(await lstat(ctx,root));
    ctx.start=q.isSearch?path.join(root,...q.parts):root;
    ctx.startChain=await directoryChain(ctx,ctx.start);
    const result=await (q.isSearch?search(ctx,q.parts,q.query):diagnostics(ctx,q.parts));
    return {result,start:ctx.start,rootId:ctx.rootId,startChain:ctx.startChain};
  });
  if(!found?.result?.text||Buffer.byteLength(found.result.text)>OUTPUT)return null;
  const {result,start,rootId,startChain}=found;
  let used=false;
  return Object.freeze({text:result.text,recheck:async (verifyOptions={})=>{
    if(used)return false;
    used=true;
    return true===await bounded(v,root,{readLocal:options.readLocal,listLocal:options.listLocal,
      signal:verifyOptions.signal??options.signal,stillCurrent:options.stillCurrent},async ctx=>{
      Object.assign(ctx,{start,rootId,startChain});
      await sameScope(ctx);
      await result.verify(ctx);
      checkpoint(ctx);
      return true;
    });
  }});
}
module.exports={runQuery,canQuery};
