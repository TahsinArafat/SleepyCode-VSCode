'use strict';
// Deliberately NOT loaded at activation or on ordinary chat startup.
// No command from a webview can supply a database path or native argument.
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {reader}=require('./bridge.cjs');
const MAX=320*1024;
const idOk=n=>Number.isSafeInteger(n)&&n>0;
const reason={cancelled:'Local history access was cancelled.',conflict:'This thread changed in another window. Read the latest messages and try again.',quota:'Named-thread storage is full. Nothing was overwritten.',busy:'Another window is saving this workspace. Try again.',not_found:'This named thread no longer exists.',invalid_name:'Use a name of 1–64 characters (up to 128 UTF-8 bytes) without control characters.',invalid_text:'The completed messages exceed the local size limit.',invalid_query:'Enter a search term of up to 128 UTF-8 bytes.',invalid_cursor:'This history page is no longer available. Start again.',damaged:'The thread store could not be verified. No history was removed.',storage:'Named-thread storage is unavailable.',invalid_request:'The native store rejected this operation.'};
class ThreadError extends Error {constructor(code){super(reason[code]||'The named-thread operation did not complete.');this.code=code;}}
function validName(s){return typeof s==='string'&&!!s.trim()&&[...s.trim()].length<=64&&Buffer.byteLength(s.trim())<=128&&!/[\x00-\x1f\x7f-\x9f]/u.test(s);}
class ThreadBook {
  constructor(root,bin,deps={}){this.root=root;this.binary=bin;this.spawn=deps.spawn||spawn;this.children=new Set();this.dead=false;}
  dispose(){this.dead=true;for(const c of this.children){try{c.kill();}catch{}}this.children.clear();}
  async call(op,fields={},{signal}={}){
    if(signal?.aborted)throw new ThreadError('cancelled');
    if(this.dead||typeof this.root!=='string'||!path.isAbsolute(this.root)||!['list','create','rename','load','page','complete','clear','search','entry','export_page','check'].includes(op))throw new ThreadError('storage');
    if(op==='create')await fs.mkdir(this.root,{recursive:true,mode:0o700});
    let st;try{st=await fs.lstat(this.root);}catch(e){if(e?.code==='ENOENT'&&op==='list')return {ok:true,threads:[],before:null};throw new ThreadError('storage');}
    if(signal?.aborted)throw new ThreadError('cancelled');
    if(this.dead||!st.isDirectory()||st.isSymbolicLink())throw new ThreadError('storage');
    const raw=Buffer.from(JSON.stringify({...fields,op})+'\n');if(raw.length>MAX)throw new ThreadError('invalid_request');
    if(this.children.size>=3)throw new ThreadError('busy');
    return new Promise((resolve,reject)=>{
      const env=process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{};
      const c=this.spawn(this.binary(),['threads',this.root],{stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false,env});
      this.children.add(c);let done=false,result=null;
      const abort=()=>finish(new ThreadError('cancelled'));
      const finish=(e,value)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);this.children.delete(c);try{c.stdin.destroy();c.kill();}catch{}if(e)reject(e);else resolve(value);};
      const timer=setTimeout(()=>finish(new ThreadError('busy')),12000);timer.unref?.();
      c.stdout.on('data',reader(MAX,v=>{if(result||typeof v?.ok!=='boolean')return finish(new ThreadError('storage'));result=v;},()=>finish(new ThreadError('storage'))));
      c.on('error',()=>finish(new ThreadError('storage')));c.stdin.on('error',()=>finish(new ThreadError('storage')));
      c.on('close',code=>{if(code!==0||!result)return finish(new ThreadError('storage'));if(!result.ok)return finish(new ThreadError(result.error));finish(null,result);});
      signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted){abort();return;}
      c.stdin.end(raw);
    });
  }
}
const button=(label,action,detail)=>({label,action,detail});
const metaOk=t=>t && idOk(t.id) && typeof t.name==='string'&&validName(t.name)&&Number.isSafeInteger(t.revision)&&t.revision>=0&&Number.isSafeInteger(t.count)&&t.count>=0;
const plain=s=>String(s).replace(/\$\(/g,'＄(').replace(/[\r\n\t]+/g,' ');
// Close native pickers showing private names or excerpts when the sign-in changes.
async function scopedPicker(v,signal,method,...args){
  if(signal?.aborted)return;
  if(typeof v.CancellationTokenSource!=='function')return v.window[method](...args);
  const c=new v.CancellationTokenSource(),cancel=()=>c.cancel();signal?.addEventListener('abort',cancel,{once:true});
  try{if(signal?.aborted)return;return await v.window[method](...args,c.token);}
  finally{signal?.removeEventListener('abort',cancel);c.dispose();}
}
async function choose(v,book,active,actions){
  const current=actions.stillCurrent||(()=>true),signal=actions.signal;let cursors=[undefined];
  for(;;){
    const cursor=cursors[cursors.length-1];
    if(!current())return;const page=await book.call('list',cursor?{before:cursor}:{},{signal});if(!current())return;
    if(!Array.isArray(page.threads)||page.threads.length>12||!page.threads.every(metaOk))throw new ThreadError('storage');
    const items=[button('$(add) New named thread…','new','Saved only in this workspace'),button('$(comment) Workspace chat','ordinary',active?'Original bounded conversation':'Current · original bounded conversation')];
    if(active){items.push(button('$(edit) Rename current thread…','rename'),button('$(history) Browse its earlier messages…','history'));if(actions.historyTools)items.push(button('$(search) Search or export the current thread…','historyTools','Local only; does not contact SleepyAI'));}
    for(const t of page.threads)items.push({...button(plain(t.name),'select','#'+t.id+' · '+t.count+' messages'+(active?.id===t.id?' · current':'')),id:t.id});
    if(idOk(page.before))items.push(button('$(arrow-down) More threads','older'));if(cursors.length>1)items.push(button('$(arrow-up) Previous page','newer'));
    const choice=await scopedPicker(v,signal,'showQuickPick',items,{title:'SleepyCode Rust: Conversations',placeHolder:'Choose a thread or start a new one',matchOnDetail:true});if(!choice||!current()||!items.includes(choice))return;
    if(choice.action==='older'){if(cursors.includes(page.before)||cursors.length>=129)throw new ThreadError('storage');cursors.push(page.before);continue;}
    if(choice.action==='newer'){cursors.pop();continue;}
    if(choice.action==='select')return actions.switch(choice.id);
    if(choice.action==='ordinary')return actions.switch(0);
    if(choice.action==='history')return actions.history();
    if(choice.action==='historyTools')return actions.historyTools?.();
    if(choice.action==='new'||choice.action==='rename'){
      const rename=choice.action==='rename',name=await scopedPicker(v,signal,'showInputBox',{title:rename?'Rename this thread':'New local thread',prompt:rename?'Enter the new display name.':'Give this thread a name. Completed messages will be saved on this extension host, only in this workspace.',value:rename?active.name:'',ignoreFocusOut:true,validateInput:s=>validName(s)?undefined:reason.invalid_name});
      if(!current()||!validName(name))return;
      return rename?actions.rename(name.trim()):actions.create(name.trim());
    }
    return;
  }
}
async function newThreadName(v,signal){
  const name=await scopedPicker(v,signal,'showInputBox',{title:'New local thread',prompt:'Give this thread a name. Completed messages will be saved on this extension host, only in this workspace.',value:'',ignoreFocusOut:true,validateInput:s=>validName(s)?undefined:reason.invalid_name});
  if(!validName(name))return;
  return name.trim();
}
async function browse(v,book,thread,preview,{signal,stillCurrent:current=()=>true}={}){
  let cursors=[undefined];
  for(;;){
    if(!current())return;const cursor=cursors[cursors.length-1],page=await book.call('page',{id:thread.id,...(cursor?{before:cursor}:{})},{signal});if(!current())return;
    if(!Array.isArray(page.entries)||page.entries.length>32)throw new ThreadError('storage');
    const entries=page.entries.filter(e=>idOk(e.seq)&&['user','assistant'].includes(e.role)&&typeof e.text==='string');
    if(!entries.length){await v.window.showInformationMessage('No completed messages in this thread.');return;}
    const items=entries.map(e=>({label:(e.role==='user'?'You':'SleepyCode')+' · '+e.seq,description:plain(e.text).slice(0,120),e}));
    if(idOk(page.before))items.push(button('$(arrow-up) Older messages','older'));
    if(cursors.length>1)items.push(button('$(arrow-down) Newer messages','newer'));
    const choice=await scopedPicker(v,signal,'showQuickPick',items,{title:'History: '+plain(thread.name),placeHolder:'Choose a message to read it locally'});
    if(!choice||!current()||!items.includes(choice))return;
    if(choice.action==='older'){if(cursors.includes(page.before)||cursors.length>8192)throw new ThreadError('storage');cursors.push(page.before);continue;}
    if(choice.action==='newer'){cursors.pop();continue;}
    if(choice.e)return preview(choice.e.text);
  }
}
// At most one in-memory read-only document per viewer; no raw paths, message IDs
// or contents in its URI. Attachments explicitly reject this scheme.
async function viewMessage(v,text,{stillCurrent=()=>true,signal}={}){
  if(typeof text!=='string'||Buffer.byteLength(text)>24*1024)throw new ThreadError('storage');
  const uri=v.Uri.parse('sleepycoderust-thread-message:/'+randomUUID()+'.txt');
  const current=()=>!signal?.aborted&&stillCurrent()===true;
  if(!current())throw new ThreadError('conflict');
  let active=true,closed,events,reg;
  const stop=()=>{
    if(!active)return;active=false;text='';signal?.removeEventListener('abort',stop);
    try{events?.fire(uri);}catch{}
    try{const groups=v.window.tabGroups;if(groups?.all&&typeof groups.close==='function'){for(const g of groups.all)for(const t of g.tabs||[]){if(t.input?.uri?.toString()===uri.toString())Promise.resolve(groups.close(t,true)).catch(()=>{});}}}catch{}
    try{closed?.dispose();}catch{}try{reg?.dispose();}catch{}try{events?.dispose();}catch{}
  };
  try{
    if(typeof v.EventEmitter==='function')events=new v.EventEmitter();
    reg=v.workspace.registerTextDocumentContentProvider(uri.scheme,{onDidChange:events?.event,provideTextDocumentContent:u=>active&&u.toString()===uri.toString()?text:''});
    signal?.addEventListener('abort',stop,{once:true});
    const usable=()=>{if(!active||!current())throw new ThreadError('conflict');};
    usable();let doc=await v.workspace.openTextDocument(uri);usable();
    if(doc.uri.toString()!==uri.toString())throw new ThreadError('storage');
    if(doc.languageId!=='plaintext'){doc=await v.languages.setTextDocumentLanguage(doc,'plaintext');usable();}
    if(doc.uri.toString()!==uri.toString()||doc.languageId!=='plaintext'||doc.isClosed===true)throw new ThreadError('storage');
    closed=v.workspace.onDidCloseTextDocument(d=>{if(d.uri.toString()===uri.toString())stop();});
    usable();await v.window.showTextDocument(doc,{preview:true});usable();
    return stop;
  }catch(e){stop();throw e instanceof ThreadError?e:new ThreadError('storage');}
}
module.exports={scopedPicker,ThreadBook,ThreadError,metaOk,validName,choose,newThreadName,browse,viewMessage};
