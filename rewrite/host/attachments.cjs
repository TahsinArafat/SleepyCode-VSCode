'use strict';
// Explicit local workspace attachments. No watcher, indexing, webview input,
// external request or file writes. The user reviews the exact bounded string;
// Send may verify it, but must not silently substitute a different string.
const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {TextDecoder} = require('node:util');

const MAX_BYTES = 16 * 1024;
const MAX_FILES = 3;
const MAX_PATH_BYTES = 4096;
const MAX_RELATIVE_BYTES = 240;
const MAX_DEPTH = 24;
const MAX_OPEN_DOCS = 1024;
const REVIEW_SCHEME = 'sleepycoderust-attachment-review';
const DESTINATION = 'SleepyAI · https://www.sleepyai.org/api/v1/chat/completions';
const APPROVE = 'Attach these files';
const APPROVE_EDIT = 'Request edit proposals';
const READ = 'read-only';
const EDIT = 'propose-edits';
const AGENT = 'agent-result';
const SEND_TOOL = 'Share and continue';
const MAX_DIR_ENTRIES = 32;
const noBuildDir = /^(?:node_modules|vendor|target|dist|build|coverage|Pods|__pycache__)$/iu;
const records = new WeakMap();
const targets = new WeakMap();
const agentRoutes = new WeakSet();
let activeReview = false;
const errors = Object.freeze({
  trust: 'Use a trusted local workspace before attaching files.',
  workspace: 'Choose files from one folder in the currently open local workspace.',
  selection: 'Choose between one and three workspace files.',
  unsafe_path: 'Hidden, credential-related, linked, or unsafe paths cannot be attached.',
  dirty: 'Save changes to the selected files before attaching them.',
  too_large: 'The selected files and their labels must fit within 16 KiB total.',
  text: 'Only plain UTF-8 text files can be attached.',
  secret: 'A selected file appears to contain private keys or credentials. No files were attached.',
  read: 'Could not safely read the selected files. No files were attached.',
  changed: 'The selected files changed. Choose and review them again.',
  model: 'Choose a SleepyAI model before reviewing workspace files.',
  review: 'Could not open or close the private file review. No files were attached.',
  busy: 'Finish or cancel the current file review before opening another.',
  intent: 'Choose a supported file review action.',
  fresh_pick: 'Choose the files again for a fresh review. Read-only approval does not authorize edit proposals.',
});
class AttachmentError extends Error {
  constructor(code) {
    const k = Object.hasOwn(errors,code) ? code : 'read';
    super(errors[k]);this.name='AttachmentError';this.code=k;
  }
}
function fail(code) { throw new AttachmentError(code); }
function safe(e,fallback) { return e instanceof AttachmentError ? e : new AttachmentError(fallback); }
function trusted(v) {
  if(v?.workspace?.isTrusted!==true||v.env?.remoteName)fail('trust');
}
function local(u) {
  return !!(u?.scheme==='file'&&!u.authority&&!u.query&&!u.fragment&&typeof u.fsPath==='string');
}
const printable = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
const keyExtension = /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx|gpg|pgp|asc|env|tfstate)(?:\.(?:bak|old|backup|txt|json))?$/i;
const binaryExtension = /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|heic|avif|pdf|zip|7z|gz|xz|bz2|tar|rar|iso|dmg|img|exe|dll|so|dylib|o|a|bin|class|jar|wasm|woff2?|ttf|otf|db|sqlite3?|docx?|xlsx?|pptx?|mp[34]|wav|flac|mov|mkv|pkg|deb|rpm)$/i;
const credentialPath = /^(?:(?:id_(?:rsa|dsa|ecdsa(?:_sk)?|ed25519(?:_sk)?|xmss|dilithium)|ssh_host_[a-z0-9_-]+_(?:key|cert)|secrets?|credentials?|credential[-_]?store|secret[-_]?store|private[-_]?keys?|keychains?|keyrings?|kubeconfig|authorized_keys|known_hosts|passwd|shadow|htpasswd|access[-_]?tokens?|refresh[-_]?tokens?|tokens?|auth|api[-_]?keys?|application_default_credentials|service[-_]?account(?:[-_]?keys?)?|firebase-adminsdk[-_a-z0-9]*)(?:\.(?:pub|json|txt|ya?ml|toml|ini|xml|csv|conf|config|properties|env|bak|old|backup))*|terraform\.tfstate(?:\.backup)?)$/i;
const credentialDir = /^(?:secrets?|credentials?|credential[-_]?store|secret[-_]?store|private[-_]?keys?|keychains?|keyrings?)$/i;
function unfolded(name,isFile=false) {
  if(!name||name.length>MAX_PATH_BYTES||printable.test(name)||/[<>:"\\|?*]/u.test(name))fail('unsafe_path');
  const n=name.normalize('NFKC');
  if(!n||n.startsWith('.')||n.endsWith('.')||n!==n.trim()||/[\\/<>:"|?*]/u.test(n)
      ||windowsDevice.test(n)||credentialDir.test(n)||(isFile&&credentialPath.test(n))||keyExtension.test(n))fail('unsafe_path');
  return n;
}
function fullPath(u,isFile=false) {
  if(!local(u))fail('workspace');
  const p=u.fsPath;
  if(!p||p.length>MAX_PATH_BYTES||Buffer.byteLength(p)>MAX_PATH_BYTES||!path.isAbsolute(p)
      ||p.startsWith('\\\\')||p.startsWith('//'))fail('workspace');
  const prefix=path.parse(p).root;
  if(!prefix||p===prefix)fail('workspace');
  if(process.platform==='win32'&&!/^[A-Za-z]:[\\/]$/.test(prefix))fail('workspace');
  const tail=p.slice(prefix.length);
  const bits=process.platform==='win32'?tail.split(/[\\/]/):tail.split('/');
  for(const [i,name] of bits.entries())unfolded(name,isFile&&i===bits.length-1);
  return path.normalize(p);
}
function key(p) {
  const n=path.normalize(p);
  return process.platform==='win32'?n.toLowerCase():n;
}
function route(v,u) {
  trusted(v);
  const file=fullPath(u,true), folder=v.workspace.getWorkspaceFolder(u);
  if(!folder?.uri)fail('workspace');
  const root=fullPath(folder.uri), relative=path.relative(root,file);
  if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))fail('workspace');
  const parts=relative.split(path.sep);
  if(parts.length>MAX_DEPTH||Buffer.byteLength(relative)>MAX_RELATIVE_BYTES)fail('unsafe_path');
  for(const [i,p] of parts.entries())unfolded(p,i===parts.length-1);
  if(binaryExtension.test(parts.at(-1).normalize('NFKC')))fail('text');
  return {uri:u,file,root,parts,name:parts.join('/')};
}
function noDirty(v, routes) {
  const open=v.workspace.textDocuments;
  if(!Array.isArray(open)||open.length>MAX_OPEN_DOCS)fail('read');
  // A case alias in a case-insensitive workspace must not let a dirty buffer
  // bypass the check. On a case-sensitive Mac this can conservatively refuse.
  const docKey=p=>process.platform==='darwin'?key(p).toLowerCase():key(p);
  const files=new Set(routes.map(x=>docKey(x.file)));
  for(const d of open)if(d?.isDirty&&local(d.uri)&&files.has(docKey(d.uri.fsPath)))fail('dirty');
}
function fileStat(s) {
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1n||s.ino===0n)fail('unsafe_path');
  if(s.size<0n||s.size>BigInt(MAX_BYTES))fail('too_large');
  return {dev:s.dev,ino:s.ino,nlink:s.nlink,size:s.size,mtime:s.mtimeNs,ctime:s.ctimeNs,mode:s.mode};
}
function dirStat(s) {
  if(!s.isDirectory()||s.isSymbolicLink()||s.ino===0n)fail('unsafe_path');
  // Don't treat an unrelated sibling edit as a change to this attachment.
  return {dev:s.dev,ino:s.ino,mode:s.mode};
}
function same(a,b) { return Object.keys(a).every(k=>a[k]===b[k]); }
async function inspect(r) {
  const chain=[];
  if(key(await fs.realpath(r.root))!==key(r.root))fail('unsafe_path');
  let p=r.root;
  for(const seg of ['',...r.parts.slice(0,-1)]){
    if(seg)p=path.join(p,seg);
    chain.push(dirStat(await fs.lstat(p,{bigint:true})));
  }
  const fp=fileStat(await fs.lstat(r.file,{bigint:true}));
  if(key(await fs.realpath(r.file))!==key(r.file))fail('unsafe_path');
  return {chain,fp};
}
function sameInspection(a,b) {
  return same(a.fp,b.fp)&&a.chain.length===b.chain.length&&a.chain.every((d,i)=>same(d,b.chain[i]));
}
function sameRoute(a,b) { return key(a.root)===key(b.root)&&key(a.file)===key(b.file)&&a.name===b.name; }
async function read(v,r,mark,signal) {
  trusted(v);if(signal?.aborted)fail('changed');
  const h=await fs.open(r.file,constants.O_RDONLY|(constants.O_NOFOLLOW||0)|(constants.O_NONBLOCK||0));
  try{
    trusted(v);if(signal?.aborted)fail('changed');
    if(!same(mark.fp,fileStat(await h.stat({bigint:true}))))fail('changed');
    const expected=Number(mark.fp.size), b=Buffer.alloc(expected+1);
    let n=0;
    while(n<b.length){
      trusted(v);if(signal?.aborted)fail('changed');
      const {bytesRead}=await h.read(b,n,b.length-n,n);
      if(!bytesRead)break;n+=bytesRead;
    }
    if(n!==expected||!same(mark.fp,fileStat(await h.stat({bigint:true}))))fail('changed');
    trusted(v);if(signal?.aborted)fail('changed');
    return decodeText(b.subarray(0,n));
  }finally{await h.close();}
}
const privateKey = /-----BEGIN (?:[A-Z0-9 ]{0,36} )?PRIVATE KEY(?: BLOCK)?-----/i;
const knownSecret = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{14,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|sk-(?:proj-|svcacct-|ant-api[0-9]+-)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{25,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/;
const authLine = /\bauthorization(?:["']?)\s*[:=]\s*["']?(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/=\-]{8,}/i;
const authUrl = /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis):\/\/[^@\s/:?#"'<>]+:[^@\s/?#"'<>]+@[^@\s/?#"'<>]+/i;
const secretField = /^(?:(?:[a-z0-9]+)?apikey|secret|clientsecret|awssecretaccesskey|accesssecret|accesstoken|refreshtoken|authtoken|token|(?:[a-z0-9]+)?password|passwd|privatekey|privatekeydata|saslpassword|sshpassphrase|(?:github|gitlab|bitbucket|discord|slack|notion|vercel|kaggle|huggingface|hf|pypi|npm|oauth|session|device)(?:token|secret))$/i;
function assignments(text) {
  // Unambiguous literal credentials. Do not reject ordinary code references
  // such as apiKey: options.apiKey or OPENAI_API_KEY=process.env.OPENAI_API_KEY.
  const field=/(?:^|[\s{,;])(?:["']?)([A-Za-z_][A-Za-z0-9_-]{1,63})(?:["']?)\s*([=:])\s*(?:"([^"\r\n]{1,2048})"|'([^'\r\n]{1,2048})'|([A-Za-z0-9._+\/=~\-]{4,2048}))(?=$|[\s,;}\]])/gm;
  for(const m of text.matchAll(field)){
    if(!secretField.test(m[1].replace(/[_-]/g,'')))continue;
    const quoted=m[3]??m[4], value=(quoted??m[5]??'').trim();
    if(!value||/^(?:<[^>]+>|\$\{[^}]+\}|undefined|null|your[-_ ].*|change[-_ ]?me|placeholder|redacted)$/i.test(value))continue;
    if(quoted!==undefined)return true;
    if(m[2]==='='&&m[1]===m[1].toUpperCase()&&!/^(?:process\.env\.|import\.meta\.env\.|secrets\.|vars\.)/i.test(value))return true;
  }
  return false;
}
function decodeText(bytes) {
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}
  catch{fail('text');}
  if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u.test(text)
      ||/\r(?!\n)/u.test(text)
      ||/^(?:%PDF-|GIF8[79]a|PK\x03\x04|\u007fELF)/u.test(text))fail('text');
  if(privateKey.test(text)||knownSecret.test(text)||authLine.test(text)||authUrl.test(text)||assignments(text))fail('secret');
  return text;
}
function frame(name,bytes,i) {
  return {head:'--- File '+(i+1)+': '+JSON.stringify(name)+' ('+bytes+' bytes) ---\n',tail:'\n--- End file '+(i+1)+' ---\n'};
}
// Model-requested reads must pass through the native descriptor chain *both*
// when rendering the local preview and immediately before sharing it. Manual
// user-picked attachments keep their independent reader/authorization.
function pinnedAgentReader(readLocal) {
  if(typeof readLocal!=='function')fail('read');
  return async(v,r,mark,signal)=>{
    trusted(v);if(signal?.aborted)fail('changed');
    // The Rust request indexes components of a canonical absolute POSIX path
    // starting at depth 1 (the first non-root component). Every directory from
    // the approved workspace root through the file's parent is attested.
    if(!r.root.startsWith('/')||path.sep!=='/')fail('read');
    const rootDepth=r.root.slice(1).split('/').length;
    const parents=mark.chain.map((d,i)=>({depth:rootDepth+i,dev:d.dev.toString(),ino:d.ino.toString()}));
    const file=Object.fromEntries(Object.entries(mark.fp).map(([k,n])=>[k,n.toString()]));
    const bytes=await readLocal(r.file,{parents,file},signal);
    if(signal?.aborted)fail('changed');trusted(v);
    if(!Buffer.isBuffer(bytes)||bytes.length!==Number(mark.fp.size))fail('read');
    return decodeText(bytes);
  };
}
async function readSet(v,uris,earlier,signal,readContent=read) {
  trusted(v);
  if(!Array.isArray(uris)||!uris.length||uris.length>MAX_FILES)fail('selection');
  if(signal?.aborted)fail('changed');
  const routes=uris.map(u=>route(v,u));
  const folder=key(routes[0].root);
  if(routes.some(r=>key(r.root)!==folder))fail('workspace');
  const seen=new Set(routes.map(r=>key(r.file))),names=new Set(routes.map(r=>r.name.normalize('NFC')));
  if(seen.size!==routes.length||names.size!==routes.length)fail('selection');
  if(earlier&&routes.some((r,i)=>!sameRoute(r,earlier[i].route)))fail('changed');
  noDirty(v,routes);
  const plans=[];
  let total=0;
  for(const r of routes){
    if(signal?.aborted)fail('changed');
    const mark=await inspect(r);
    if(earlier&&!sameInspection(earlier[plans.length].mark,mark))fail('changed');
    const bytes=Number(mark.fp.size), f=frame(r.name,bytes,plans.length);
    total+=bytes+Buffer.byteLength(f.head)+Buffer.byteLength(f.tail);
    if(total>MAX_BYTES)fail('too_large');
    plans.push({route:r,mark,bytes,...f});
  }
  const blocks=[];
  let offset=0;
  for(const p of plans){
    trusted(v);
    if(signal?.aborted)fail('changed');
    noDirty(v,routes);
    const contents=await readContent(v,p.route,p.mark,signal);
    p.start=offset+p.head.length;
    p.end=p.start+contents.length;
    const block=p.head+contents+p.tail;
    offset+=block.length;
    blocks.push(block);
  }
  for(const p of plans){
    if(signal?.aborted||!sameRoute(route(v,p.route.uri),p.route)||!sameInspection(await inspect(p.route),p.mark))fail('changed');
  }
  trusted(v);noDirty(v,routes);
  if(signal?.aborted)fail('changed');
  const text=blocks.join('');
  if(Buffer.byteLength(text)!==total||total>MAX_BYTES)fail('text');
  return {text,plans};
}
// Agent paths are data from the provider, not URIs, globs, commands, or paths
// supplied by the webview. Restrict to one trusted local root (no ambiguous
// multi-root lookup). This step performs validation only, not any disk I/O.
function agentPath(v,relative,directory){
  trusted(v);
  const roots=v.workspace.workspaceFolders;
  if(!Array.isArray(roots)||roots.length!==1||!local(roots[0]?.uri)||typeof v.Uri?.file!=='function')fail('workspace');
  const root=fullPath(roots[0].uri),rootId=roots[0].uri.toString();
  if(typeof relative!=='string'||!relative||Buffer.byteLength(relative)>MAX_RELATIVE_BYTES||
     relative.includes('%')||relative.includes('\\\\'))fail('unsafe_path');
  const parts=directory&&relative==='.'?[]:relative.split('/');
  if(parts.length>MAX_DEPTH)fail('unsafe_path');
  for(const [i,name] of parts.entries()){
    unfolded(name,!directory&&i===parts.length-1);
    if(noBuildDir.test(name.normalize('NFKC')))fail('unsafe_path');
  }
  const name=parts.join('/')||'.',where=path.join(root,...parts);
  const uri=v.Uri.file(where);
  if(!local(uri)||key(fullPath(uri,!directory))!==key(where))fail('unsafe_path');
  if(!directory){
    const r=route(v,uri);
    if(key(r.root)!==key(root)||r.name!==name)fail('workspace');
  }
  const r=Object.freeze({root,rootId,where,name,uri,parts:Object.freeze(parts),directory});
  agentRoutes.add(r);return r;
}
function sameAgentPath(a,b){
  return a.directory===b.directory&&a.rootId===b.rootId&&a.name===b.name&&key(a.root)===key(b.root)&&key(a.where)===key(b.where);
}
async function inspectDirectory(r,signal){
  if(signal?.aborted||key(await fs.realpath(r.root))!==key(r.root))fail('unsafe_path');
  const chain=[];
  let p=r.root;
  for(const part of ['',...r.parts]){
    if(signal?.aborted)fail('changed');
    if(part)p=path.join(p,part);
    const mark=await fs.lstat(p,{bigint:true}),ident=dirStat(mark);
    chain.push(p===r.where?{...ident,mtime:mark.mtimeNs,ctime:mark.ctimeNs}:ident);
  }
  if(key(await fs.realpath(r.where))!==key(r.where))fail('unsafe_path');
  return chain;
}
function sameDirectory(a,b){return a.length===b.length&&a.every((item,i)=>same(item,b[i]));}
async function readDirectory(v,r,signal,listLocal){
  trusted(v);
  if(typeof listLocal!=='function')fail('read');
  const mark=await inspectDirectory(r,signal),leaf=mark.at(-1);
  if(signal?.aborted)fail('changed');
  const raw=await listLocal(r.where,leaf.dev.toString(),leaf.ino.toString(),signal);
  const names=[];
  let ended=raw.complete;
  for(const item of raw.entries){
    if(signal?.aborted)fail('changed');
    if(names.length===MAX_DIR_ENTRIES){ended=false;break;}
    try{
      const n=unfolded(item.name,true);
      if(noBuildDir.test(n)||binaryExtension.test(n)||n.includes('%'))continue;
      // A syntactically ordinary filename can still contain a credential.
      decodeText(Buffer.from(item.name));
    }catch{continue;}
    names.push(item);
  }
  if(signal?.aborted||!sameAgentPath(r,agentPath(v,r.name,true))||!sameDirectory(mark,await inspectDirectory(r,signal)))fail('changed');
  names.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const text='Workspace directory (nonrecursive): '+JSON.stringify(r.name)+'\n'+
    (names.length?names.map(e=>'  '+JSON.stringify(e.name)+(e.directory?'/':'')).join('\n')+'\n':'  [No eligible entries found.]\n')+
    (ended?'':'  [Listing limited; more entries may exist.]\n');
  if(Buffer.byteLength(text)>MAX_BYTES)fail('too_large');
  return {text,mark};
}
async function snapshotAgentResult(v,r,{signal,listLocal,readLocal,queryCall,listSearchLocal,stillCurrent}={}){
  trusted(v);
  if(signal?.aborted||!agentRoutes.has(r)||!sameAgentPath(r,agentPath(v,r.name,r.directory)))fail('changed');
  let f;
  if(queryCall){
    if(queryCall.path!==r.name)fail('changed');
    const result=await require('./workspace-query.cjs').runQuery(v,queryCall,{signal,readLocal,listLocal:listSearchLocal,stillCurrent});
    if(!result)fail('read');
    f={text:result.text,query:result};
  }else if(r.directory){
    const {text,mark}=await readDirectory(v,r,signal,listLocal);
    f={text,mark};
  }else{
    const reader=pinnedAgentReader(readLocal);
    f={...await readSet(v,[r.uri],undefined,signal,reader),reader};
  }
  if(signal?.aborted)fail('changed');
  const snapshot=Object.freeze({text:f.text,files:Object.freeze([])});
  records.set(snapshot,{...f,owner:v,agent:r,approved:false});
  return snapshot;
}
async function recheckAgentResult(v,snapshot,{signal}={}){
  const f=records.get(snapshot),r=f?.agent;
  if(!f?.approved||!r||f.owner!==v||signal?.aborted)return false;
  try{
    if(!sameAgentPath(r,agentPath(v,r.name,r.directory)))return false;
    if(f.query)return await f.query.recheck({signal});
    if(r.directory){
      const current=await inspectDirectory(r,signal);
      return !signal?.aborted&&sameDirectory(current,f.mark);
    }
    if(typeof f.reader!=='function')return false;
    const current=await readSet(v,[r.uri],f.plans,signal,f.reader);
    return !signal?.aborted&&current.text===snapshot.text;
  }catch{return false;}
}
async function pickFiles(v,{signal}={}) {
  try{
    trusted(v);if(signal?.aborted)return null;
    const first=v.workspace.workspaceFolders?.[0]?.uri;
    const chosen=await v.window.showOpenDialog({
      canSelectFiles:true,canSelectFolders:false,canSelectMany:true,openLabel:'Review selected files',
      ...(local(first)?{defaultUri:first}:{}),
    });
    if(signal?.aborted||chosen===undefined||chosen===null||Array.isArray(chosen)&&chosen.length===0)return null;
    const {text,plans}=await readSet(v,chosen,undefined,signal);
    const files=Object.freeze(plans.map(p=>Object.freeze({name:p.route.name,bytes:p.bytes})));
    const result=Object.freeze({text,files});
    records.set(result,{owner:v,plans,approved:false});
    return result;
  }catch(e){if(signal?.aborted)return null;throw safe(e,'read');}
}
function displayIdentity(model,label) {
  if(typeof model!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._/+@:-]{0,127}$/.test(model))fail('model');
  const who=typeof label==='string'&&Buffer.byteLength(label)<=180&&!printable.test(label)&&label.trim()
    ? label.trim():'Signed-in SleepyAI account';
  return 'Destination: '+DESTINATION+'\nAccount: '+who+'\nModel: '+model;
}
function sameUri(u,id) { try{return u?.toString()===id;}catch{return false;} }
function ownTabs(v,id) {
  const result=[];
  let n=0;
  for(const g of v.window.tabGroups.all)for(const t of g.tabs){
    if(++n>MAX_OPEN_DOCS)fail('review');
    if(sameUri(t.input?.uri,id)||sameUri(t.input?.original,id)||sameUri(t.input?.modified,id))result.push(t);
  }
  return result;
}
function originalUri(make,r) {
  try{
    const u=make(r.file);
    if(key(fullPath(u,true))!==key(r.file))fail('changed');
    return u;
  }catch{fail('changed');}
}
function makeTargets(v,f,snapshot,makeUri) {
  return Object.freeze(f.plans.map((p,i)=>{
    const contents=snapshot.text.slice(p.start,p.end), source=()=>originalUri(makeUri,p.route);
    if(Buffer.byteLength(contents)!==p.bytes)fail('changed');
    // The host needs a native Uri to inspect/apply the approved diff. Return a
    // fresh, equivalent Uri so mutating a Uri object cannot redirect this ref.
    source();
    const target=Object.freeze({index:i+1,name:p.route.name,text:contents,get uri(){return source();}});
    targets.set(target,{owner:v,plan:p,source});
    return target;
  }));
}
async function reviewFiles(v,snapshot,options={}) {
  let f, reg, closeListener, text='', emitter, uri,id, stop, aborted, cleanup=false, answer=false, makeUri;
  let intent, ask, signal;
  try{
    trusted(v);
    signal=options?.signal;
    intent=options?.intent===undefined?READ:options.intent;
    ask=intent===AGENT?SEND_TOOL:intent===EDIT?APPROVE_EDIT:APPROVE;
    f=records.get(snapshot);
    if(!f||f.owner!==v)fail('changed');
    if(intent!==READ&&intent!==EDIT&&intent!==AGENT)fail('intent');
    if((intent===AGENT)!==!!f.agent || (intent===AGENT&&f.intent))fail('fresh_pick');
    // An authorization never changes meaning. An edit proposal review always
    // begins from a fresh pick, not a prior READ approval, even if that READ
    // approval has since been invalidated by a failed recheck.
    if(f.intent&&(intent===EDIT||f.intent===EDIT))fail('fresh_pick');
    if(activeReview)fail('busy');
    if(signal?.aborted)return false;
    if(intent===EDIT){
      if(typeof v.Uri?.file!=='function')fail('review');
      makeUri=v.Uri.file.bind(v.Uri);
    }
    const label=displayIdentity(options?.model,options?.label);
    // Only open a preview if the host can close the exact review URI.
    if(typeof v.window.tabGroups?.close!=='function'||!Array.isArray(v.window.tabGroups.all))fail('review');
    activeReview=true;cleanup=true;f.approved=false;
    uri=v.Uri.from({scheme:REVIEW_SCHEME,
      path:intent===AGENT?'/SleepyCode Tool Result Review.txt':intent===EDIT?'/SleepyCode Edit Proposal Review.txt':'/SleepyCode File Review.txt',query:randomUUID()});
    id=uri.toString();
    const mode=intent===EDIT
      ? 'Mode: Edit proposals only. Nothing changes until you review and approve each file’s separate diff.'
      : 'Mode: Read-only file reference. Approval here cannot be used to request edits.';
    text=(intent===AGENT?'Mode: Read-only tool result. No files will be changed.':mode)+'\n'+label+
      (intent===AGENT?'\n\nThis is the exact workspace result. Share and continue sends these data to the selected model. It can use the same result in the remaining requests for this turn.\n':
       '\n\nThis is the exact file context. It is not sent until you press Send.\n')+
      'Check the contents before approving. The file checks cannot find every kind of secret.\n\n'+snapshot.text;
    emitter=new v.EventEmitter();
    reg=v.workspace.registerTextDocumentContentProvider(REVIEW_SCHEME,{
      onDidChange:emitter.event,
      provideTextDocumentContent:u=>sameUri(u,id)?text:'',
    });
    let doc=await v.workspace.openTextDocument(uri);
    if(!sameUri(doc?.uri,id))fail('review');
    if(doc.languageId!=='plaintext'){
      doc=await v.languages.setTextDocumentLanguage(doc,'plaintext');
      if(!sameUri(doc?.uri,id)||doc.languageId!=='plaintext')fail('review');
    }
    if(signal?.aborted)return false;
    await v.window.showTextDocument(doc,{preview:true,preserveFocus:false});
    if(signal?.aborted||doc.isClosed)return false;
    trusted(v);
    const interrupted=new Promise(resolve=>{stop=()=>resolve(undefined);});
    aborted=()=>stop();
    signal?.addEventListener('abort',aborted,{once:true});
    closeListener=v.workspace.onDidCloseTextDocument?.(d=>{if(sameUri(d.uri,id))stop();});
    if(signal?.aborted||doc.isClosed)return false;
    // Non-modal so the exact preview can be scrolled before the confirmation.
    const choice=await Promise.race([interrupted,v.window.showWarningMessage(
      intent===AGENT
        ? 'Review the exact result in SleepyCode Tool Result Review. Share it with the selected SleepyAI model and continue this turn?'
        : intent===EDIT
        ? 'Review the exact file context in SleepyCode Edit Proposal Review. Request proposals only? Each file still needs its own diff approval.'
        : 'Review the exact file context in SleepyCode File Review. Attach these files to your next message?',
      {modal:false},ask,'Cancel',
    )]);
    answer=choice===ask&&!signal?.aborted&&!doc.isClosed;
    if(answer)trusted(v);
  }catch(e){throw safe(e,'review');}
  finally{
    if(cleanup){
      // Invalidate before any operation that could fail or yield control.
      text='';
      let problem=false;
      try{closeListener?.dispose();}catch{problem=true;}
      try{if(aborted)signal?.removeEventListener('abort',aborted);}catch{problem=true;}
      try{
        if(uri){
          emitter?.fire(uri);
          const tabs=ownTabs(v,id);
          if(tabs.length&&await v.window.tabGroups.close(tabs,true)!==true)problem=true;
        }
      }catch{problem=true;}
      try{reg?.dispose();}catch{problem=true;}
      try{emitter?.dispose();}catch{problem=true;}
      activeReview=false;
      if(problem)fail('review');
    }
  }
  if(answer&&!signal?.aborted){
    trusted(v);
    if(intent===EDIT)f.targets=makeTargets(v,f,snapshot,makeUri);
    f.intent=intent;
    f.approved=true;
    return true;
  }
  return false;
}
async function recheckFiles(v,snapshot,{signal}={}) {
  const f=records.get(snapshot);
  if(!f?.approved||f.agent||f.owner!==v||signal?.aborted)return false;
  try{
    const r=await readSet(v,f.plans.map(p=>p.route.uri),f.plans,signal);
    if(r.text===snapshot.text&&f.approved&&!signal?.aborted)return true;
  }catch{}
  f.approved=false;return false;
}
function editTargets(snapshot) {
  const f=records.get(snapshot);
  return f?.approved&&f.intent===EDIT?f.targets:null;
}
async function verifyEditTarget(v,target,{signal}={}) {
  const allowed=targets.get(target);
  if(!allowed||allowed.owner!==v||signal?.aborted)return false;
  try{
    // Reverify this target alone. One separately reviewed edit might already
    // have made a sibling dirty; that cannot authorize or invalidate this one.
    const live=await readSet(v,[allowed.source()],[allowed.plan],signal);
    const p=live.plans[0], current=live.text.slice(p.start,p.end);
    return current===target.text&&!signal?.aborted;
  }catch{return false;}
}
module.exports={pickFiles,reviewFiles,recheckFiles,editTargets,verifyEditTarget,AttachmentError,agentPath,snapshotAgentResult,recheckAgentResult};
