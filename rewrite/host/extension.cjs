'use strict';
const vscode=require('vscode');
const path=require('node:path');
const crypto=require('node:crypto');
const {Store,empty,validated}=require('./store.cjs');
const API_BASE='https://www.sleepyai.org/api/v1';
const KEY='sleepycoderust.rust.sleepyai.key.v1';
const MODEL='sleepycoderust.rust.sleepyai.model.v1';
const LIMIT=16*1024;
const blockedName=/(?:^|[/\\])(?:\.[^/\\]+|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/\\]+)?|[^/\\]*\.(?:pem|p12|pfx|key|jks|kdbx))(?:$|[/\\])/i;
const validModel=m=>typeof m==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._/+@:-]{0,127}$/.test(m);
const validKey=s=>typeof s==='string' && /^[A-Za-z0-9._~+\/=\-]{4,4096}$/.test(s);
function selectionOf(v){
  const ed=v.window.activeTextEditor;
  if(!v.workspace.isTrusted||!ed||ed.selection.isEmpty)return null;
  const d=ed.document,uri=d.uri;
  if(!['file','vscode-remote'].includes(uri.scheme)||!v.workspace.getWorkspaceFolder(uri)||blockedName.test(uri.path))return null;
  const size=d.offsetAt(ed.selection.end)-d.offsetAt(ed.selection.start);
  if(!Number.isSafeInteger(size)||size<=0||size>LIMIT)return null;
  const text=d.getText(ed.selection);if(!text.trim()||Buffer.byteLength(text)>LIMIT)return null;
  return {doc:d,version:d.version,range:new v.Range(ed.selection.start,ed.selection.end),text,
    label:path.posix.basename(uri.path).slice(0,100)+' · '+Buffer.byteLength(text)+' bytes'};
}
function isCurrent(v,s) {
  if(!s||!v.workspace.isTrusted||!v.workspace.getWorkspaceFolder(s.doc.uri)||s.doc.isClosed||s.doc.version!==s.version)return false;
  return s.doc.getText(s.range)===s.text;
}
class Controller {
  constructor(context,v=vscode,deps={}) {
    this.v=v;this.c=context;this.deps=deps;this.base=empty();this.viewsCleanup=[];this._disposed=false;
    this.store=new Store(context.storageUri?.fsPath);
    this.previewTexts=new Map();
  }
  async load(){
    if(!this.loaded) {const stamp=this.rev||0;this.loaded=this.store.read().then(s=>{if((this.rev||0)===stamp && !this._disposed)this.base=s;});}
    return this.loaded;
  }
  async ready(){await this.load();this.post({draft:this.draft||''});}
  archive(){if(!this.archiveInstance)this.archiveInstance=new (require('./archive.cjs').Archive)(this.c.storageUri?.fsPath);return this.archiveInstance;}
  archiveEnabled(){return !!this.c.storageUri?.fsPath && this.v.workspace.getConfiguration('sleepycoderust').get('archiveHistory',false)===true;}
  appendArchive(role,text){
    if(!this.archiveEnabled())return;
    this.archive().append({role,text,at:Date.now()}).then(r=>{
      if(r?.saved===false&&!this._disposed){this.notice=(require('./archive.cjs').reasonText[r.reason]||'This turn was not archived.')+' The live conversation still works.';this.post();}
    }).catch(()=>{if(!this._disposed){this.notice='Could not append to the optional local archive.';this.post();}});
  }
  async showArchive(){
    if(!this.c.storageUri?.fsPath){this.v.window.showInformationMessage('Open a workspace to browse its local Rust-preview archive.');return;}
    await this.archive().show(this.v);
  }
  async clearArchive(){
    if(!this.c.storageUri?.fsPath)return;
    if(await this.v.window.showWarningMessage('Permanently clear only this workspace’s Rust-preview archive? This does not touch your current chat or legacy history.',{modal:true},'Clear local archive')!=='Clear local archive')return;
    const result=await this.archive().clear();this.notice=result?.cleared?'Local archive cleared.':(require('./archive.cjs').reasonText[result?.reason]||'The archive could not be cleared. No deletion was confirmed.');this.post();
  }
  post(extra={}){
    if(!this.view||this._disposed)return;
    if(this.posting){this.nextPost={...(this.nextPost||{}),...extra};return;}
    this.posting=true;
    const state={type:'state',...this.base,busy:!!this.job,draftContext:this.selection?.label||'',canApply:!!this.proposal,
      streamId:this.job?.id||'',partial:this.job?.partial||'',proposalId:this.proposal?.id||'',notice:this.notice||'',error:this.error||'',...extra};
    const view=this.view;
    Promise.resolve(view.webview.postMessage(state)).catch(()=>{}).finally(()=>this.afterPost());
  }
  afterPost(){
    this.posting=false;const more=this.nextPost,p=this.partialDue;this.nextPost=null;this.partialDue=null;
    if(more)this.post(more);else if(p&&p===this.job)this.progress(p);
  }
  progress(job){
    if(this.job!==job||this._disposed||!this.view)return;
    if(this.posting){this.partialDue=job;return;}
    this.posting=true;
    // No replay of the 64-KiB transcript for every chunk. The current provisional
    // string lets a coalesced update replace its predecessor without replay queues.
    Promise.resolve(this.view.webview.postMessage({type:'partial',streamId:job.id,partial:job.partial||''}))
      .catch(()=>{}).finally(()=>this.afterPost());
  }
  async configure(){
    if(this.configuring||this.job||this._disposed)return;this.configuring=true;
    try{
      const mode=await this.v.window.showQuickPick(['Set model and API key','Change model only','Remove saved API key'],{title:'SleepyCode · SleepyAI credentials',placeHolder:'Only the official SleepyAI gateway receives these credentials'});
      if(!mode)return;
      if(mode==='Remove saved API key'){await this.c.secrets.delete(KEY);this.notice='Saved API key removed.';this.post();return;}
      const existing=this.c.globalState.get(MODEL,'');
      const model=await this.v.window.showInputBox({title:'Model ID on SleepyAI',prompt:'Enter the exact model ID from your SleepyAI model catalog.',value:validModel(existing)?existing:'',ignoreFocusOut:true,validateInput:m=>validModel(m)?undefined:'Enter a valid model ID (maximum 128 characters).'});
      if(!validModel(model))return;
      if(mode==='Set model and API key'){
        const key=await this.v.window.showInputBox({title:'SleepyAI API key',prompt:'Stored with VS Code SecretStorage; used only when you press Send.',password:true,ignoreFocusOut:true,validateInput:s=>validKey(s.trim())?undefined:'Paste just the API key (no Bearer prefix or line breaks).'});
        if(!key||!validKey(key.trim()))return;
        await this.c.secrets.store(KEY,key.trim());
      }
      await this.c.globalState.update(MODEL,model);this.error='';this.notice='Model saved: '+model;this.post();
    }finally{this.configuring=false;}
  }
  killCore(){clearTimeout(this.idle);this.idle=null;if(this.worker){this.worker.close();this.worker=null;}}
  rest(){clearTimeout(this.idle);if(this.worker&&!this.job){this.idle=setTimeout(()=>this.killCore(),30000);this.idle.unref?.();}}
  async boot(){
    clearTimeout(this.idle);
    if(this.worker&&!this.worker.dead)return this.worker;
    const b=this.deps.bridge||require('./bridge.cjs');
    const worker=new b.Bridge(this.deps.bin||b.executable(this.c.extensionPath));this.worker=worker;
    if(this.base.entries.length||this.base.omitted)await worker.request('restore',{entries:this.base.entries,omitted:this.base.omitted});
    return worker;
  }
  persist(){this.rev=(this.rev||0)+1;this.store.save(this.base).catch(()=>{if(!this._disposed){this.notice='Chat works, but local history could not be saved.';this.post();}});}
  setState(s){const data=validated(s);if(!data)throw new Error('Invalid state from the native core.');this.base=data;}
  cancel(notice='Stopped.'){
    if(this.job){this.job.abort.abort();this.job=null;}
    this.killCore();this.proposal=null;this.notice=notice;this.error='';this.post();
  }
  async clear(){
    if(this.clearing)return;this.clearing=true;
    try{
      const answer=await this.v.window.showWarningMessage('Clear this workspace’s Rust-preview conversation? Your old SleepyCode history is not affected.',{modal:true},'Clear conversation');
      if(answer!=='Clear conversation'||this._disposed)return;await this.load();
      this.cancel('Conversation cleared.');this.selection=null;this.draft='';this.base=empty();this.persist();this.post({draftCleared:true});
    }finally{this.clearing=false;}
  }
  async attach(){
    if(this.job||this.attaching)return;this.attaching=true;
    try{
      const snapshot=selectionOf(this.v);
      if(this.selection){
        const choices=snapshot?['Use current selection','Remove attachment']:['Remove attachment'];
        const answer=await this.v.window.showQuickPick(choices,{title:'Selection for your next message'});
        if(!answer||this.job||this._disposed)return;
        if(answer==='Remove attachment'){this.selection=null;this.notice='Attachment removed.';this.post();return;}
      }
      if(!snapshot){this.notice='Select up to 16 KiB of code in a trusted workspace file, then use Attach selection. Hidden files and key files are excluded.';this.post();return;}
      this.selection=snapshot;this.notice='This selection will be sent to SleepyAI only if you press Send.';this.error='';this.post();
    }finally{this.attaching=false;}
  }
  async send(text){
    if(this.job||this.configuring||this._disposed)return;
    if(!this.v.workspace.isTrusted){this.error='Trust this workspace before sending a model request.';this.post();return;}
    if(typeof text!=='string'||!text.trim()||text.length>LIMIT||Buffer.byteLength(text)>LIMIT){this.error='Messages must be between 1 byte and 16 KiB.';this.post();return;}
    this.error='';this.notice='';this.proposal=null;
    const job={abort:new AbortController(),id:crypto.randomUUID()};this.job=job;this.post();
    const current=()=>this.job===job&&!this._disposed;
    try{
      await this.load();if(!current())return;
      const model=this.c.globalState.get(MODEL,''),key=await this.c.secrets.get(KEY);
      if(!current())return;
      if(!validModel(model)||!key){this.error='Configure an API key and model before sending.';return;}
      if(this.selection&&!isCurrent(this.v,this.selection)){
        this.selection=null;this.error='Your selection changed. Reattach the current text before sending.';return;
      }
      const selected=this.selection;const worker=await this.boot();if(!current())return;
      const begin=await worker.request('begin',{text,context:selected?.text||''});if(!current())return;
      job.turn=begin.turn;if(this.draft===text)this.draft='';this.setState(begin.state);this.selection=null;this.persist();this.appendArchive('user',text);this.post();
      const b=this.deps.bridge||require('./bridge.cjs');
      const reply=await b.inference(this.deps.bin||b.executable(this.c.extensionPath),
          {base_url:API_BASE,api_key:key,model,messages:begin.messages},job.abort.signal,chunk=>{
            if(!current())return;
            const next=(job.partial||'')+chunk;
            if(Buffer.byteLength(next)<=24*1024){job.partial=next;this.progress(job);}
          });
      if(!current())return;
      const result=await worker.request('finish',{turn:begin.turn,text:reply});if(!current())return;
      this.setState(result.state);this.persist();this.appendArchive('assistant',reply);
      if(selected && isCurrent(this.v,selected) && typeof result.replacement==='string'){
        this.proposal={id:crypto.randomUUID(),selection:selected,text:result.replacement};
      }
    }catch(e){
      if(!current())return;
      this.killCore();
      // Do not leak error bodies, prompts, endpoints or credentials from external sources.
      const message=String(e?.message||'');
      this.error=/^(Core rejected this request \([a-z_]+\)\.|Native core stopped\.|The request |The native model transport |The provider |The native core |Invalid provider |The provider reply |The request failed\.)/.test(message)?message.slice(0,160):'SleepyCode could not complete this request. Check the platform build, model and API key.';
    }finally{if(current()){this.job=null;this.rest();this.post();}}
  }
  async apply(id){
    const p=this.proposal;if(!p||p.id!==id||this.applying||this.job)return;
    this.applying=true;
    const v=this.v,uid=crypto.randomUUID();
    const before=v.Uri.parse('sleepycode-edit-preview:/'+uid+'/before'),after=v.Uri.parse('sleepycode-edit-preview:/'+uid+'/after');
    try{
      if(!isCurrent(v,p.selection)){this.proposal=null;this.notice='The original document changed; this edit cannot be applied.';return;}
      this.previewTexts.set(before.toString(),p.selection.text);this.previewTexts.set(after.toString(),p.text);
      await v.commands.executeCommand('vscode.diff',before,after,'SleepyCode · selected code ↔ proposed replacement',{preview:true});
      // This consent is deliberately non-modal: users must be able to scroll the diff before choosing.
      const yes=await v.window.showInformationMessage('Review the diff. When ready, apply this replacement to the original selection.','Apply edit','Discard');
      if(yes!=='Apply edit'||this.proposal!==p||this._disposed)return;
      if(!isCurrent(v,p.selection)){this.notice='Document changed. No edit was made.';this.proposal=null;return;}
      const ed=await v.window.showTextDocument(p.selection.doc,{preview:false,preserveFocus:false});
      if(this.proposal!==p||this._disposed||ed.document!==p.selection.doc||!isCurrent(v,p.selection)){this.notice='No edit: the document changed.';this.proposal=null;return;}
      const applied=await ed.edit(builder=>builder.replace(p.selection.range,p.text),{undoStopBefore:true,undoStopAfter:true});
      this.notice=applied?'Selection updated. Use Undo in the editor to revert it.':'No edit: VS Code rejected the change.';this.proposal=null;
    }finally{this.previewTexts.delete(before.toString());this.previewTexts.delete(after.toString());this.applying=false;this.post();}
  }
  resolveWebviewView(view){
    this.viewsCleanup.forEach(d=>d.dispose());this.viewsCleanup=[];this.view=view;
    const v=this.v,resource=v.Uri.joinPath(this.c.extensionUri,'rewrite','ui');
    view.webview.options={enableScripts:true,localResourceRoots:[resource]};
    const uri=f=>view.webview.asWebviewUri(v.Uri.joinPath(resource,f)).toString();
    view.webview.html=require('../ui/template.cjs').render({scriptUri:uri('panel.js'),styleUri:uri('panel.css'),nonce:crypto.randomBytes(24).toString('hex'),cspSource:view.webview.cspSource});
    const handlers={ready:()=>this.ready(),draft:m=>{if(typeof m.text==='string'&&m.text.length<=LIMIT&&Buffer.byteLength(m.text)<=LIMIT)this.draft=m.text;},send:m=>this.send(m.text),cancel:()=>this.cancel(),clear:()=>this.clear(),configure:()=>this.configure(),attachSelection:()=>this.attach(),apply:m=>this.apply(m.id)};
    this.viewsCleanup.push(view.webview.onDidReceiveMessage(m=>{
      if(this.view!==view||!m||!Object.hasOwn(handlers,m.type))return;
      Promise.resolve(handlers[m.type](m)).catch(()=>{this.error='This action did not complete.';this.post();});
    }),view.onDidDispose(()=>{if(this.view===view){
      this.view=null;this.proposal=null;this.selection=null;const listeners=this.viewsCleanup;this.viewsCleanup=[];
      for(const d of listeners)d.dispose();
    }}));
  }
  dispose(){this._disposed=true;this.draft='';this.job?.abort.abort();this.job=null;this.killCore();this.proposal=null;this.selection=null;this.previewTexts.clear();this.viewsCleanup.forEach(d=>d.dispose());this.view=null;}
}
function activate(c) {
  const h=new Controller(c);const reg=(id,fn)=>c.subscriptions.push(vscode.commands.registerCommand(id,fn));
  c.subscriptions.push(h,vscode.window.registerWebviewViewProvider('sleepycoderust.chat',h,{webviewOptions:{retainContextWhenHidden:false}}),
    vscode.workspace.registerTextDocumentContentProvider('sleepycode-edit-preview',{provideTextDocumentContent:u=>h.previewTexts.get(u.toString())||''}));
  for(const id of ['sleepycoderust.openChat','sleepycoderust.focus'])reg(id,()=>vscode.commands.executeCommand('sleepycoderust.chat.focus'));
  for(const id of ['sleepycoderust.settings','sleepycoderust.settingsWindow','sleepycoderust.signIn'])reg(id,()=>h.configure());
  reg('sleepycoderust.openHistory',()=>h.showArchive());reg('sleepycoderust.clearArchive',()=>h.clearArchive());
  reg('sleepycoderust.clear',()=>h.clear());reg('sleepycoderust.chat.stop',()=>h.cancel());reg('sleepycoderust.attachSelection',()=>h.attach());
  reg('sleepycoderust.previewLegacyHistory',()=>require('../legacy-import/bridge.cjs').previewLegacy(vscode));
  // No secret reads, file scan, session restore, network, native process or Webview on activation.
}
module.exports={activate,deactivate(){},Controller,selectionOf,isCurrent};
