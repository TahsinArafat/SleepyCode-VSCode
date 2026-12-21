'use strict';
// An attachment receipt can authorize a *request* for suggestions, never a write.
// Only a newly verified diff + one native user approval can change one open editor.
const {randomUUID}=require('node:crypto');
const {sameDestination}=require('./file-controls.cjs');
const LIMIT=16*1024;
const validText=s=>typeof s==='string'&&s.length<=LIMIT&&s.trim().length>0&&Buffer.byteLength(s)<=LIMIT
  &&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f\ufeff]/u.test(s)
  &&(!s.includes('\r\n')||!/(^|[^\r])\n/u.test(s))&&!/\r(?!\n)/u.test(s)&&!/[\ud800-\udfff]/u.test(s);
class FileProposals {
  constructor(h){this.h=h;this.pending=null;this.group=null;}
  clear(){this.pending=null;if(this.group)this.group.abort.abort();this.group=null;}
  destination(){return this.h.fileRefs?.destination();}
  invalidate(){
    const dest=this.destination();
    if((this.pending&&!sameDestination(this.pending.dest,dest))||(this.group&&!sameDestination(this.group.dest,dest)))this.clear();
  }
  prepare(item){
    this.clear();
    if(item?.intent!=='proposeEdits'||!sameDestination(item.dest,this.destination()))return null;
    const targets=require('./attachments.cjs').editTargets(item.snapshot);
    if(!Array.isArray(targets)||targets.length<1||targets.length>3||targets.some((t,i)=>!t||t.index!==i+1||typeof t.name!=='string'))return null;
    this.pending={dest:item.dest,targets,id:randomUUID()};
    return this.pending.id;
  }
  finish(id,edits){
    this.invalidate();
    const p=this.pending;if(!p||id!==p.id)return false;
    this.pending=null;
    if(!Array.isArray(edits)||edits.length<1||edits.length>p.targets.length)return false;
    let bytes=0;const scoped=new Map();
    for(const e of edits){
      if(!e||typeof e!=='object'||Object.keys(e).length!==2||!Object.hasOwn(e,'file')||!Object.hasOwn(e,'replacement')
        ||!Number.isSafeInteger(e.file)||e.file<1||e.file>p.targets.length||scoped.has(e.file)||!validText(e.replacement))return false;
      bytes+=Buffer.byteLength(e.replacement);if(bytes>LIMIT)return false;
      scoped.set(e.file,{target:p.targets[e.file-1],replacement:e.replacement});
    }
    this.group={id:randomUUID(),dest:p.dest,rows:scoped,abort:new AbortController()};
    return true;
  }
  release(id){if(this.pending?.id===id)this.pending=null;}
  summary(){
    this.invalidate();const g=this.group;
    return g?{id:g.id,count:g.rows.size,names:[...g.rows.values()].map(x=>x.target.name)}:null;
  }
  async review(id){
    this.invalidate();const h=this.h,g=this.group;
    if(!g||id!==g.id||h._disposed||h.job||h.choosing||h.clearing||h.attaching||h.applying||h.historyRun)return;
    const epoch=h.historyEpoch;h.applying=true;
    const current=()=>{this.invalidate();return !!(!h._disposed&&!g.abort.signal.aborted&&this.group===g&&h.v.workspace.isTrusted);};
    try{
      let row;
      if(g.rows.size===1)row=g.rows.values().next().value;
      else{
        const choices=[...g.rows.values()].map(p=>({label:p.target.name,description:'Compare this file',index:p.target.index}));
        choices.push({label:'Discard remaining proposals',description:'Keep all remaining originals unchanged',index:0});
        const choice=await h.v.window.showQuickPick(choices,{title:'Review one proposed file edit',placeHolder:'Choose a single file to see its original and proposed text',ignoreFocusOut:true});
        if(!current()||!choice||!choices.includes(choice))return;
        if(choice.index===0){this.clear();h.notice='Remaining proposals discarded. No further files were changed.';return;}
        row=g.rows.get(choice.index);
      }
      if(!row||!current())return;
      const {verifyEditTarget}=require('./attachments.cjs'),{reviewOne}=require('./review-edits.cjs');
      const status=await reviewOne(h.v,row,{signal:g.abort.signal,stillCurrent:current,verifyTarget:()=>current()&&verifyEditTarget(h.v,row.target,{signal:g.abort.signal})});
      if(!current())return;
      if(['applied','discarded','stale','unchanged'].includes(status)){
        g.rows.delete(row.target.index);
        if(!g.rows.size)this.clear();else g.id=randomUUID(); // never repurpose a stale Review button for the next file
      }
      h.notice=({applied:'Applied the reviewed change to this editor buffer. Use Undo in that editor to revert it. SleepyCode did not save the file.',discarded:'Discarded this proposal; the file was not changed.',stale:'This file or its permission changed. Nothing was applied; start a fresh review for that file.',unchanged:'The proposed and original text are the same. Nothing was applied.',cancelled:'Review cancelled. No edit was applied.',autosave:'This review needs Auto Save off for the file and any active dirty editor. SleepyCode did not change your settings or apply the edit.',unavailable:'Could not safely complete this review. No change was confirmed.'})[status]||'No edit was confirmed.';
    }catch{if(current())h.notice='Could not finish that review. No edit was confirmed.';}
    finally{if(epoch===h.historyEpoch)h.applying=false;h.post();}
  }
}
module.exports={FileProposals};
