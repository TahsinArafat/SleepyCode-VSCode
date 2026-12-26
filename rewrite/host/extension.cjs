'use strict';
const vscode=require('vscode');
const path=require('node:path');
const crypto=require('node:crypto');
const {Store,empty,validated}=require('./store.cjs');
const API_BASE='https://www.sleepyai.org/api/v1';
const LIMIT=16*1024;
const blockedName=/(?:^|[/\\])(?:\.[^/\\]+|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/\\]+)?|[^/\\]*\.(?:pem|p12|pfx|key|jks|kdbx))(?:$|[/\\])/i;
const validModel=m=>typeof m==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._/+@:-]{0,127}$/.test(m);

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
    this.store=new Store(undefined);this.historyEpoch=0;this.historyViewId=crypto.randomUUID();this.historyMode='locked';this.privacyAbort=new AbortController();
    this.previewTexts=new Map();
  }
  refs(){if(!this.fileRefs)this.fileRefs=new (require('./file-controls.cjs').FileControls)(this);return this.fileRefs;}
  plans(){if(!this.filePlans)this.filePlans=new (require('./file-proposals.cjs').FileProposals)(this);return this.filePlans;}
  diag(){if(!this.diagnostics)this.diagnostics=new (require('./diagnostics.cjs').Diagnostics)(this,this.deps.diagnostics||{});return this.diagnostics;}
  log(level,event,detail){try{this.diag().log(level,event,detail);}catch{}}
  notify(options={}){try{require('./notifications.cjs').systemNotify(this.c,this.v,options,{spawn:this.deps.notifySpawn,onMissing:()=>this.log('warn','notify.missing'),onError:d=>this.log('warn','notify.failed',d)});}catch{}}
  testSystemNotification(){let sent=false;try{const r=require('./notifications.cjs').testNotification(this.c,this.v,{spawn:this.deps.notifySpawn});sent=!!r?.sent;}catch{}this.v.window.showInformationMessage?.(sent?'SleepyCode Rust test notification queued. If you cannot see it, check your system notification settings.':'SleepyCode Rust test notification could not be queued. Check the systemNotifications setting and your system notification permissions.');}
  showLogs(){this._diagExplicit=true;try{this.diag().openLogs();}catch{}}
  async copyLogs(){this._diagExplicit=true;await this.diag().copyLogs();}
  async copyMemoryReport(){this._diagExplicit=true;await this.diag().copyMemoryReport();}
  async saveHeapSnapshot(){this._diagExplicit=true;await this.diag().saveHeapSnapshot();}
  // This UUID is a presentation receipt only. The durable secret-store ID never leaves the host.
  syncPrivacy(){
    if(this._disposed)return false;
    const a=this.accountInstance,signed=a?.snapshot()?.status==='signedIn';
    const id=signed?a.historyScope?.():undefined,identity=signed?a.binding?.():undefined;
    const workspace=signed?this.workspaceKey():null;
    const candidate=workspace&&typeof id==='string'&&require('./private-space.cjs').validScopeId(id);
    if(!candidate||this.badSpace?.id!==id||this.badSpace?.workspace!==workspace||this.badSpace?.binding!==identity)this.badSpace=undefined;
    let nextSpace,privateOK=!!candidate&&!this.badSpace;
    if(privateOK&&(this.privateId!==id||this.privateWorkspace!==workspace||!this.space)){
      try{nextSpace=new (require('./private-space.cjs').PrivateSpace)(this.c.storageUri.fsPath,id);}
      catch{this.badSpace={id,workspace,binding:identity};privateOK=false;}
    }
    const mode=privateOK?'private':signed?'sessionOnly':'locked';
    const scope=privateOK?id:undefined,binding=signed?(identity||a):undefined;
    if(mode===this.historyMode&&scope===this.privateId&&workspace===(this.privateWorkspace??null)&&binding===this.sessionBinding)return false;
    const retained=this.space;this.privacyAbort.abort();this.privacyAbort=new AbortController();
    this.draftCheck?.finish(true);this.historyRun?.abort.abort();this.historyRun=null;this.dropIndex();this.schedulerInstance?.stop();
    this.job?.abort.abort();this.job=null;this.killCore();this.fileRefs?.clear();this.filePlans?.clear();
    this.closePeek?.();this.closePeek=null;this.threadBook?.dispose();this.threadBook=undefined;this.archiveInstance=undefined;
    this.closeEditTabs?.();this.closeEditTabs=null;this.previewTexts.clear();this.draft='';this.selection=null;this.proposal=null;this.named=undefined;this.failedRestore=false;
    this.base=empty();this.loaded=undefined;this.rev=(this.rev||0)+1;this.error='';this.notice='';
    this.posting=null;this.nextPost=null;this.partialDue=null;this.choosing=false;this.clearing=false;this.attaching=false;this.applying=false;
    this.historyMode=mode;this.privateId=scope;this.sessionBinding=binding;this.privateWorkspace=workspace;
    const epoch=++this.historyEpoch;this.historyViewId=crypto.randomUUID();this.space=undefined;this.store=new Store(undefined);
    if(mode==='private'){this.space=nextSpace||retained;this.store=new Store(this.space.path,{space:this.space,current:()=>this.isPresentation(epoch)});}
    this.foldersWatch?.dispose();this.foldersWatch=undefined;this.watchWorkspace();
    return true;
  }
  watchWorkspace(){
    if(this._disposed||this.foldersWatch||!this.view||this.view.visible===false||this.historyMode==='locked'||typeof this.v.workspace.onDidChangeWorkspaceFolders!=='function')return;
    const view=this.view;this.foldersWatch=this.v.workspace.onDidChangeWorkspaceFolders(()=>{
      if(this._disposed||this.view!==view||view.visible===false)return;
      if(this.syncPrivacy()){this.post();const epoch=this.historyEpoch;void this.load().then(()=>{if(this.isPresentation(epoch)&&this.view===view)this.post();}).catch(()=>{});}
    });
  }
  isPresentation(epoch){this.syncPrivacy();return !this._disposed&&epoch===this.historyEpoch;}
  book(){
    if(this.threadBook)return this.threadBook;
    const {ThreadBook,ThreadError}=require('./threads.cjs'),epoch=this.historyEpoch,space=this.space,abort=this.privacyAbort;
    if(this.historyMode!=='private'||!space)throw new ThreadError('storage');
    const impl=this.deps.threadBookFactory?this.deps.threadBookFactory(space.path):new ThreadBook(space.path,()=>this.deps.bin||require('./bridge.cjs').executable(this.c.extensionPath));
    const current=()=>this.isPresentation(epoch)&&!abort.signal.aborted;
    return this.threadBook={dispose:()=>impl.dispose(),call:async(op,params={},options={})=>{
      const signal=options.signal?AbortSignal.any([abort.signal,options.signal]):abort.signal;
      if(!current()||signal.aborted)throw new ThreadError('cancelled');
      let exists;try{exists=await space.prepare({create:op==='create'});}catch{throw new ThreadError('storage');}
      if(!current()||signal.aborted)throw new ThreadError('cancelled');
      if(!exists){if(op==='list')return {ok:true,threads:[],before:null};throw new ThreadError('not_found');}
      const reply=await impl.call(op,params,{signal});
      if(!current()||signal.aborted)throw new ThreadError('cancelled');return reply;
    }};
  }
  setThread(result){
    if(!require('./threads.cjs').metaOk(result?.thread)||!validated(result.state))throw new Error('Invalid named-thread data.');
    this.named=result.thread;this.setState(result.state);this.failedRestore=false;
  }
  async load(){
    const a=this.account();await a.ready();this.syncPrivacy();
    if(this.historyMode!=='private'||!this.space||this._disposed)return;
    if(!this.loaded){
      const stamp=this.rev||0,epoch=this.historyEpoch,space=this.space,store=this.store;
      const current=()=>this.isPresentation(epoch)&&(this.rev||0)===stamp;
      this.loaded=(async()=>{
        if(!current())return;
        const id=this.c.workspaceState?.get(space.markerKey,0)||0;
        if(!Number.isSafeInteger(id)||id<=0){const state=await store.read();if(current())this.base=state;return;}
        try{const result=await this.book().call('load',{id});if(current())this.setThread(result);}
        catch{if(current()){this.failedRestore=true;this.named={id,name:'Unavailable thread',revision:0,count:0};this.error='The previously selected thread could not be opened. Choose another conversation before sending.';}}
      })();
    }
    return this.loaded;
  }
  async chooseThread(){
    if(this._disposed||this.choosing||this.historyRun)return;
    if(!this.accountInstance)await this.account().ready();this.syncPrivacy();const epoch=this.historyEpoch;await this.load();if(!this.isPresentation(epoch)||this.choosing)return;
    if(this.job||this.applying||this.attaching||this.clearing){this.notice='Finish or stop the current operation before switching conversations.';this.post();return;}
    if(this.historyMode!=='private'||!this.space){this.notice='Sign in to SleepyAI in a trusted local workspace to save named conversations.';this.post();return;}
    this.choosing=true;
    try{
      const {choose,browse,viewMessage}=require('./threads.cjs');
      const current=()=>this.isPresentation(epoch),signal=this.privacyAbort.signal;
      const next=await choose(this.v,this.book(),this.named,{stillCurrent:current,signal,
        switch:id=>current()?this.switchThread(id):false,
        create:name=>current()?this.switchThread(-1,name):false,
        rename:async name=>{
          if(!current()||!this.named||this.failedRestore)return;
          const r=await this.book().call('rename',{id:this.named.id,revision:this.named.revision,name});
          if(current()&&require('./threads.cjs').metaOk(r.thread)){this.named=r.thread;this.notice='Thread renamed.';this.post();}
        },
        historyTools:()=>({openHistoryTools:true}),
        history:()=>current()&&this.named&&!this.failedRestore?browse(this.v,this.book(),this.named,async text=>{
          if(!current())return;this.closePeek?.();const close=await viewMessage(this.v,text,{stillCurrent:current,signal});if(current())this.closePeek=close;else close?.();
        },{stillCurrent:current,signal}):null
      });
      if(next?.openHistoryTools&&current()){this.choosing=false;await this.historyAction('choose',this.named?.id||0);}
    }catch(e){if(this.isPresentation(epoch)){this.error=e instanceof require('./threads.cjs').ThreadError?e.message:'Could not open the conversation chooser.';this.post();}}
    finally{if(this.isPresentation(epoch))this.choosing=false;}
  }
  async newConversation(){
    if(this._disposed||this.job||this.choosing||this.clearing||this.applying||this.attaching||this.historyRun)return;
    if(!this.accountInstance)await this.account().ready();this.syncPrivacy();const epoch=this.historyEpoch;
    await this.load();if(!this.isPresentation(epoch)||this.job)return;
    if(this.historyMode!=='private'||!this.space){this.notice='Sign in to SleepyAI in a trusted local workspace to save named conversations.';this.post();return;}
    this.choosing=true;
    try{
      const threads=require('./threads.cjs'),name=await threads.newThreadName(this.v,this.privacyAbort.signal);
      if(!this.isPresentation(epoch)||name===undefined)return;
      if(this.job){this.notice='Finish or stop the current response before starting a new conversation.';this.post();return;}
      await this.switchThread(-1,name);
    }catch(e){if(this.isPresentation(epoch)){this.error=e instanceof require('./threads.cjs').ThreadError?e.message:'Could not start a new conversation.';this.post();}}
    finally{if(this.isPresentation(epoch))this.choosing=false;}
  }
  // The webview owns the composer and visible transcript; route view-scoped
  // chords through the host so VS Code hands them over instead of swallowing them.
  shortcut(action){
    if(this._disposed||!['clearComposer','newLine','copyLast','shortcuts'].includes(action))return;
    const view=this.view;if(!view||view.visible===false)return;
    Promise.resolve(view.webview.postMessage({type:'shortcut',action,historyViewId:this.historyViewId,historyEpoch:this.historyEpoch})).catch(()=>{});
  }
  clearComposer(){
    if(this._disposed||this.historyMode==='locked')return;
    this.draft='';this.selection=null;this.fileRefs?.clear();
    this.error='';this.notice='Composer cleared.';
    this.post({draft:''});
  }
  historyScope(){return this.historyMode==='private'&&this.space?this.workspaceKey():null;}
  workspaceKey(){
    const v=this.v,storage=this.c.storageUri;
    if(this._disposed||!v.workspace.isTrusted||v.env?.remoteName||!storage?.fsPath||
       (storage.scheme&&storage.scheme!=='file')||!path.isAbsolute(storage.fsPath))return null;
    const roots=v.workspace.workspaceFolders;
    if(!Array.isArray(roots)||!roots.length||roots.length>64||roots.some(f=>!f?.uri||f.uri.scheme!=='file'||f.uri.authority))return null;
    // Identity only; no stat, directory search, or disk input at startup or on a key press.
    return JSON.stringify([storage.fsPath,...roots.map(f=>f.uri.toString()).sort()]);
  }
  historyNotice(message){
    this.notice=message;
    if(!this.view&&!this._disposed)this.v.window.showInformationMessage?.(message);
    this.post();
  }
  async historyAction(action='choose',expectedId){
    if(this._disposed||this.job||this.choosing||this.clearing||this.applying||this.attaching||this.historyRun||
       !['choose','search','export'].includes(action))return;
    if(!this.accountInstance)await this.account().ready();this.syncPrivacy();const epoch=this.historyEpoch,scope=this.historyScope();
    if(!scope){this.historyNotice('Open a trusted local workspace to search or export a named conversation.');return;}
    await this.load();
    if(!this.isPresentation(epoch)||this.historyRun||this.job||this.choosing||this.clearing||this.applying||this.attaching||scope!==this.historyScope())return;
    const t=this.named;
    if(!t||this.failedRestore||!require('./threads.cjs').metaOk(t)||(expectedId!==undefined&&expectedId!==t.id)){
      this.historyNotice('Select a named conversation in this workspace first. Workspace chat and legacy history are separate.');return;
    }
    const op={id:t.id,revision:t.revision,scope,view:this.view,abort:new AbortController()};this.historyRun=op;this.notice='';this.post();
    const stillCurrent=()=>this.isPresentation(epoch)&&!op.abort.signal.aborted&&this.historyRun===op&&!this.job&&this.named?.id===op.id&&
      this.named.revision===op.revision&&this.historyScope()===scope&&this.view===op.view&&(!op.view||op.view.visible!==false);
    let changed;
    try{
      // Watch workspace membership only while the human-requested operation is open.
      changed=this.v.workspace.onDidChangeWorkspaceFolders?.(()=>{if(!stillCurrent())op.abort.abort();});
      if(!stillCurrent())return;
      if(action==='choose'){
        const choices=[{label:'Search messages…',detail:'Look for literal text in this thread, locally',action:'search'},
          {label:'Export a local transcript…',detail:'Save a new JSON Lines file only after confirmation',action:'export'}];
        const pick=await this.v.window.showQuickPick(choices,{title:'Current named thread: local history',placeHolder:'No messages or queries are sent to SleepyAI'});
        if(!stillCurrent()||!pick||!choices.includes(pick))return;
        action=pick.action;
      }
      const options={signal:op.abort.signal,stillCurrent};
      let r;
      if(action==='search'){
        options.preview=async text=>{
          if(!stillCurrent())throw new Error('stale history');
          this.closePeek?.();this.closePeek=null;
          const close=await require('./threads.cjs').viewMessage(this.v,text,{stillCurrent,signal:op.abort.signal});
          if(!stillCurrent()){close?.();throw new Error('stale history');}
          this.closePeek=close;
        };
        r=await require('./search-thread.cjs').searchThread(this.v,this.book(),{...t},options);
      }else r=await require('./export-thread.cjs').exportThread(this.v,this.book(),{...t},options);
      if(!stillCurrent())return;
      const statuses={viewed:'Opened the chosen message locally as read-only text.',done:'Local search finished. No search results were added to chat.',cancelled:'Local history action cancelled.',
        changed:'The conversation or workspace changed. Start again to use the latest revision.',invalid:'Use a valid search term or choose a new local .jsonl destination in the workspace.',exists:'A file already exists at that location. Nothing was overwritten.',
        unavailable:'Could not finish the local history action. No export was confirmed.'};
      if(r?.status==='exported'&&Number.isSafeInteger(r.count)&&r.count>=0){this.historyNotice('Exported '+r.count+' messages to the local file you chose. No messages were sent to SleepyAI.');}
      else this.historyNotice(statuses[r?.status]||'No history action was confirmed.');
    }catch{if(stillCurrent())this.historyNotice('Local history is unavailable or has changed. No export was confirmed.');}
    finally{changed?.dispose();if(this.historyRun===op)this.historyRun=null;this.post();}
  }
  async checkDraft(){
    const view=this.view;if(!view||view.visible===false)return false;
    const nonce=crypto.randomUUID(),id=this.named?.id||0;
    return new Promise(resolve=>{
      const finish=uncertain=>{if(this.draftCheck?.nonce===nonce)this.draftCheck=null;clearTimeout(timer);resolve(uncertain);};
      const timer=setTimeout(()=>finish(true),450);
      this.draftCheck={nonce,id,view,finish};
      Promise.resolve(view.webview.postMessage({type:'captureDraft',nonce,threadId:id,historyViewId:this.historyViewId,historyEpoch:this.historyEpoch})).then(ok=>{if(!ok)finish(true);},()=>finish(true));
    });
  }
  async switchThread(id,name){
    this.account();this.syncPrivacy();const epoch=this.historyEpoch;const current=()=>this.isPresentation(epoch)&&this.historyMode==='private'&&!!this.space;if(!current())return false;
    if(this.job||this.applying||this.attaching||this.clearing||this._disposed)return false;
    if(this.historyRun)this.historyRun.abort.abort();
    if(id===(this.named?.id||0)&&!this.failedRestore)return true;
    const unknownDraft=await this.checkDraft();if(!current()||this.job)return false;
    if(unknownDraft||this.draft||this.selection||this.proposal||this.fileRefs?.summary()||this.filePlans?.summary()){
      const yes=await this.v.window.showWarningMessage('Switch conversations and discard this unsent draft, attached context or unaccepted edit?',{modal:true},'Switch conversation');
      if(yes!=='Switch conversation'||!current()||this.job)return false;
    }
    if(id===0&&this.store.running)await this.store.running;
    if(!current())return false;const r=id===0?{state:await this.store.read()}:id===-1?await this.book().call('create',{name}):await this.book().call('load',{id});
    if(!current()||this.job)return false;
    if(id!==0&&(!require('./threads.cjs').metaOk(r.thread)||!validated(r.state)))throw new Error('Invalid thread.');
    const target=id===0?0:r.thread.id;
    let remembered=!!this.c.workspaceState;
    try{await this.c.workspaceState?.update(this.space.markerKey,target||undefined);}catch{remembered=false;}
    if(!current()||this.job)return false;
    this.fileRefs?.clear();this.filePlans?.clear();this.killCore();this.closePeek?.();this.closePeek=null;this.proposal=null;this.selection=null;this.draft='';
    this.rev=(this.rev||0)+1;this.error='';this.notice=id===0?'Switched to workspace chat.':'Switched to local thread: '+r.thread.name;
    if(id===0){this.named=undefined;this.failedRestore=false;this.setState(r.state);}else this.setThread(r);
    if(!remembered)this.notice+=' The next-start choice could not be saved.';
    this.nextPost=null;this.partialDue=null;this.post({draftCleared:true,draft:''});return true;
  }
  account(){
    if(this.accountInstance)return this.accountInstance;
    if(this.deps.account)return this.accountInstance=this.deps.account;
    const {Account}=require('./account.cjs');
    const wire=this.deps.accountWire||((op,args,signal)=>{
      const b=require('./bridge.cjs');return b.account(this.deps.bin||b.executable(this.c.extensionPath),op,args,signal);
    });
    return this.accountInstance=new Account(this.v,this.c,{wire,now:this.deps.accountNow,delay:this.deps.accountDelay,onChange:()=>{
      if(this._disposed)return;
      const changed=this.syncPrivacy();
      if(changed&&this.historyMode==='private'&&this.view){const epoch=this.historyEpoch;this.load().then(()=>{if(this.isPresentation(epoch))this.post();}).catch(()=>{});}
      this.post();
    }});
  }
  async ready(){
    if(this._disposed)return;
    // A pristine profile has no account marker: this causes no secret read, child or HTTP.
    await this.load();
    if(!this._disposed){this.watchWorkspace();this.post({draft:this.draft||''});}
  }
  async accountAction(action){
    if(this._disposed)return;
    if(this.job && !['cancelSignIn','reopenSignIn'].includes(action)){
      this.notice='Finish or stop the current response before changing the account or model.';this.post();return;
    }
    const allowed={signIn:'signIn',cancelSignIn:'cancelSignIn',reopenSignIn:'reopenSignIn',selectModel:'selectModel',account:'menu',signOut:'confirmSignOut'};
    if(!Object.hasOwn(allowed,action))return;
    try{this.error='';await this.account()[allowed[action]]();}
    catch{this.error='The SleepyAI account action did not finish. Open Account to try again.';}
    this.post();
  }
  archive(){if(this.historyMode!=='private'||!this.space)return null;
    if(!this.archiveInstance)this.archiveInstance=new (require('./archive.cjs').Archive)(this.space.path);return this.archiveInstance;}
  archiveEnabled(){return this.historyMode==='private'&&!this.named&&!!this.space&&this.v.workspace.getConfiguration('sleepycoderust').get('archiveHistory',false)===true;}
  appendArchive(role,text){
    if(!this.archiveEnabled())return;
    const space=this.space,archive=this.archive(),epoch=this.historyEpoch,active=()=>this.isPresentation(epoch);
    // One archive operation is already bounded internally. Never carry an entry into a later scope.
    if((this.archivePending||0)>=8){this.notice='Archive busy; this entry was not saved to the optional archive.';return;}
    this.archivePending=(this.archivePending||0)+1;
    (async()=>{if(!active()||!await space.prepare({create:true})||!active())return;
      const r=await archive.append({role,text,at:Date.now()});
      if(r?.saved===false&&active()){this.notice=(require('./archive.cjs').reasonText[r.reason]||'This turn was not archived.')+' The live conversation still works.';this.post();}
    })().catch(()=>{if(active()){this.notice='Could not append to the optional local archive.';this.post();}}).finally(()=>{this.archivePending--;});
  }
  async showArchive(){
    if(!this.accountInstance)await this.account().ready();this.syncPrivacy();const epoch=this.historyEpoch,space=this.space,signal=this.privacyAbort.signal;await this.load();
    if(this.historyMode!=='private'||!space||!this.isPresentation(epoch))return;
    const current=()=>this.isPresentation(epoch);
    if(!await space.prepare({create:false})||!current())return;
    await this.archive().show(this.v,{signal,stillCurrent:current,preview:async text=>{
      if(!current())return;this.closePeek?.();const close=await require('./threads.cjs').viewMessage(this.v,text,{signal,stillCurrent:current});if(current())this.closePeek=close;else close?.();
    }});
  }
  async clearArchive(){
    if(!this.accountInstance)await this.account().ready();this.syncPrivacy();const epoch=this.historyEpoch,space=this.space,current=()=>this.isPresentation(epoch);await this.load();
    if(this.historyMode!=='private'||!space||!current())return;
    if(await this.v.window.showWarningMessage('Clear only this saved sign-in’s optional archive in this workspace? Other conversations are kept.',{modal:true},'Clear local archive')!=='Clear local archive'||!current())return;
    if(!await space.prepare({create:false})||!current())return;
    const result=await this.archive().clear();if(!current())return;this.notice=result?.cleared?'Local archive cleared.':(require('./archive.cjs').reasonText[result?.reason]||'The archive could not be cleared. No deletion was confirmed.');this.post();
  }
  trackUsageEnabled(){
    try{return this.v.workspace.getConfiguration('sleepycoderust').get('trackUsage',true)!==false;}catch{return true;}
  }
  recordTurnUsage(job,model,reply,userText){
    // Preview-local token log (90-day retention, 5000 cap). Real gateway
    // counts are preferred; char-length estimates are labelled as such.
    // Numeric/model/duration fields only — never message text or credentials.
    // Private mode only, like the optional archive: session-only chat writes
    // nothing to any store, and locked mode never reaches here.
    if(!job||this._disposed||job.usageRecorded||this.historyMode!=='private')return;
    try{
      if(!this.trackUsageEnabled())return;
      job.usageRecorded=true;
      const u=job.usage||{},dur=typeof job.startedAt==='number'?Date.now()-job.startedAt:undefined;
      const hasReal=Number.isSafeInteger(u.input)||Number.isSafeInteger(u.output);
      const entry=hasReal
        ?{model,inputTokens:u.input??0,outputTokens:u.output??0,cacheReadTokens:u.cacheRead,cacheWriteTokens:u.cacheWrite,durationMs:dur}
        :{model,inputTokens:Math.ceil((job.requestChars||String(userText||'').length)/4),outputTokens:Math.ceil(String(reply||'').length/4),durationMs:dur,estimated:true};
      require('./usage-log.cjs').recordUsage(this.c.globalState,entry);
    }catch{/* usage tracking must never affect the conversation */}
  }
  async openSettingsWindow(){
    if(this._disposed)return;
    try{await this.account().openSettings();}
    catch{this.error='Preview settings could not be opened.';this.post();}
  }
  // Per-turn git checkpoint (private mode only, fire-and-forget): captures
  // the tree after a finished turn so it can be restored from the
  // Checkpoints command. Single-flight, epoch-scoped, and never blocks or
  // fails the conversation. Session-only and locked modes capture nothing.
  captureTurnCheckpoint(job){
    if(!job||this._disposed||job.checkpointRequested||this.historyMode!=='private')return;
    job.checkpointRequested=true;
    const epoch=this.historyEpoch,workspaceKey=this.workspaceKey();
    const {trustedRoot}=require('./memory.cjs');
    const root=trustedRoot(this.v);
    if(!root||!workspaceKey)return;
    if((this.checkpointPending||0)>=1)return;
    this.checkpointPending=(this.checkpointPending||0)+1;
    const active=()=>this.isPresentation(epoch)&&!this._disposed;
    (async()=>{
      try{
        const cp=require('./checkpoints.cjs');
        const result=await cp.captureAndRecord(root,{spawn:this.deps.gitSpawn,store:this.c.globalState,workspaceKey});
        if(!active())return;
        if(result?.ok)this.log('info','checkpoint.captured');
        else this.log('warn','checkpoint.failed',result?.reason);
      }catch{/* checkpoint capture is best-effort, never a chat blocker */}
      finally{this.checkpointPending--;}
    })();
  }
  // Scheduled-turn runner: goes through the ordinary send path (single-
  // flight, hook gates, checkpoint/usage), so a busy host skips the task
  // instead of queueing or overlapping. Private mode only.
  async runScheduledTask(task){
    if(this._disposed||!task?.prompt)return false;
    if(this.historyMode!=='private')return false;
    if(this.job||this.historyRun||this.applying||this.choosing||this.clearing||this.attaching)return false;
    try{await this.send(task.prompt,this.named?.id||0);return true;}
    catch{return false;}
  }
  scheduler(){
    if(!this.schedulerInstance)this.schedulerInstance=new (require('./scheduler.cjs').Scheduler)(this);
    return this.schedulerInstance;
  }
  armScheduler(){
    try{this.scheduler().start();}catch{/* timer is best-effort */}
  }
  async openScheduler(){
    if(this._disposed||this.schedulerRun)return;
    const epoch=this.historyEpoch,initialView=this.view;
    this.schedulerRun={epoch,view:initialView};
    try{
      await require('./scheduler.cjs').showScheduler(this.v,this.c.globalState,{signal:this.privacyAbort.signal,
        stillCurrent:()=>this.isPresentation(epoch)&&this.view===initialView&&this.schedulerRun?.epoch===epoch,
        onRunNow:task=>this.runScheduledTask(task)});
    }catch(e){
      if(this.isPresentation(epoch))this.error='Scheduled tasks could not be opened.';this.post();
    }finally{if(this.schedulerRun?.epoch===epoch)this.schedulerRun=null;}
  }
  loadHooks(){
    try{return require('./hooks.cjs').loadHooks(this.c.globalState);}catch{return[];}
  }
  // Evaluate preview hooks for one event and map the verdict to a plan.
  // `block`/`requireApproval` only gate gate-events (onMessage/onAgentStart/
  // onEdit); lifecycle events produce notices. requireApproval asks modally.
  async hookGate(eventType,fields={}){
    let plan={proceed:true};
    try{
      const {evaluateHooks}=require('./hooks.cjs');
      const {planFor}=require('./hook-enforcement.cjs');
      const decision=evaluateHooks(this.loadHooks(),{type:eventType,...fields});
      plan=planFor(eventType,decision);
    }catch{return{proceed:true};}
    if(plan.needsApproval){
      const message=plan.hook?.message||'A preview hook requires approval for this action.';
      let yes;
      try{yes=await this.v.window.showWarningMessage(message+' Continue?',{modal:true},'Continue anyway');}
      catch{yes=undefined;}
      return yes==='Continue anyway'?{proceed:true}:{proceed:false,reason:'declined'};
    }
    if(plan.notice) this.hookNotice(plan.notice);
    return plan;
  }
  hookNotice(decision){
    try{
      const hook=decision.hook;
      const text=hook?.message||(hook?('Preview hook "'+hook.name+'" ('+hook.event+') fired: '+decision.action+'.'):'');
      if(!text)return;
      if(decision.action==='warn')this.notice=text;
      else this.log(decision.action==='log'?'info':'warn','hook.'+decision.action,String(hook?.event||''));
      if(decision.action==='warn')this.post();
    }catch{/* notices never affect the turn */}
  }
  async openUsage(){
    if(this._disposed)return;
    const epoch=this.historyEpoch,initialView=this.view;
    if(this.usageRun)return;
    this.usageRun={epoch,view:initialView};
    try{
      await require('./usage.cjs').showUsage(this.v,this.account(),{signal:this.privacyAbort.signal,
        stillCurrent:()=>this.isPresentation(epoch)&&this.view===initialView&&this.usageRun?.epoch===epoch,
        localRecords:()=>{try{return require('./usage-log.cjs').loadUsage(this.c.globalState);}catch{return[];}},
        resetUsage:async()=>{try{await require('./usage-log.cjs').resetUsage(this.c.globalState);}catch{}}});
    }catch(e){
      if(this.isPresentation(epoch))this.error='Usage and limits could not be loaded.';this.post();
    }finally{if(this.usageRun?.epoch===epoch)this.usageRun=null;}
  }
  async openMemoryFile(){
    if(this._disposed)return;
    try{await require('./memory.cjs').openProjectMemory(this.v);}
    catch{this.v.window.showInformationMessage?.('Project memory could not be opened. Check the workspace folder permissions.');this.post();}
  }
  async updateMemoryFile(){
    if(this._disposed)return;
    try{await require('./memory.cjs').updateProjectMemory(this.v);}
    catch{this.v.window.showInformationMessage?.('Project memory could not be updated. Check the workspace folder permissions.');this.post();}
  }
  async openAgents(){
    if(this._disposed||this.agentsRun)return;
    const epoch=this.historyEpoch,initialView=this.view;
    this.agentsRun={epoch,view:initialView};
    const current=()=>this.isPresentation(epoch)&&this.view===initialView&&this.agentsRun?.epoch===epoch;
    try{
      await require('./agents.cjs').showAgents(this.v,this.account(),{signal:this.privacyAbort.signal,stillCurrent:current,store:this.c.globalState,
        onProfile:async id=>{
          if(!current())return;
          this.v.window.showInformationMessage?.('Supervised workflows (' + id + ') run through the bounded child flow in the chat sidebar; the roster itself starts nothing.');
          this.post();
        }});
    }catch(e){
      if(this.isPresentation(epoch))this.error='The agent roster could not be opened.';this.post();
    }finally{if(this.agentsRun?.epoch===epoch)this.agentsRun=null;}
  }
  async openIndex(){
    if(this._disposed||this.indexRun)return;
    const epoch=this.historyEpoch,initialView=this.view;
    this.indexRun={epoch,view:initialView};
    try{
      await require('./repo-index.cjs').showIndex(this.v,{signal:this.privacyAbort.signal,
        stillCurrent:()=>this.isPresentation(epoch)&&this.view===initialView&&this.indexRun?.epoch===epoch,
        retain:summary=>{if(this.isPresentation(epoch))this.retainIndex(summary,epoch);}});
    }catch(e){
      if(this.isPresentation(epoch))this.error='The repository index could not be summarized.';this.post();
    }finally{if(this.indexRun?.epoch===epoch)this.indexRun=null;}
  }
  // Session-retained index: memory only, refreshed per-file on save, dropped
  // on privacy-scope change and dispose. Never persisted to disk or state.
  retainIndex(summary,epoch){
    this.repoIndex=summary;this.repoIndexEpoch=epoch;
    this.watchIndexSaves();
  }
  watchIndexSaves(){
    if(this.indexWatch||this._disposed||typeof this.v.workspace?.onDidSaveTextDocument!=='function')return;
    this.indexWatch=this.v.workspace.onDidSaveTextDocument(doc=>{
      const index=this.repoIndex;if(!index||this._disposed)return;
      try{
        const uri=doc?.uri;if(!uri||uri.scheme!=='file'||uri.authority)return;
        const root=index.root;if(!root)return;
        const rel=path.relative(root,uri.fsPath).split(path.sep).join('/');
        if(!rel||rel.startsWith('../'))return;
        require('./repo-index.cjs').refreshEntry(index,root,rel).catch(()=>{});
      }catch{/* a missed refresh only stales one entry; re-running Index rescan fixes it */}
    });
  }
  dropIndex(){
    this.repoIndex=undefined;this.repoIndexEpoch=undefined;
    this.indexWatch?.dispose();this.indexWatch=undefined;
  }
  async openWorktrees(){
    if(this._disposed||this.worktreesRun)return;
    const epoch=this.historyEpoch,initialView=this.view;
    this.worktreesRun={epoch,view:initialView};
    try{
      await require('./worktrees.cjs').showWorktrees(this.v,{signal:this.privacyAbort.signal,spawn:this.deps.gitSpawn,
        stillCurrent:()=>this.isPresentation(epoch)&&this.view===initialView&&this.worktreesRun?.epoch===epoch});
    }catch(e){
      if(this.isPresentation(epoch))this.error='Worktrees could not be listed.';this.post();
    }finally{if(this.worktreesRun?.epoch===epoch)this.worktreesRun=null;}
  }
  async openTasks(){
    if(this._disposed||this.tasksRun)return;
    const epoch=this.historyEpoch,initialView=this.view;
    this.tasksRun={epoch,view:initialView};
    try{
      await require('./tasks.cjs').showTasks(this.v,{signal:this.privacyAbort.signal,store:this.c.globalState,
        onScheduler:()=>this.openScheduler(),
        stillCurrent:()=>this.isPresentation(epoch)&&this.view===initialView&&this.tasksRun?.epoch===epoch});
    }catch(e){
      if(this.isPresentation(epoch))this.error='The tasks roster could not be opened.';this.post();
    }finally{if(this.tasksRun?.epoch===epoch)this.tasksRun=null;}
  }
  async openCheckpoints(){
    if(this._disposed||this.checkpointsRun)return;
    const epoch=this.historyEpoch,initialView=this.view;
    this.checkpointsRun={epoch,view:initialView};
    try{
      await require('./checkpoints.cjs').showCheckpoints(this.v,{signal:this.privacyAbort.signal,spawn:this.deps.gitSpawn,store:this.c.globalState,workspaceKey:this.workspaceKey(),
        stillCurrent:()=>this.isPresentation(epoch)&&this.view===initialView&&this.checkpointsRun?.epoch===epoch});
    }catch(e){
      if(this.isPresentation(epoch))this.error='Checkpoints could not be opened.';this.post();
    }finally{if(this.checkpointsRun?.epoch===epoch)this.checkpointsRun=null;}
  }
  async openMarketplace(){
    if(this._disposed||this.marketplaceRun)return;
    const epoch=this.historyEpoch,initialView=this.view;
    this.marketplaceRun={epoch,view:initialView};
    try{
      await require('./marketplace.cjs').showMarketplace(this.v,this.c,{signal:this.privacyAbort.signal,fetch:this.deps.marketplaceFetch,
        stillCurrent:()=>this.isPresentation(epoch)&&this.view===initialView&&this.marketplaceRun?.epoch===epoch});
    }catch(e){
      if(this.isPresentation(epoch))this.error='The marketplace could not be opened.';this.post();
    }finally{if(this.marketplaceRun?.epoch===epoch)this.marketplaceRun=null;}
  }
  post(extra={}){
    if(this.syncPrivacy())extra={};
    this.fileRefs?.invalidate();this.filePlans?.invalidate();
    if(!this.view||this._disposed)return;
    if(this.posting){this.nextPost={...(this.nextPost||{}),...extra};return;}
    const ticket={};this.posting=ticket;
    const state={type:'state',fileProposal:this.filePlans?.summary()||null,fileContext:this.fileRefs?.summary()||null,auth:this.accountInstance?.snapshot()||{status:'signedOut',method:'account'},...this.base,threadId:this.named?.id||0,threadName:this.named?.name||'',busy:!!this.job,...(this.historyRun?{historyBusy:true}:{}),draftContext:this.selection?.label||'',canApply:!!this.proposal,
      streamId:this.job?.id||'',partial:this.job?.partial||'',proposalId:this.proposal?.id||'',notice:this.notice||'',error:this.error||'',...extra,historyViewId:this.historyViewId,historyEpoch:this.historyEpoch,historyMode:this.historyMode};
    const view=this.view;
    Promise.resolve(view.webview.postMessage(state)).catch(()=>{}).finally(()=>this.afterPost(ticket));
  }
  afterPost(ticket){
    if(this.posting!==ticket)return;this.posting=null;const more=this.nextPost,p=this.partialDue;this.nextPost=null;this.partialDue=null;
    if(more)this.post(more);else if(p&&p===this.job)this.progress(p);
  }
  progress(job){
    if(!this.isPresentation(job.epoch)||this.job!==job||this._disposed||!this.view)return;
    if(this.posting){this.partialDue=job;return;}
    const ticket={};this.posting=ticket;
    // No replay of the 64-KiB transcript for every chunk. The current provisional
    // string lets a coalesced update replace its predecessor without replay queues.
    Promise.resolve(this.view.webview.postMessage({type:'partial',streamId:job.id,partial:job.partial||'',historyViewId:this.historyViewId,historyEpoch:this.historyEpoch}))
      .catch(()=>{}).finally(()=>this.afterPost(ticket));
  }
  killCore(){clearTimeout(this.idle);this.idle=null;if(this.worker){this.worker.close();this.worker=null;this.log('info','core.stopped');}}
  rest(){clearTimeout(this.idle);if(this.worker&&!this.job){this.idle=setTimeout(()=>this.killCore(),30000);this.idle.unref?.();}}
  async boot(){
    clearTimeout(this.idle);
    if(this.worker&&!this.worker.dead)return this.worker;
    const b=this.deps.bridge||require('./bridge.cjs');
    const worker=new b.Bridge(this.deps.bin||b.executable(this.c.extensionPath));this.worker=worker;this.log('info','core.started');
    if(this.base.entries.length||this.base.omitted)await worker.request('restore',{entries:this.base.entries,omitted:this.base.omitted});
    return worker;
  }
  persist(){if(this.named||this.historyMode!=='private')return;const epoch=this.historyEpoch;this.rev=(this.rev||0)+1;this.store.save(this.base).catch(()=>{if(this.isPresentation(epoch)){this.notice='Chat works, but local history could not be saved.';this.post();}});}
  setState(s){const data=validated(s);if(!data)throw new Error('Invalid state from the native core.');this.base=data;}
  cancel(notice='Stopped.'){
    if(this.historyRun&&!this.job){this.historyRun.abort.abort();this.notice='Local history action stopped.';this.post();return;}
    if(this.job?.committing){this.notice='Saving the finished reply to this thread.';this.post();return;}
    const job=this.job;if(job){job.abort.abort();this.job=null;}this.filePlans?.clear();
    if(job?.namedBefore){this.base=job.namedBefore;if(!this.draft)this.draft=job.text;}
    this.killCore();this.proposal=null;this.notice=notice;this.error='';this.post(job?.namedBefore?{recoverDraft:this.draft||''}:{});
  }
  async clear(){
    this.account();this.syncPrivacy();const epoch=this.historyEpoch,current=()=>this.isPresentation(epoch)&&this.historyMode!=='locked';if(!current())return;
    if(this.clearing||this.choosing||this.applying||this.job?.committing||this.historyRun)return;this.clearing=true;
    try{
      await this.load();if(!current())return;const answer=await this.v.window.showWarningMessage(this.named?'Clear all saved messages from “'+this.named.name+'”? Its name and other threads are kept.':'Clear this workspace’s Rust-preview conversation? Your old SleepyCode history is not affected.',{modal:true},'Clear conversation');
      if(answer!=='Clear conversation'||!current())return;await this.load();if(!current())return;
      this.cancel('');this.selection=null;this.fileRefs?.clear();
      if(this.named){
        if(this.failedRestore){this.error='This named thread is unavailable. Choose another conversation.';this.post();return;}
        try{const result=await this.book().call('clear',{id:this.named.id,revision:this.named.revision});if(!current())return;this.setThread(result);}
        catch(e){if(!current())return;this.error=e instanceof require('./threads.cjs').ThreadError?e.message:'No clear was confirmed.';this.post();return;}
      }else {this.base=empty();this.persist();}
      this.draft='';this.notice='Conversation cleared.';this.post({draftCleared:true});
    }finally{if(current())this.clearing=false;}
  }
  async attach(){
    this.account();this.syncPrivacy();const epoch=this.historyEpoch,current=()=>this.isPresentation(epoch)&&this.historyMode!=='locked';if(!current())return;
    if(this.job||this.attaching||this.choosing||this.clearing||this.applying||this.historyRun)return;this.attaching=true;const startingId=this.named?.id||0;
    try{
      const snapshot=selectionOf(this.v);
      if(this.selection){
        const choices=snapshot?['Use current selection','Remove attachment']:['Remove attachment'];
        const answer=await this.v.window.showQuickPick(choices,{title:'Selection for your next message'});
        if(!answer||this.job||!current()||startingId!==(this.named?.id||0))return;
        if(answer==='Remove attachment'){this.selection=null;this.notice='Attachment removed.';this.post();return;}
      }
      if(!snapshot){this.notice='Select up to 16 KiB of code in a trusted workspace file, then use Attach selection. Hidden files and key files are excluded.';this.post();return;}
      if(this.fileRefs?.summary()){
        const answer=await this.v.window.showWarningMessage('Replace the reviewed files with this editable selection?',{modal:true},'Use selection instead');
        if(answer!=='Use selection instead'||this.job||!current()||startingId!==(this.named?.id||0)||!isCurrent(this.v,snapshot))return;
        this.fileRefs.clear();
      }
      this.selection=snapshot;this.filePlans?.clear();this.notice='This selection will be sent to SleepyAI only if you press Send.';this.error='';this.post();
    }finally{if(current())this.attaching=false;}
  }
  async send(text,expectedId=this.named?.id||0,fileId=undefined){
    this.account();this.syncPrivacy();if(this.historyMode==='locked'||this._disposed)return;
    if(this.job||this.attaching||this.applying||this.choosing||this.clearing||this._disposed)return;
    if(this.historyRun){this.notice='Finish or cancel the local history action before sending.';this.post();return;}
    if(!this.v.workspace.isTrusted){this.error='Trust this workspace before sending a model request.';this.post();return;}
    if(typeof text!=='string'||!text.trim()||text.length>LIMIT||Buffer.byteLength(text)>LIMIT){this.error='Messages must be between 1 byte and 16 KiB.';this.post();return;}
    const fs=this.fileRefs,ref=fileId===undefined?null:fs?.take(fileId);
    if((fileId!==undefined&&!ref)||(fileId===undefined&&!!fs?.summary())){
      this.error='The displayed file attachment changed. Review it before sending; no message was sent.';this.post();return;
    }
    this.error='';this.notice='';this.proposal=null;this.filePlans?.clear();
    // Leading @agent routing (custom agents only): strip the token and
    // frame the agent prompt as data. Unmatched mentions stay literal.
    // Private mode only, like the usage log: session-only/locked chat must
    // not read or write any store.
    let routedText=text,agentContext='';
    if(this.historyMode==='private'){
      try{
        const customs=require('./custom-agents.cjs');
        const hit=customs.parseMention(text,customs.loadAgents(this.c.globalState));
        if(hit&&hit.text){routedText=hit.text;agentContext=customs.agentContext(hit.agent);}
      }catch{/* custom routing is best-effort, never a send blocker */}
    }
    const job={abort:new AbortController(),id:crypto.randomUUID(),epoch:this.historyEpoch,agentContext};this.job=job;this.post();
    const current=()=>this.isPresentation(job.epoch)&&this.job===job;
    try{
      // Preview hook gate (private mode only): onMessage may block the turn
      // before any credential is read or request is made.
      if(this.historyMode==='private'){
        const gate=await this.hookGate('onMessage',{text});
        if(!current())return;
        if(!gate.proceed){
          this.error=gate.reason==='declined'?'Hook approval declined. Nothing was sent.':'Blocked by a preview hook rule. Nothing was sent.';
          return;
        }
      }
      await this.load();if(!current())return;
      if(expectedId!==(this.named?.id||0)){this.error='Conversation changed; your request was not sent.';return;}
      if(this.failedRestore){this.error='Choose an available conversation before sending.';return;}
      if(this.named){
        const prior=this.named,latest=await this.book().call('load',{id:prior.id});if(!current())return;
        this.setThread(latest);
        if(this.named.revision!==prior.revision){
          this.killCore();this.error='This thread changed in another window. Review the latest messages and send again.';return;
        }
        // Reject known local capacity exhaustion *before* reading the key or
        // contacting the provider. Another writer may still race the final save.
        if(latest.capacity && (latest.capacity.recordsRemaining<2 || latest.capacity.bytesRemaining<Buffer.byteLength(text)+1)){
          this.error='Named-thread storage is full. No model request was made. Clear saved messages or use workspace chat.';return;
        }
        job.namedBefore=this.base;job.namedMeta={id:prior.id,revision:prior.revision};job.text=routedText;
      }
      if(ref){
        const still=await fs.recheck(ref,job.abort.signal);if(!current())return;
        if(!still){fs.clear();this.error='An attached file, account or model changed. Review the files again; no message was sent.';return;}
      }
      let credentials;
      try{credentials=await this.account().credentials();}
      catch(e){
        if(!current())return;
        const reasons={signed_out:'Sign in with SleepyAI before sending.',unauthorized:'Reconnect your SleepyAI account before sending.',no_model:'Choose a chat model from your SleepyAI account first.',model_unavailable:'This model is no longer available to your account. Choose another model.',network:'SleepyAI could not be reached. Your chat and sign-in were kept.',unavailable:'SleepyAI is unavailable. Your local conversation is still here.',storage:'VS Code could not access the saved sign-in. Open Account to retry.',changed:'Your account changed. Check the account and model before sending again.'};
        this.error=reasons[e?.code]||'Could not use this SleepyAI account. Open Account to reconnect.';return;
      }
      if(!current())return;
      const {apiKey:key,model}=credentials||{},auth=this.account().snapshot();
      if(auth?.status!=='signedIn'||auth.model!==model||!validModel(model)||typeof key!=='string'||key.length<4||key.length>8192){
        this.error='Choose an available chat model from your signed-in SleepyAI account.';return;
      }
      if(ref&&!fs.matches(ref)){this.error='The account or model changed. Review the files again; nothing was sent.';return;}
      job.authorized=true;
      if(this.selection&&!isCurrent(this.v,this.selection)){
        this.selection=null;this.error='Your selection changed. Reattach the current text before sending.';return;
      }
      const selected=this.selection;const worker=await this.boot();if(!current())return;
      if(ref&&!fs.matches(ref)){this.error='File review changed. Nothing was sent.';return;}
      let beginPayload;
      if(ref?.intent==='proposeEdits'){
        job.fileMode=true;job.receipt=this.plans().prepare(ref);
        if(!job.receipt){this.error='Review these files specifically for edit proposals before sending.';return;}
        beginPayload={text:routedText,edit_files_context:ref.snapshot.text,edit_file_count:ref.snapshot.files.length};
      }else beginPayload=ref?{text:routedText,read_only_context:ref.snapshot.text}:{text:routedText,context:selected?.text||''};
      // Opt-in project memory: read fresh on this send, framed as data by the
      // native core. Disabled or untrusted/remote workspaces inject nothing.
      try{
        const mem=require('./memory.cjs');
        if(mem.memoryEnabled(this.v)){
          const root=mem.trustedRoot(this.v);
          if(root){
            const memory=mem.injectable(await mem.readProjectMemory(root,(this.deps.memory||{})));
            if(memory)beginPayload.memory_context=memory;
          }
        }
      }catch{/* memory is best-effort context, never a send blocker */}
      // Opt-in installed-skill index (names/descriptions only, never bodies):
      // built fresh on this send and framed as data by the native core.
      try{
        const index=await require('./marketplace.cjs').skillIndexForContext(this.v,this.c,this.deps.marketplace||{});
        if(index)beginPayload.skill_context=index;
      }catch{/* skill index is best-effort context, never a send blocker */}
      if(agentContext)beginPayload.agent_context=agentContext;
      const begin=await worker.request('begin',beginPayload);if(!current())return;
      if(ref){
        // Entitlement lookup happens asynchronously and may take seconds. Revalidate
        // again now so a save during that wait does not send even the older snapshot.
        const still=await fs.recheck(ref,job.abort.signal);if(!current())return;
        if(!still){fs.clear();this.killCore();this.error='An attached file or destination changed while preparing the request. Nothing was sent.';return;}
        fs.clear();
      }
      job.turn=begin.turn;if(this.draft===text)this.draft='';this.setState(begin.state);this.selection=null;this.persist();this.appendArchive('user',routedText);this.post();
      if(this.historyMode==='private'){
        const startGate=await this.hookGate('onAgentStart',{text:routedText});
        if(!current())return;
        if(!startGate.proceed){
          this.error=startGate.reason==='declined'?'Hook approval declined. The turn was cancelled before inference.':'Blocked by a preview hook rule. The turn was cancelled before inference.';
          return;
        }
      }
      job.startedAt=Date.now();job.requestChars=begin.messages.reduce((n,m)=>n+(typeof m?.content==='string'?m.content.length:0),0);
      const b=this.deps.bridge||require('./bridge.cjs');
      const inferred=await b.inference(this.deps.bin||b.executable(this.c.extensionPath),
          {base_url:API_BASE,api_key:key,model,messages:begin.messages},job.abort.signal,chunk=>{
            if(!current()||job.fileMode)return; // proposal JSON stays in the worker, not the sidebar or provisional history
            const next=(job.partial||'')+chunk;
            if(Buffer.byteLength(next)<=24*1024){job.partial=next;this.progress(job);}
          });
      const reply=typeof inferred==='string'?inferred:inferred?.text;
      job.usage=typeof inferred==='object'&&inferred?inferred.usage:undefined;
      if(!current())return;
      const result=await worker.request('finish',{turn:begin.turn,text:reply});if(!current())return;
      // The exact native state is the authority for what was stored. For structured
      // edit proposals only a short human summary belongs in every history surface.
      const storedReply=job.fileMode&&typeof result.displayReply==='string'?result.displayReply:reply;
      if(job.fileMode){
        const entries=result?.state?.entries;
        if(typeof storedReply!=='string'||!Array.isArray(entries)||entries.at(-1)?.role!=='assistant'||entries.at(-1).text!==storedReply||
           (result.fileEdits!==undefined&&(typeof result.displayReply!=='string'||!result.displayReply.trim()||Buffer.byteLength(result.displayReply)>512))){
          throw Error('Invalid file proposal result.');
        }
      }
      if(job.namedMeta){
        job.committing=true;const saved=await this.book().call('complete',{...job.namedMeta,user:routedText,assistant:storedReply});job.committing=false;
        if(!current())return;this.setThread(saved);job.namedSaved=true;this.killCore(); // next turn must use the exact committed whole-pair window
      }else{this.setState(result.state);this.persist();this.appendArchive('assistant',storedReply);}
      if(job.fileMode&&result.fileEdits!==undefined){
        if(this.filePlans?.finish(job.receipt,result.fileEdits))this.notice='Edits were proposed, not applied. Compare and approve each file separately.';
        else this.notice='This proposal is no longer available for review. No file was changed.';
      }
      if(selected && isCurrent(this.v,selected) && typeof result.replacement==='string'){
        this.proposal={id:crypto.randomUUID(),selection:selected,text:result.replacement};
      }
      this.notify({subtitle:'Reply ready',message:this.named?('Reply finished in '+this.named.name+'.'):'Reply finished.',kind:'info'});
      this.recordTurnUsage(job,model,reply,text);
      this.captureTurnCheckpoint(job);
      if(this.historyMode==='private')await this.hookGate('onAgentEnd',{text:storedReply});
    }catch(e){
      if(!current())return;
      this.killCore();
      if(job.namedBefore&&!job.namedSaved){
        const id=job.namedMeta.id;job.committing=false;
        try{const latest=await this.book().call('load',{id});if(!current())return;this.setThread(latest);}
        catch{if(!current())return;this.base=job.namedBefore;}
        if(!this.draft)this.draft=text;
        if(e instanceof require('./threads.cjs').ThreadError){
          this.error=e.message+' Check the thread before retrying. The request was not replayed.';return;
        }
      }
      // Do not leak error bodies, prompts, endpoints or credentials from external sources.
      const message=String(e?.message||'');
      this.error=/^(Core rejected this request \([a-z_]+\)\.|Native core stopped\.|The request |The native model transport |The provider |The native core |Invalid provider |The provider reply |The request failed\.)/.test(message)?message.slice(0,160):'SleepyCode could not complete this request. Check your account, available model and platform build.';
    }finally{if(job.receipt)this.filePlans?.release(job.receipt);if(current()){this.job=null;this.rest();this.post(job.namedBefore&&!job.namedSaved?{recoverDraft:this.draft||''}:{});}}
  }
  async apply(id){
    this.syncPrivacy();const epoch=this.historyEpoch,current=()=>this.isPresentation(epoch)&&this.historyMode!=='locked';if(!current())return;const p=this.proposal;if(!p||p.id!==id||this.applying||this.job)return;
    this.applying=true;
    const v=this.v,uid=crypto.randomUUID();
    const before=v.Uri.parse('sleepycode-edit-preview:/'+uid+'/before'),after=v.Uri.parse('sleepycode-edit-preview:/'+uid+'/after');
    try{
      if(!isCurrent(v,p.selection)){this.proposal=null;this.notice='The original document changed; this edit cannot be applied.';return;}
      if(this.historyMode==='private'){
        const filePath=p.selection.doc.uri?.fsPath||p.selection.doc.uri?.path||'';
        const gate=await this.hookGate('onEdit',{path:filePath,text:p.text});
        if(!current()||this.proposal!==p)return;
        if(!gate.proceed){this.proposal=null;this.notice=gate.reason==='declined'?'Hook approval declined. The edit was not applied.':'Blocked by a preview hook rule. The edit was not applied.';return;}
      }
      const closeOwn=()=>{const groups=v.window.tabGroups;if(!groups?.all||typeof groups.close!=='function')return;
        for(const g of groups.all)for(const tab of g.tabs||[]){const i=tab.input;if(i?.original?.toString()===before.toString()&&i?.modified?.toString()===after.toString())Promise.resolve(groups.close(tab,true)).catch(()=>{});}};
      this.closeEditTabs=closeOwn;this.previewTexts.set(before.toString(),p.selection.text);this.previewTexts.set(after.toString(),p.text);
      await v.commands.executeCommand('vscode.diff',before,after,'SleepyCode · selected code ↔ proposed replacement',{preview:true});
      // This consent is deliberately non-modal: users must be able to scroll the diff before choosing.
      if(!current()||this.proposal!==p)return;const yes=await v.window.showInformationMessage('Review the diff. When ready, apply this replacement to the original selection.','Apply edit','Discard');
      if(!current()||this.proposal!==p)return;
      if(yes==='Discard'){this.proposal=null;this.notice='Selection proposal discarded. Nothing was changed.';return;}
      if(yes!=='Apply edit')return;
      if(!isCurrent(v,p.selection)){this.notice='Document changed. No edit was made.';this.proposal=null;return;}
      const ed=await v.window.showTextDocument(p.selection.doc,{preview:false,preserveFocus:false});
      if(!current()||this.proposal!==p||ed.document!==p.selection.doc||!isCurrent(v,p.selection)){this.notice='No edit: the document changed.';this.proposal=null;return;}
      const applied=await ed.edit(builder=>builder.replace(p.selection.range,p.text),{undoStopBefore:true,undoStopAfter:true});
      if(!current())return;this.notice=applied?'Selection updated. Use Undo in the editor to revert it.':'No edit: VS Code rejected the change.';this.proposal=null;
    }finally{if(this.isPresentation(epoch)){this.closeEditTabs?.();this.closeEditTabs=null;}this.previewTexts.delete(before.toString());this.previewTexts.delete(after.toString());if(current())this.applying=false;this.post();}
  }
  resolveWebviewView(view){
    this.armScheduler();
    if(this.view&&this.view!==view){this.foldersWatch?.dispose();this.foldersWatch=undefined;this.historyRun?.abort.abort();this.fileRefs?.clear();this.filePlans?.clear();}
    this.viewsCleanup.forEach(d=>d.dispose());this.viewsCleanup=[];this.view=view;
    const v=this.v,resource=v.Uri.joinPath(this.c.extensionUri,'rewrite','ui');
    view.webview.options={enableScripts:true,localResourceRoots:[resource]};
    const uri=f=>view.webview.asWebviewUri(v.Uri.joinPath(resource,f)).toString();
    view.webview.html=require('../ui/template.cjs').render({scriptUri:uri('panel.js'),styleUri:uri('panel.css'),nonce:crypto.randomBytes(24).toString('hex'),cspSource:view.webview.cspSource});
    const handlers={ready:()=>this.ready(),threads:()=>this.chooseThread(),threadHistory:m=>this.historyAction('choose',m.threadId),draftSnapshot:m=>{
      const p=this.draftCheck;if(!p||p.view!==view||p.nonce!==m.nonce||p.id!==m.threadId)return;
      if(m.hasUnsent===true){p.finish(true);return;}
      if(typeof m.text==='string'&&m.text.length<=LIMIT&&Buffer.byteLength(m.text)<=LIMIT){this.draft=m.text;p.finish(false);}
    },draft:m=>{if(typeof m.text==='string'&&m.text.length<=LIMIT&&Buffer.byteLength(m.text)<=LIMIT)this.draft=m.text;},send:m=>this.send(m.text,m.threadId===undefined?0:m.threadId,m.fileId),cancel:()=>this.cancel(),clear:()=>this.clear(),signIn:()=>this.accountAction('signIn'),cancelSignIn:()=>this.accountAction('cancelSignIn'),reopenSignIn:()=>this.accountAction('reopenSignIn'),selectModel:()=>this.accountAction('selectModel'),account:()=>this.accountAction('account'),attachFiles:()=>this.refs().choose(),prepareFileEdits:()=>this.refs().choose('proposeEdits'),reviewFileEdits:m=>this.filePlans?.review(m.id),attachSelection:()=>this.attach(),apply:m=>this.apply(m.id),clearComposer:()=>this.clearComposer()};
    this.viewsCleanup.push(view.webview.onDidReceiveMessage(m=>{
      if(this.view!==view||!m||!Object.hasOwn(handlers,m.type))return;
      if(this.syncPrivacy()){this.post();if(this.historyMode==='private'){const fresh=this.historyEpoch;this.load().then(()=>{if(this.isPresentation(fresh))this.post();}).catch(()=>{});}}
      const epoch=this.historyEpoch;
      if(!['ready','signIn','cancelSignIn','reopenSignIn','selectModel','account'].includes(m.type)){
        if(this.historyMode==='locked'||view.visible===false||m.historyViewId!==this.historyViewId||
           (m.historyEpoch!==undefined&&m.historyEpoch!==epoch)||m.threadId!==(this.named?.id||0))return;
        if(this.historyMode!=='private'&&['threads','threadHistory'].includes(m.type))return;
      }
      Promise.resolve(handlers[m.type](m)).catch(()=>{if(!this.isPresentation(epoch))return;this.error='This action did not complete.';this.post();});
    }),view.onDidDispose(()=>{if(this.view===view){
      this.foldersWatch?.dispose();this.foldersWatch=undefined;this.historyRun?.abort.abort();this.fileRefs?.clear();this.filePlans?.clear();this.view=null;this.proposal=null;this.selection=null;const listeners=this.viewsCleanup;this.viewsCleanup=[];
      for(const d of listeners)d.dispose();
    }}));
    if(typeof view.onDidChangeVisibility==='function')this.viewsCleanup.push(view.onDidChangeVisibility(()=>{
      if(this.view===view&&view.visible===false){this.foldersWatch?.dispose();this.foldersWatch=undefined;this.historyRun?.abort.abort();this.fileRefs?.clear();this.filePlans?.clear();this.post();}else if(this.view===view){this.watchWorkspace();}
    }));
  }
  dispose(){this._disposed=true;this.privacyAbort.abort();this.foldersWatch?.dispose();this.closeEditTabs?.();this.closeEditTabs=null;this.historyRun?.abort.abort();this.fileRefs?.clear();this.filePlans?.clear();this.dropIndex();this.schedulerInstance?.stop();this.accountInstance?.dispose();this.draftCheck?.finish(true);this.threadBook?.dispose();this.closePeek?.();this.closePeek=null;this.draft='';this.job?.abort.abort();this.job=null;this.killCore();this.proposal=null;this.selection=null;this.previewTexts.clear();this.viewsCleanup.forEach(d=>d.dispose());this.view=null;this.diagnostics?.dispose();}
}
function activate(c) {
  const h=new Controller(c);const reg=(id,fn)=>c.subscriptions.push(vscode.commands.registerCommand(id,fn));
  c.subscriptions.push(h,vscode.window.registerWebviewViewProvider('sleepycoderust.chat',h,{webviewOptions:{retainContextWhenHidden:false}}),
    vscode.workspace.registerTextDocumentContentProvider('sleepycode-edit-preview',{provideTextDocumentContent:u=>h.previewTexts.get(u.toString())||''}));
  for(const id of ['sleepycoderust.openChat','sleepycoderust.focus'])reg(id,()=>vscode.commands.executeCommand('sleepycoderust.chat.focus'));
  reg('sleepycoderust.settings',()=>h.openSettingsWindow());
  reg('sleepycoderust.settingsWindow',()=>h.accountAction('account'));
  for(const action of ['signIn','signOut','selectModel'])reg('sleepycoderust.'+action,()=>h.accountAction(action));
  reg('sleepycoderust.threads',()=>h.chooseThread());reg('sleepycoderust.threadHistory',()=>h.historyAction('choose'));reg('sleepycoderust.openHistory',()=>h.showArchive());reg('sleepycoderust.clearArchive',()=>h.clearArchive());
  reg('sleepycoderust.clear',()=>h.clear());reg('sleepycoderust.newConversation',()=>h.newConversation());reg('sleepycoderust.chat.stop',()=>h.cancel());reg('sleepycoderust.attachSelection',()=>h.attach());reg('sleepycoderust.attachFiles',()=>h.refs().choose());
  for(const action of ['clearComposer','newLine','copyLast','shortcuts'])reg('sleepycoderust.chat.'+action,()=>h.shortcut(action));
  reg('sleepycoderust.prepareFileEdits',()=>h.refs().choose('proposeEdits'));
  reg('sleepycoderust.reviewFileEdits',()=>{const p=h.filePlans?.summary();if(p)return h.filePlans.review(p.id);});
  reg('sleepycoderust.previewLegacyHistory',()=>require('../legacy-import/bridge.cjs').previewLegacy(vscode));
  for(const id of ['sleepycoderust.openLogs','sleepycoderust.copyLogs','sleepycoderust.copyMemoryReport','sleepycoderust.saveHeapSnapshot'])reg(id,()=>h[id.slice('sleepycoderust.'.length)]());
  reg('sleepycoderust.testSystemNotification',()=>h.testSystemNotification());
  reg('sleepycoderust.usage',()=>h.openUsage());
  reg('sleepycoderust.memory',()=>h.openMemoryFile());
  reg('sleepycoderust.updateMemory',()=>h.updateMemoryFile());
  reg('sleepycoderust.index',()=>h.openIndex());
  reg('sleepycoderust.agents',()=>h.openAgents());
  reg('sleepycoderust.worktrees',()=>h.openWorktrees());
  reg('sleepycoderust.tasks',()=>h.openTasks());
  reg('sleepycoderust.scheduler',()=>h.openScheduler());
  reg('sleepycoderust.checkpoints',()=>h.openCheckpoints());
  reg('sleepycoderust.marketplace',()=>h.openMarketplace());
  // No secret reads, file scan, session restore, network, native process or Webview on activation.
}
module.exports={activate,deactivate(){},Controller,selectionOf,isCurrent};
