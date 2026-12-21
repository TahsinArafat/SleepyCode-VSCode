'use strict';
// The picker receives no paths from a webview. Holding a reference grants reading
// ONLY in this live controller, once, for a particular signed-in account/model.
// A separate fresh explicit review may request proposals, but never authorizes writes.
const {randomUUID}=require('node:crypto');
const MAX=16*1024;
const same=(a,b)=>!!a&&!!b&&a.binding===b.binding&&a.presentation===b.presentation&&a.model===b.model&&a.threadId===b.threadId;
class FileControls {
  constructor(h){this.h=h;this.item=null;this.operation=null;this.epoch=0;}
  destination(){
    const h=this.h,a=h.accountInstance,s=a?.snapshot();
    if(h._disposed||!h.v.workspace.isTrusted||s?.status!=='signedIn'||typeof s.model!=='string'||!s.model)return;
    const binding=a.binding?.();
    if(!binding)return;
    return{binding,presentation:h.historyViewId,model:s.model,label:s.label,threadId:h.named?.id||0};
  }
  invalidate(){
    const d=this.destination();
    if(this.item&&!same(this.item.dest,d))this.drop();
    if(this.operation&&!same(this.operation.dest,d))this.operation.abort.abort();
  }
  summary(){this.invalidate();const i=this.item;if(!i)return null;
    return{id:i.id,intent:i.intent,count:i.snapshot.files.length,bytes:Buffer.byteLength(i.snapshot.text),names:i.snapshot.files.map(f=>f.name)};
  }
  take(id){this.invalidate();return typeof id==='string'&&this.item?.id===id?this.item:null;}
  matches(i){this.invalidate();return !!i&&i===this.item;}
  drop(){this.item?.abort.abort();this.item=null;}
  clear(){this.epoch++;if(this.operation)this.operation.abort.abort();this.drop();}
  async choose(intent='read'){
    if(intent!=='read'&&intent!=='proposeEdits')return;
    const h=this.h;h.syncPrivacy?.();if(h.job||h.choosing||h.attaching||h.applying||h.clearing||h.historyRun||h._disposed)return;
    const epoch=this.epoch,initialView=h.view,initialThread=h.named?.id||0;h.attaching=true;
    const presentation=h.historyEpoch;let op;
    try{
      await h.load();await h.account().ready();
      if(h._disposed||h.job||this.epoch!==epoch||h.view!==initialView||initialView?.visible===false||initialThread!==(h.named?.id||0))return;
      if(h.failedRestore){h.notice='Choose an available local conversation before attaching files.';return;}
      if(!h.v.workspace.isTrusted){h.notice='Trust the workspace before attaching files.';return;}
      if(!h.v.workspace.workspaceFolders?.length){h.notice='Open a local workspace before choosing files.';return;}
      const dest=this.destination(),view=h.view;
      if(!dest){h.notice='Sign in and choose a SleepyAI model before attaching files.';return;}
      this.invalidate();const api=require('./attachments.cjs');
      op={dest,abort:new AbortController()};this.operation=op;
      const valid=()=>!op.abort.signal.aborted&&this.operation===op&&h.view===view&&(!view||view.visible!==false)&&!h.job&&same(this.destination(),dest);
      let review=false;
      if(this.item&&intent==='read'){
        const editable=this.item.intent==='proposeEdits';
        const items=editable?['Choose different files for proposals','Replace with read-only files','Remove attached files']:['Review attached files','Replace attached files','Remove attached files'];
        const answer=await h.v.window.showQuickPick(items,{title:editable?'Files chosen for edit proposals':'Read-only workspace files',placeHolder:'Change the file context for your next message'});
        if(!answer||!valid())return;
        if(answer==='Remove attached files'){this.drop();h.notice='File attachments removed.';return;}
        if(answer==='Review attached files'&&!editable)review=true;
        else if(answer==='Choose different files for proposals'&&editable)intent='proposeEdits';
        else if(answer!=='Replace attached files'&&answer!=='Replace with read-only files')return;
      }
      let snapshot=review?this.item?.snapshot:await api.pickFiles(h.v,{signal:op.abort.signal});
      if(!snapshot||!valid())return;
      if(typeof snapshot.text!=='string'||!snapshot.text||Buffer.byteLength(snapshot.text)>MAX||!Array.isArray(snapshot.files)||snapshot.files.length<1||snapshot.files.length>3)throw Error('invalid snapshot');
      if(h.selection){
        const res=await h.v.window.showWarningMessage(intent==='proposeEdits'?'Choose files for edit proposals instead of the current selection? Nothing is sent or changed yet.':'Replace the editable selected-code attachment with read-only files? Nothing is sent yet.',{modal:true},'Review files instead');
        if(res!=='Review files instead'||!valid())return;
      }
      const approved=await api.reviewFiles(h.v,snapshot,{model:dest.model,label:dest.label,signal:op.abort.signal,...(intent==='proposeEdits'?{intent:'propose-edits'}:{})});
      if(!approved||!valid())return;
      const checked=await api.recheckFiles(h.v,snapshot,{signal:op.abort.signal});
      if(!valid())return;
      if(!checked){if(review)this.drop();h.error='The selected files changed or cannot be shared. Choose and review the current version; no files were sent.';return;}
      if(intent==='proposeEdits'&&!api.editTargets(snapshot)){h.error='No edit-proposal review was confirmed. Nothing was sent.';return;}
      this.drop();this.item={id:randomUUID(),snapshot,dest,intent,abort:new AbortController()};h.filePlans?.clear();h.selection=null;h.proposal=null;h.error='';
      h.notice=intent==='proposeEdits'?'Your next Send may request edits to the chosen files. Each proposed edit has its own diff and approval. Nothing has been sent or changed.':'Reviewed files are ready for your next message to SleepyAI. Nothing has been sent.';
    }catch(e){
      if(!h._disposed&&!op?.abort.signal.aborted){
        const api=require('./attachments.cjs');h.error=e instanceof api.AttachmentError?e.message:'The file attachment could not be prepared. No files were sent.';
      }
    }finally{if(this.operation===op)this.operation=null;if(h.historyEpoch===presentation)h.attaching=false;h.post();}
  }
  async recheck(i,signal){
    if(signal?.aborted||!this.matches(i))return false;
    const both=signal?AbortSignal.any([signal,i.abort.signal]):i.abort.signal;
    try{return await require('./attachments.cjs').recheckFiles(this.h.v,i.snapshot,{signal:both})&&!both.aborted&&this.matches(i);}
    catch{return false;}
  }
}
module.exports={FileControls,sameDestination:same};
