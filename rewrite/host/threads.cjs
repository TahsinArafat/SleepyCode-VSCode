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
const reason={conflict:'This thread changed in another window. Read the latest messages and try again.',quota:'Named-thread storage is full. Nothing was overwritten.',busy:'Another window is saving this workspace. Try again.',not_found:'This named thread no longer exists.',invalid_name:'Use a name of 1–64 characters (up to 128 UTF-8 bytes) without control characters.',invalid_text:'The completed messages exceed the local size limit.',damaged:'The thread store could not be verified. No history was removed.',storage:'Named-thread storage is unavailable.',invalid_request:'The native store rejected this operation.'};
class ThreadError extends Error {constructor(code){super(reason[code]||'The named-thread operation did not complete.');this.code=code;}}
function validName(s){return typeof s==='string'&&!!s.trim()&&[...s.trim()].length<=64&&Buffer.byteLength(s.trim())<=128&&!/[\x00-\x1f\x7f-\x9f]/u.test(s);}
class ThreadBook {
  constructor(root,bin,deps={}){this.root=root;this.binary=bin;this.spawn=deps.spawn||spawn;this.children=new Set();this.dead=false;}
  dispose(){this.dead=true;for(const c of this.children){try{c.kill();}catch{}}this.children.clear();}
  async call(op,fields={}){
    if(this.dead||typeof this.root!=='string'||!path.isAbsolute(this.root)||!['list','create','rename','load','page','complete','clear'].includes(op))throw new ThreadError('storage');
    if(op==='create')await fs.mkdir(this.root,{recursive:true,mode:0o700});
    let st;try{st=await fs.lstat(this.root);}catch(e){if(e?.code==='ENOENT'&&op==='list')return {ok:true,threads:[],before:null};throw new ThreadError('storage');}
    if(this.dead||!st.isDirectory()||st.isSymbolicLink())throw new ThreadError('storage');
    const raw=Buffer.from(JSON.stringify({...fields,op})+'\n');if(raw.length>MAX)throw new ThreadError('invalid_request');
    if(this.children.size>=3)throw new ThreadError('busy');
    return new Promise((resolve,reject)=>{
      const env=process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{};
      const c=this.spawn(this.binary(),['threads',this.root],{stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false,env});
      this.children.add(c);let done=false,result=null;
      const finish=(e,value)=>{if(done)return;done=true;clearTimeout(timer);this.children.delete(c);try{c.stdin.destroy();c.kill();}catch{}if(e)reject(e);else resolve(value);};
      const timer=setTimeout(()=>finish(new ThreadError('busy')),12000);timer.unref?.();
      c.stdout.on('data',reader(MAX,v=>{if(result||typeof v?.ok!=='boolean')return finish(new ThreadError('storage'));result=v;},()=>finish(new ThreadError('storage'))));
      c.on('error',()=>finish(new ThreadError('storage')));c.stdin.on('error',()=>finish(new ThreadError('storage')));
      c.on('close',code=>{if(code!==0||!result)return finish(new ThreadError('storage'));if(!result.ok)return finish(new ThreadError(result.error));finish(null,result);});
      c.stdin.end(raw);
    });
  }
}
const button=(label,action,detail)=>({label,action,detail});
const metaOk=t=>t && idOk(t.id) && typeof t.name==='string'&&validName(t.name)&&Number.isSafeInteger(t.revision)&&t.revision>=0&&Number.isSafeInteger(t.count)&&t.count>=0;
const plain=s=>String(s).replace(/\$\(/g,'＄(').replace(/[\r\n\t]+/g,' ');
async function choose(v,book,active,actions){
  let cursors=[undefined];
  for(;;){
    const cursor=cursors[cursors.length-1];
    const page=await book.call('list',cursor?{before:cursor}:{});
    if(!Array.isArray(page.threads)||page.threads.length>12||!page.threads.every(metaOk))throw new ThreadError('storage');
    const items=[button('$(add) New named thread…','new','Saved only in this workspace'),button('$(comment) Workspace chat','ordinary',active?'Original bounded conversation':'Current · original bounded conversation')];
    if(active){items.push(button('$(edit) Rename current thread…','rename'),button('$(history) Browse its earlier messages…','history'));}
    for(const t of page.threads)items.push({...button(plain(t.name),'select','#'+t.id+' · '+t.count+' messages'+(active?.id===t.id?' · current':'')),id:t.id});
    if(idOk(page.before))items.push(button('$(arrow-down) More threads','older'));if(cursors.length>1)items.push(button('$(arrow-up) Previous page','newer'));
    const choice=await v.window.showQuickPick(items,{title:'SleepyCode Rust: Conversations',placeHolder:'Choose a thread or start a new one',matchOnDetail:true});if(!choice)return;
    if(choice.action==='older'){if(cursors.includes(page.before)||cursors.length>=129)throw new ThreadError('storage');cursors.push(page.before);continue;}
    if(choice.action==='newer'){cursors.pop();continue;}
    if(choice.action==='select')return actions.switch(choice.id);
    if(choice.action==='ordinary')return actions.switch(0);
    if(choice.action==='history')return actions.history();
    if(choice.action==='new'||choice.action==='rename'){
      const rename=choice.action==='rename',name=await v.window.showInputBox({title:rename?'Rename this thread':'New local thread',prompt:rename?'Enter the new display name.':'Give this thread a name. Completed messages will be saved on this extension host, only in this workspace.',value:rename?active.name:'',ignoreFocusOut:true,validateInput:s=>validName(s)?undefined:reason.invalid_name});
      if(!validName(name))return;
      return rename?actions.rename(name.trim()):actions.create(name.trim());
    }
    return;
  }
}
async function browse(v,book,thread,preview){
  let cursors=[undefined];
  for(;;){
    const cursor=cursors[cursors.length-1],page=await book.call('page',{id:thread.id,...(cursor?{before:cursor}:{})});
    if(!Array.isArray(page.entries)||page.entries.length>32)throw new ThreadError('storage');
    const entries=page.entries.filter(e=>idOk(e.seq)&&['user','assistant'].includes(e.role)&&typeof e.text==='string');
    if(!entries.length){await v.window.showInformationMessage('No completed messages in this thread.');return;}
    const items=entries.map(e=>({label:(e.role==='user'?'You':'SleepyCode')+' · '+e.seq,description:plain(e.text).slice(0,120),e}));
    if(idOk(page.before))items.push(button('$(arrow-up) Older messages','older'));
    if(cursors.length>1)items.push(button('$(arrow-down) Newer messages','newer'));
    const choice=await v.window.showQuickPick(items,{title:'History: '+plain(thread.name),placeHolder:'Choose a message to read it locally'});
    if(!choice)return;
    if(choice.action==='older'){if(cursors.includes(page.before)||cursors.length>8192)throw new ThreadError('storage');cursors.push(page.before);continue;}
    if(choice.action==='newer'){cursors.pop();continue;}
    if(choice.e)return preview(choice.e.text);
  }
}
// At most one in-memory read-only document per viewer; no raw paths, message IDs
// or contents in its URI. Attachments explicitly reject this scheme.
async function viewMessage(v,text){
  if(typeof text!=='string'||Buffer.byteLength(text)>24*1024)throw new ThreadError('storage');
  const uri=v.Uri.parse('sleepycoderust-thread-message:/'+randomUUID()+'.txt');
  const reg=v.workspace.registerTextDocumentContentProvider(uri.scheme,{provideTextDocumentContent:u=>u.toString()===uri.toString()?text:''});
  let closed;
  try{
    let doc=await v.workspace.openTextDocument(uri);
    if(doc.languageId!=='plaintext')doc=await v.languages.setTextDocumentLanguage(doc,'plaintext');
    closed=v.workspace.onDidCloseTextDocument(d=>{if(d.uri.toString()===uri.toString()){text='';closed.dispose();reg.dispose();}});
    await v.window.showTextDocument(doc,{preview:true});
    return ()=>{text='';closed.dispose();reg.dispose();};
  }catch{closed?.dispose();reg.dispose();throw new ThreadError('storage');}
}
module.exports={ThreadBook,ThreadError,metaOk,validName,choose,browse,viewMessage};
