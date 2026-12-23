'use strict';
const vscode=require('vscode');
const path=require('node:path');
const crypto=require('node:crypto');
const {Store,empty,validated}=require('./store.cjs');
const API_BASE='https://www.sleepyai.org/api/v1';
const LIMIT=16*1024;
const blockedName=/(?:^|[/\\])(?:\.[^/\\]+|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/\\]+)?|[^/\\]*\.(?:pem|p12|pfx|key|jks|kdbx))(?:$|[/\\])/i;
const sameAgent=(a,b)=>!!a&&!!b&&a.view===b.view&&a.epoch===b.epoch&&a.binding===b.binding&&a.model===b.model&&a.threadId===b.threadId&&a.workspace===b.workspace&&a.root===b.root;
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
  supportsWorkspaceAgent(){
    if(this.workspaceToolPlatform===undefined)
      this.workspaceToolPlatform=require('./bridge.cjs').supportsWorkspaceTools(this.c.extensionPath);
    return this.workspaceToolPlatform;
  }
  agentDestination(){
    const a=this.accountInstance,auth=a?.snapshot(),roots=this.v.workspace.workspaceFolders,view=this.view;
    if(this._disposed||this.historyMode==='locked'||!view||view.visible===false||auth?.status!=='signedIn'||!validModel(auth.model)||!Array.isArray(roots)||roots.length!==1||!this.supportsWorkspaceAgent())return null;
    const workspace=this.workspaceKey(),binding=a.binding?.();
    if(!workspace||!binding)return null;
    return {view,epoch:this.historyEpoch,binding,model:auth.model,label:auth.label,threadId:this.named?.id||0,workspace,root:roots[0].uri.toString()};
  }
  agentBlocker(){
    const auth=this.accountInstance?.snapshot();
    if(auth?.status!=='signedIn'||this.historyMode==='locked')return undefined;
    if(!this.supportsWorkspaceAgent())return 'platform';
    if(!validModel(auth.model))return 'selectModel';
    if(!this.workspaceKey()||this.v.workspace.workspaceFolders?.length!==1)return 'singleLocalFolder';
    return undefined;
  }
  clearProfile(){
    const state=this.profileData;this.profileData=null;
    state?.close?.();
  }
  async chooseAgentProfile(){
    this.account();this.syncPrivacy();
    const dest=this.agentDestination();
    if(!sameAgent(this.agentIntent,dest)||this.job||this.choosing||this.historyRun||this.applying||this.attaching||this.clearing||
       this.selection||this.proposal||this.fileRefs?.summary()||this.filePlans?.summary()){this.post();return;}
    this.clearProfile();this.closePeek?.();this.closePeek=null;this.error='';this.notice='';
    const job={id:crypto.randomUUID(),epoch:this.historyEpoch,abort:new AbortController(),agent:dest,profile:true};
    const data={dest,status:null,trace:[]};this.profileData=data;this.job=job;this.post();
    const visible=()=>this.isPresentation(job.epoch)&&!job.abort.signal.aborted&&this.profileData===data&&
      sameAgent(dest,this.agentIntent)&&sameAgent(dest,this.agentDestination());
    const current=()=>visible()&&this.job===job;
    const b=this.deps.bridge||require('./bridge.cjs');
    try{
      const {runSpecialist}=require('./profile-runner.cjs');
      const processPath=()=>this.deps.bin||b.executable(this.c.extensionPath);
      const handle=runSpecialist({v:this.v,parentSignal:job.abort.signal,stillCurrent:current,
        model:dest.model,label:dest.label,workspace:dest.root,
        credentials:()=>this.account().credentials(),
        infer:(body,signal,partial)=>b.agentInference(processPath(),body,signal,partial),
        listLocal:(where,dev,ino,signal)=>b.listLocal(processPath(),where,dev,ino,signal),
        listSearchLocal:(where,parents,limit,signal)=>b.listSearchLocal(processPath(),where,parents,limit,signal),
        readLocal:(where,evidence,signal)=>b.readLocal(processPath(),where,evidence,signal),
        onStatus:status=>{if(current()){data.status=status;this.post();}},
        onReceipt:receipt=>{if(current()&&data.trace.length<4){data.trace.push(receipt);this.post();}},
      });
      const result=await handle.done;
      if(!current())return;
      if(result.status!=='finished'){
        this.clearProfile();
        if(!['cancelled','stopped','changed'].includes(result.status))this.error='The specialist did not finish. Check the selected model or try a shorter task.';
        return;
      }
      const workerSignal=AbortSignal.any([job.abort.signal,this.privacyAbort.signal]);
      const open=this.deps.profileResultPreview||require('./threads.cjs').viewMessage;
      const close=await open(this.v,result.label+'\n\n'+result.text,{signal:workerSignal,stillCurrent:visible});
      if(!current()){close?.();return;}
      data.close=close;data.status={label:data.status?.label,phase:'finished',round:null};
      this.notice='Specialist result opened in a local, read-only editor tab.';
    }catch{
      if(!current())return;
      this.clearProfile();this.error='Could not complete or open the specialist result.';
    }finally{
      if(this.job===job){this.job=null;this.rest();this.post();}
    }
  }
  toggleAgentMode(enabled){
    this.syncPrivacy();
    const dest=this.agentDestination();
    if(typeof enabled!=='boolean'||!dest||this.job||this.choosing||this.historyRun||this.applying||this.attaching||this.clearing){this.post();return;}
    const was=sameAgent(this.agentIntent,dest);
    this.agentIntent=enabled?dest:null;
    if(was!==enabled){
      this.clearProfile();
      this.error='';
      this.notice=enabled?'Agent mode: workspace reads are individually reviewed. One turn can make up to four model requests.':'Chat mode: no workspace tools.';
    }
    this.post();
  }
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
    this.shortcutReceipt=null;this.draftCheck?.finish(true);this.historyRun?.abort.abort();this.historyRun=null;
    this.job?.abort.abort();this.job=null;this.agentIntent=null;this.clearProfile();this.killCore();this.fileRefs?.clear();this.filePlans?.clear();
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
  async chooseThread(createOnly=false){
    if(this._disposed||this.choosing||this.historyRun)return;
    if(!this.accountInstance)await this.account().ready();this.syncPrivacy();const epoch=this.historyEpoch;await this.load();if(!this.isPresentation(epoch)||this.choosing)return;
    if(this.job||this.applying||this.attaching||this.clearing){this.notice='Finish or stop the current operation before switching conversations.';this.post();return;}
    if(this.historyMode!=='private'||!this.space){
      const message='Sign in to SleepyAI in a trusted local workspace to save named conversations.';
      if(createOnly&&this.view)void this.v.window.showInformationMessage?.(message);
      this.historyNotice(message);return false;
    }
    this.choosing=true;
    try{
      const {choose,browse,viewMessage,promptThreadName}=require('./threads.cjs');
      const current=()=>this.isPresentation(epoch),signal=this.privacyAbort.signal;
      if(createOnly){
        const name=await promptThreadName(this.v,{stillCurrent:current,signal});
        // Reuse the normal switch: previous history stays put, and unsent
        // draft/attachments still require separate discard confirmation.
        if(!name||!current())return false;
        return await this.switchThread(-1,name);
      }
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
    this.fileRefs?.clear();this.filePlans?.clear();this.agentIntent=null;this.clearProfile();this.killCore();this.closePeek?.();this.closePeek=null;this.proposal=null;this.selection=null;this.draft='';
    this.rev=(this.rev||0)+1;this.error='';this.notice=id===0?'Switched to workspace chat.':(id===-1?'Started conversation: ':'Switched to local thread: ')+r.thread.name;
    if(id===0){this.named=undefined;this.failedRestore=false;this.setState(r.state);}else this.setThread(r);
    if(!remembered)this.notice+=' The next-start choice could not be saved.';
    this.shortcutReceipt=null;this.nextPost=null;this.partialDue=null;this.post({draftCleared:true,draft:''});return true;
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
  sendOnEnter(){
    return this.v.workspace.getConfiguration?.('sleepycoderust')?.get?.('sendOnEnter',true)!==false;
  }
  showLocalResourceStats(){
    if(this._disposed)return;
    // Workbench extension host is a shared process. Sample on this explicit
    // command only. Never inspect the workspace, read logs, or start a worker.
    const mib=Math.round(process.memoryUsage.rss()/(1024*1024));
    const worker=this.worker&&!this.worker.dead?'running':'not running';
    return this.v.window.showInformationMessage(
      'Shared extension host memory: '+mib+' MiB RSS (all extensions in this host). '+
      'Reusable Rust chat worker: '+worker+'. This does not measure the entire editor or the Rust process.');
  }
  post(extra={}){
    if(this.syncPrivacy())extra={};
    const dest=this.agentDestination();
    if(this.job?.agent&&!this.job.committing&&!sameAgent(this.job.agent,dest)){
      this.cancel('Agent stopped because its workspace, account, model or view changed.');return;
    }
    if(this.agentIntent&&!sameAgent(this.agentIntent,dest))this.agentIntent=null;
    if(this.profileData&&(!this.agentIntent||!sameAgent(this.profileData.dest,dest)))this.clearProfile();
    const toolStatus=this.job?.toolStatus;
    const blocked=this.agentBlocker();
    const profile=this.agentIntent?{profileAvailable:true,...(this.profileData?.status?{profileStatus:this.profileData.status,profileTrace:this.profileData.trace.slice()}:{} )}:{};
    const modes=dest?{agentAvailable:true,agentMode:!!this.agentIntent,...profile,...(toolStatus?{toolStatus}:{})}:
      blocked?{agentUnavailable:blocked}:{};
    this.fileRefs?.invalidate();this.filePlans?.invalidate();
    if(!this.view||this._disposed)return;
    if(this.posting){this.nextPost={...(this.nextPost||{}),...extra};return;}
    const ticket={};this.posting=ticket;
    const state={type:'state',fileProposal:this.filePlans?.summary()||null,fileContext:this.fileRefs?.summary()||null,auth:this.accountInstance?.snapshot()||{status:'signedOut',method:'account'},...this.base,threadId:this.named?.id||0,threadName:this.named?.name||'',busy:!!this.job,...modes,...(this.historyRun?{historyBusy:true}:{}),draftContext:this.selection?.label||'',canApply:!!this.proposal,
      streamId:this.job?.id||'',partial:this.job?.partial||'',proposalId:this.proposal?.id||'',notice:this.notice||'',error:this.error||'',...extra,sendOnEnter:this.sendOnEnter(),historyViewId:this.historyViewId,historyEpoch:this.historyEpoch,historyMode:this.historyMode};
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
  persist(){if(this.named||this.historyMode!=='private')return;const epoch=this.historyEpoch;this.rev=(this.rev||0)+1;this.store.save(this.base).catch(()=>{if(this.isPresentation(epoch)){this.notice='Chat works, but local history could not be saved.';this.post();}});}
  setState(s){const data=validated(s);if(!data)throw new Error('Invalid state from the native core.');this.base=data;}
  cancel(notice='Stopped.'){
    if(this.historyRun&&!this.job){this.historyRun.abort.abort();this.notice='Local history action stopped.';this.post();return;}
    if(this.job?.committing){this.notice='Saving the finished reply to this thread.';this.post();return;}
    const job=this.job;if(job){job.abort.abort();this.job=null;}
    if(job?.profile){
      this.clearProfile();this.notice=notice;this.error='';this.rest();this.post();return;
    }
    this.filePlans?.clear();
    const previous=job?.namedBefore||job?.agentBefore;
    if(previous){this.base=previous;if(!this.draft)this.draft=job.text;}
    this.killCore();this.proposal=null;this.notice=notice;this.error='';
    this.post(previous?{recoverDraft:this.draft||'',...(job.agent?{recoverAgentDraft:true}:{})}:{});
  }
  shortcutReady(){
    return !this._disposed&&!!this.view&&this.view.visible!==false&&this.historyMode!=='locked'&&
      !this.job&&!this.choosing&&!this.historyRun&&!this.applying&&!this.attaching&&!this.clearing;
  }
  chatShortcut(action){
    if(this.syncPrivacy()){this.post();return;}
    if(!this.shortcutReady())return;
    if(action==='shortcuts'){
      const mod=process.platform==='darwin'?'Cmd':'Ctrl';
      return this.v.window.showInformationMessage?.(
        'SleepyCode chat shortcuts: '+mod+'+. to stop, '+mod+'+K to clear the draft and staged attachments, '+
        mod+'+Shift+Enter for a new line, '+mod+'+Shift+C to copy the last completed reply.');
    }
    if(!['clearComposer','newLine','copyLast'].includes(action))return;
    const threadId=this.named?.id||0,view=this.view,historyEpoch=this.historyEpoch,historyViewId=this.historyViewId;
    const assistant=action==='copyLast'?this.base.entries.at(-1):undefined;
    if(action==='copyLast'&&(!assistant||assistant.role!=='assistant'))return;
    const nonce=action==='newLine'?undefined:crypto.randomUUID();
    // Only a recent native shortcut can trigger clipboard writes or dropping
    // a reviewed attachment. The webview returns no reply text or file data.
    const receipt=nonce?{action,threadId,view,historyEpoch,historyViewId,nonce,assistant,
      selection:this.selection,item:this.fileRefs?.item,expires:Date.now()+2000}:null;
    this.shortcutReceipt=receipt;
    return Promise.resolve(view.webview.postMessage({type:'chatShortcut',action,threadId,historyEpoch,historyViewId,...(nonce?{nonce}:{})}))
      .then(ok=>{if(!ok&&this.shortcutReceipt===receipt)this.shortcutReceipt=null;},
        ()=>{if(this.shortcutReceipt===receipt)this.shortcutReceipt=null;});
  }
  async finishChatShortcut(m){
    const r=this.shortcutReceipt;
    if(!r||r.nonce!==m.nonce||Object.keys(m).length!==5)return;
    this.shortcutReceipt=null;
    if(!this.isPresentation(r.historyEpoch)||!this.shortcutReady()||this.view!==r.view||Date.now()>r.expires||
       m.historyEpoch!==r.historyEpoch||m.historyViewId!==r.historyViewId||m.threadId!==r.threadId||
       r.threadId!==(this.named?.id||0))return;
    if(r.action==='clearComposer'){
      // A new approval obtained after the key press is not part of this draft.
      if(this.selection===r.selection)this.selection=null;
      if(this.fileRefs?.item===r.item)this.fileRefs?.clear();
      this.notice='Draft cleared. Completed messages and pending edit reviews are kept.';
      this.post();return;
    }
    const clipboard=this.v.env?.clipboard;
    if(r.action!=='copyLast'||this.base.entries.at(-1)!==r.assistant||typeof clipboard?.writeText!=='function')return;
    await clipboard.writeText(r.assistant.text);
    if(this.isPresentation(r.historyEpoch)&&this.view===r.view&&r.threadId===(this.named?.id||0)){
      this.notice='Copied the last completed reply.';this.post();
    }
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
  async send(text,expectedId=this.named?.id||0,fileId=undefined,expectedAgent=undefined){
    this.account();this.syncPrivacy();if(this.historyMode==='locked'||this._disposed)return;
    if(this.job||this.attaching||this.applying||this.choosing||this.clearing||this._disposed)return;
    if(this.historyRun){this.notice='Finish or cancel the local history action before sending.';this.post();return;}
    if(!this.v.workspace.isTrusted){this.error='Trust this workspace before sending a model request.';this.post();return;}
    if(typeof text!=='string'||!text.trim()||text.length>LIMIT||Buffer.byteLength(text)>LIMIT){this.error='Messages must be between 1 byte and 16 KiB.';this.post();return;}
    const dest=this.agentDestination(),agent=sameAgent(this.agentIntent,dest)?dest:null;
    if((expectedAgent!==undefined&&typeof expectedAgent!=='boolean')||(agent?expectedAgent!==true:expectedAgent===true)){
      this.error='The chat mode changed. Review the selected mode before sending; no request was sent.';this.post();return;
    }
    const fs=this.fileRefs,ref=fileId===undefined?null:fs?.take(fileId);
    if(agent&&(fileId!==undefined||this.selection||fs?.summary())){
      this.error='Use Chat mode with manual attachments, or remove them before starting Agent mode. No request was sent.';this.post();return;
    }
    if((fileId!==undefined&&!ref)||(fileId===undefined&&!!fs?.summary())){
      this.error='The displayed file attachment changed. Review it before sending; no message was sent.';this.post();return;
    }
    this.clearProfile();this.error='';this.notice='';this.proposal=null;this.filePlans?.clear();
    const job={abort:new AbortController(),id:crypto.randomUUID(),epoch:this.historyEpoch,agent,text};this.job=job;this.post();
    const current=()=>this.isPresentation(job.epoch)&&this.job===job;
    try{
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
        job.namedBefore=this.base;job.namedMeta={id:prior.id,revision:prior.revision};job.text=text;
      }
      if(agent)job.agentBefore=this.base;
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
      if(agent&&!sameAgent(agent,this.agentDestination()))throw Error('The request stopped because the workspace, account or model changed.');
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
        beginPayload={text,edit_files_context:ref.snapshot.text,edit_file_count:ref.snapshot.files.length};
      }else beginPayload=ref?{text,read_only_context:ref.snapshot.text}:{text,context:selected?.text||''};
      const begin=await worker.request('begin',beginPayload);if(!current())return;
      if(ref){
        // Entitlement lookup happens asynchronously and may take seconds. Revalidate
        // again now so a save during that wait does not send even the older snapshot.
        const still=await fs.recheck(ref,job.abort.signal);if(!current())return;
        if(!still){fs.clear();this.killCore();this.error='An attached file or destination changed while preparing the request. Nothing was sent.';return;}
        fs.clear();
      }
      job.turn=begin.turn;if(this.draft===text)this.draft='';this.setState(begin.state);this.selection=null;
      if(!agent){this.persist();this.appendArchive('user',text);}
      this.post();
      const b=this.deps.bridge||require('./bridge.cjs'),bin=this.deps.bin||b.executable(this.c.extensionPath);
      const request={base_url:API_BASE,api_key:key,model,messages:begin.messages};
      const delta=chunk=>{
        if(!current()||job.fileMode||typeof chunk!=='string')return;
        const next=(job.partial||'')+chunk;
        if(Buffer.byteLength(next)<=24*1024){job.partial=next;this.progress(job);}
      };
      let reply;
      if(agent){
        const agentCurrent=()=>current()&&sameAgent(agent,this.agentDestination());
        if(!agentCurrent())throw Error('The request stopped because the workspace, account or model changed.');
        reply=await require('./agent-turn.cjs').agentTurn({v:this.v,abort:job.abort.signal,stillCurrent:agentCurrent,
          onStatus:(phase,label)=>{if(agentCurrent()){job.partial='';job.toolStatus=phase?{phase,label}:undefined;this.post();}},
          onDelta:delta,model,label:agent.label,workspace:agent.root,
          infer:(steps,signal,onPartial)=>b.agentInference(bin,{request,steps},signal,onPartial),
          listLocal:(where,dev,ino,signal)=>b.listLocal(bin,where,dev,ino,signal),
          listSearchLocal:(where,parents,limit,signal)=>b.listSearchLocal(bin,where,parents,limit,signal),
          readLocal:(where,evidence,signal)=>b.readLocal(bin,where,evidence,signal)});
        if(!agentCurrent())throw Error('The request stopped because the workspace, account or model changed.');
      }else reply=await b.inference(bin,request,job.abort.signal,delta);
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
        job.committing=true;const saved=await this.book().call('complete',{...job.namedMeta,user:text,assistant:storedReply});job.committing=false;
        if(!current())return;this.setThread(saved);job.namedSaved=true;this.killCore(); // next turn must use the exact committed whole-pair window
      }else{this.setState(result.state);this.persist();if(agent)this.appendArchive('user',text);this.appendArchive('assistant',storedReply);}
      if(job.fileMode&&result.fileEdits!==undefined){
        if(this.filePlans?.finish(job.receipt,result.fileEdits))this.notice='Edits were proposed, not applied. Compare and approve each file separately.';
        else this.notice='This proposal is no longer available for review. No file was changed.';
      }
      if(selected && isCurrent(this.v,selected) && typeof result.replacement==='string'){
        this.proposal={id:crypto.randomUUID(),selection:selected,text:result.replacement};
      }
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
      if(job.agentBefore&&!job.namedBefore){this.base=job.agentBefore;if(!this.draft)this.draft=text;}
      // Do not leak error bodies, prompts, endpoints or credentials from external sources.
      const message=String(e?.message||'');
      this.error=/^(Core rejected this request \([a-z_]+\)\.|Native core stopped\.|The request |The native model transport |The provider |The native core |Invalid provider |The provider reply |The request failed\.)/.test(message)?message.slice(0,160):'SleepyCode could not complete this request. Check your account, available model and platform build.';
    }finally{if(job.receipt)this.filePlans?.release(job.receipt);if(current()){
      this.job=null;this.rest();const recover=job.namedBefore&&!job.namedSaved||job.agentBefore&&!!this.error;
      this.post(recover?{recoverDraft:this.draft||'',...(job.agent?{recoverAgentDraft:true}:{})}:{});
    }}
  }
  async apply(id){
    this.syncPrivacy();const epoch=this.historyEpoch,current=()=>this.isPresentation(epoch)&&this.historyMode!=='locked';if(!current())return;const p=this.proposal;if(!p||p.id!==id||this.applying||this.job)return;
    this.applying=true;
    const v=this.v,uid=crypto.randomUUID();
    const before=v.Uri.parse('sleepycode-edit-preview:/'+uid+'/before'),after=v.Uri.parse('sleepycode-edit-preview:/'+uid+'/after');
    try{
      if(!isCurrent(v,p.selection)){this.proposal=null;this.notice='The original document changed; this edit cannot be applied.';return;}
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
    if(this.view&&this.view!==view){if(this.job?.agent)this.cancel('Agent stopped when its view changed.');this.agentIntent=null;this.clearProfile();this.foldersWatch?.dispose();this.foldersWatch=undefined;this.historyRun?.abort.abort();this.fileRefs?.clear();this.filePlans?.clear();}
    this.viewsCleanup.forEach(d=>d.dispose());this.viewsCleanup=[];this.shortcutReceipt=null;this.view=view;
    const v=this.v,resource=v.Uri.joinPath(this.c.extensionUri,'rewrite','ui');
    view.webview.options={enableScripts:true,localResourceRoots:[resource]};
    const uri=f=>view.webview.asWebviewUri(v.Uri.joinPath(resource,f)).toString();
    view.webview.html=require('../ui/template.cjs').render({scriptUri:uri('panel.js'),styleUri:uri('panel.css'),nonce:crypto.randomBytes(24).toString('hex'),cspSource:view.webview.cspSource});
    const handlers={ready:()=>this.ready(),threads:()=>this.chooseThread(),threadHistory:m=>this.historyAction('choose',m.threadId),draftSnapshot:m=>{
      const p=this.draftCheck;if(!p||p.view!==view||p.nonce!==m.nonce||p.id!==m.threadId)return;
      if(m.hasUnsent===true){p.finish(true);return;}
      if(typeof m.text==='string'&&m.text.length<=LIMIT&&Buffer.byteLength(m.text)<=LIMIT){this.draft=m.text;p.finish(false);}
    },chatShortcutAck:m=>this.finishChatShortcut(m),draft:m=>{if(typeof m.text==='string'&&m.text.length<=LIMIT&&Buffer.byteLength(m.text)<=LIMIT)this.draft=m.text;},toggleAgentMode:m=>this.toggleAgentMode(m.enabled),chooseAgentProfile:m=>{if(Object.keys(m).length===4)return this.chooseAgentProfile();},send:m=>this.send(m.text,m.threadId===undefined?0:m.threadId,m.fileId,m.agentMode),cancel:()=>this.cancel(),clear:()=>this.clear(),signIn:()=>this.accountAction('signIn'),cancelSignIn:()=>this.accountAction('cancelSignIn'),reopenSignIn:()=>this.accountAction('reopenSignIn'),selectModel:()=>this.accountAction('selectModel'),account:()=>this.accountAction('account'),attachFiles:()=>this.refs().choose(),prepareFileEdits:()=>this.refs().choose('proposeEdits'),reviewFileEdits:m=>this.filePlans?.review(m.id),attachSelection:()=>this.attach(),apply:m=>this.apply(m.id)};
    this.viewsCleanup.push(view.webview.onDidReceiveMessage(m=>{
      if(this.view!==view||!m||!Object.hasOwn(handlers,m.type))return;
      if(this.syncPrivacy()){this.post();if(this.historyMode==='private'){const fresh=this.historyEpoch;this.load().then(()=>{if(this.isPresentation(fresh))this.post();}).catch(()=>{});}}
      const epoch=this.historyEpoch;
      if((m.type==='chooseAgentProfile'||m.type==='toggleAgentMode'||(m.type==='send'&&Object.hasOwn(m,'agentMode')))&&m.historyEpoch!==epoch)return;
      if(!['ready','signIn','cancelSignIn','reopenSignIn','selectModel','account'].includes(m.type)){
        if(this.historyMode==='locked'||view.visible===false||m.historyViewId!==this.historyViewId||
           (m.historyEpoch!==undefined&&m.historyEpoch!==epoch)||m.threadId!==(this.named?.id||0))return;
        if(this.historyMode!=='private'&&['threads','threadHistory'].includes(m.type))return;
      }
      Promise.resolve(handlers[m.type](m)).catch(()=>{if(!this.isPresentation(epoch))return;this.error='This action did not complete.';this.post();});
    }),view.onDidDispose(()=>{if(this.view===view){
      if(this.job?.agent)this.cancel('Agent stopped when its view closed.');this.agentIntent=null;this.clearProfile();
      this.foldersWatch?.dispose();this.foldersWatch=undefined;this.historyRun?.abort.abort();this.fileRefs?.clear();this.filePlans?.clear();this.shortcutReceipt=null;this.view=null;this.proposal=null;this.selection=null;const listeners=this.viewsCleanup;this.viewsCleanup=[];
      for(const d of listeners)d.dispose();
    }}));
    // Granting trust updates the current panel without forwarding an action.
    // The new scope gets a fresh epoch; no click made in Restricted Mode replays.
    if(typeof v.workspace.onDidGrantWorkspaceTrust==='function')this.viewsCleanup.push(v.workspace.onDidGrantWorkspaceTrust(()=>{
      if(this._disposed||this.view!==view||view.visible===false)return;
      this.syncPrivacy();this.post();
      const epoch=this.historyEpoch;
      if(this.historyMode==='private')void this.load().then(()=>{if(this.view===view&&this.isPresentation(epoch))this.post();}).catch(()=>{});
    }));
    if(typeof v.workspace.onDidChangeConfiguration==='function')this.viewsCleanup.push(v.workspace.onDidChangeConfiguration(e=>{
      if(!this._disposed&&this.view===view&&view.visible!==false&&e.affectsConfiguration('sleepycoderust.sendOnEnter'))this.post();
    }));
    if(typeof view.onDidChangeVisibility==='function')this.viewsCleanup.push(view.onDidChangeVisibility(()=>{
      if(this.view===view&&view.visible===false){this.shortcutReceipt=null;if(this.job?.agent)this.cancel('Agent stopped when its view was hidden.');this.agentIntent=null;this.clearProfile();this.foldersWatch?.dispose();this.foldersWatch=undefined;this.historyRun?.abort.abort();this.fileRefs?.clear();this.filePlans?.clear();this.post();}else if(this.view===view){this.watchWorkspace();this.post();}
    }));
  }
  dispose(){this._disposed=true;this.shortcutReceipt=null;this.privacyAbort.abort();this.foldersWatch?.dispose();this.closeEditTabs?.();this.closeEditTabs=null;this.historyRun?.abort.abort();this.fileRefs?.clear();this.filePlans?.clear();this.accountInstance?.dispose();this.draftCheck?.finish(true);this.threadBook?.dispose();this.closePeek?.();this.closePeek=null;this.draft='';this.job?.abort.abort();this.job=null;this.agentIntent=null;this.clearProfile();this.killCore();this.proposal=null;this.selection=null;this.previewTexts.clear();this.viewsCleanup.forEach(d=>d.dispose());this.view=null;}
}
function activate(c) {
  const h=new Controller(c);const reg=(id,fn)=>c.subscriptions.push(vscode.commands.registerCommand(id,fn));
  c.subscriptions.push(h,vscode.window.registerWebviewViewProvider('sleepycoderust.chat',h,{webviewOptions:{retainContextWhenHidden:false}}),
    vscode.workspace.registerTextDocumentContentProvider('sleepycode-edit-preview',{provideTextDocumentContent:u=>h.previewTexts.get(u.toString())||''}));
  for(const id of ['sleepycoderust.openChat','sleepycoderust.focus'])reg(id,()=>vscode.commands.executeCommand('sleepycoderust.chat.focus'));
  reg('sleepycoderust.settings',()=>h.accountAction('account'));
  reg('sleepycoderust.settingsWindow',()=>vscode.commands.executeCommand('workbench.action.openSettings','@ext:TahsinArafat.sleepycode-rust-preview'));
  reg('sleepycoderust.localResourceStats',()=>h.showLocalResourceStats());
  for(const action of ['signIn','signOut','selectModel'])reg('sleepycoderust.'+action,()=>h.accountAction(action));
  reg('sleepycoderust.threads',()=>h.chooseThread());reg('sleepycoderust.threadHistory',()=>h.historyAction('choose'));reg('sleepycoderust.openHistory',()=>h.showArchive());reg('sleepycoderust.clearArchive',()=>h.clearArchive());
  reg('sleepycoderust.newConversation',async()=>{if(await h.chooseThread(true))await vscode.commands.executeCommand('sleepycoderust.chat.focus');});
  reg('sleepycoderust.clear',()=>h.clear());reg('sleepycoderust.chat.stop',()=>{if(h.job||h.historyRun)h.cancel();});
  for(const action of ['clearComposer','newLine','copyLast','shortcuts'])reg('sleepycoderust.chat.'+action,()=>h.chatShortcut(action));
  reg('sleepycoderust.attachSelection',()=>h.attach());reg('sleepycoderust.attachFiles',()=>h.refs().choose());
  reg('sleepycoderust.prepareFileEdits',()=>h.refs().choose('proposeEdits'));
  reg('sleepycoderust.reviewFileEdits',()=>{const p=h.filePlans?.summary();if(p)return h.filePlans.review(p.id);});
  reg('sleepycoderust.previewLegacyHistory',()=>require('../legacy-import/bridge.cjs').previewLegacy(vscode));
  // No secret reads, file scan, session restore, network, native process or Webview on activation.
}
module.exports={activate,deactivate(){},Controller,selectionOf,isCurrent};
