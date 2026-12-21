'use strict';
// An explicit, workspace-local reader for one pinned named thread. Searches ask
// the native store for bounded excerpts; complete text is read only after choosing
// a result. Neither the raw query nor a result is sent to the model or logged.
const QUERY_BYTES=128,EXCERPT_BYTES=256,MAX_HITS=8,MAX_EXAMINED=64,MAX_RECORDS=8192;
const MAX_PAGES=Math.ceil(MAX_RECORDS/MAX_HITS),MAX_QUERIES=16;
const MAX_DISPLAY=120;
const INTERRUPTED=Symbol('cancelled');
const CONTROL=/[\u0000-\u001f\u007f-\u009f]/u;
const SURROGATE=/[\ud800-\udfff]/u;
const UI_FORMAT=/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu;
const positive=n=>Number.isSafeInteger(n)&&n>0;
const status=s=>({status:s});
const bounded=(s,n)=>typeof s==='string'&&s.length<=n&&Buffer.byteLength(s)<=n&&!SURROGATE.test(s);

function threadMeta(t) {
  return !!t&&positive(t.id)&&positive(t.revision)&&
    Number.isSafeInteger(t.count)&&t.count>=0&&t.count<=MAX_RECORDS&&t.count%2===0&&
    bounded(t.name,128)&&t.name.length>0&&t.name===t.name.trim()&&[...t.name].length<=64&&!CONTROL.test(t.name);
}
function responseState(response,pin) {
  const t=response?.thread;
  if(response?.ok===false||!threadMeta(t)||t.id!==pin.id)return 'unavailable';
  if(t.revision!==pin.revision)return 'changed';
  return t.name===pin.name&&t.count===pin.count?null:'unavailable';
}
function validQuery(q) {
  return bounded(q,QUERY_BYTES)&&q.length>0&&!CONTROL.test(q)&&!/[\u2028\u2029]/u.test(q);
}
function validateInput(q) {
  return validQuery(q)?undefined:'Enter 1–128 bytes of literal, single-line text.';
}
function plain(s,n=MAX_DISPLAY) {
  const units=[...s.replace(UI_FORMAT,' ').replace(/\s+/gu,' ').trim().replace(/\$\(/g,'＄(')];
  if(units.length<=n)return units.join('');
  return units.slice(0,n-1).join('')+'…';
}
function roleOk(role,seq) {
  return role===(seq%2===1?'user':'assistant');
}

function validPage(p,pin,prior,scanned) {
  const {hits,before,examined}=p;
  if(!Array.isArray(hits)||hits.length>MAX_HITS||
     !Number.isSafeInteger(examined)||examined<0||examined>MAX_EXAMINED||hits.length>examined||
     scanned+examined>pin.count)return false;
  const remaining=pin.count-scanned-examined;
  // before is exclusive on the next request and names the last scanned sequence
  // on this request. Thread records are contiguous within the pinned revision.
  if(before===null){
    if(remaining!==0)return false;
  }else if(!positive(before)||before<=remaining||examined===0||remaining===0||
           (prior!==undefined&&prior-before!==examined)||!positive(before+examined)){
    return false;
  }
  if(prior!==undefined&&!positive(prior-examined))return false;
  const high=prior??(before===null?undefined:before+examined);
  const low=high===undefined?undefined:high-examined;
  let previous=high,first;
  for(const h of hits){
    if(!h||!positive(h.seq)||(previous!==undefined&&h.seq>=previous)||(low!==undefined&&h.seq<low)||
       !roleOk(h.role,h.seq)||!bounded(h.excerpt,EXCERPT_BYTES)||!h.excerpt.length)return false;
    if(first===undefined)first=h.seq;
    if(first-h.seq>=examined)return false;
    previous=h.seq;
  }
  return true;
}
function validEntry(e,hit) {
  const cap=hit.role==='user'?16*1024:24*1024;
  return !!e&&e.seq===hit.seq&&e.role===hit.role&&bounded(e.text,cap)&&!!e.text.trim();
}

// Do not leave one unresolved race listener per page. Each UI or native read
// owns one listener, which is removed even if the adapter throws. A queued read
// can finish after cancellation but cannot reenter this search or open a preview.
function waiting(signal,fn,onAbort) {
  if(!signal)return Promise.resolve().then(fn);
  if(signal.aborted){onAbort?.();return Promise.resolve(INTERRUPTED);}
  return new Promise((resolve,reject)=>{
    let done=false;
    const finish=(f,x)=>{if(done)return;done=true;signal.removeEventListener('abort',abort);f(x);};
    const abort=()=>{try{onAbort?.();}catch{}finish(resolve,INTERRUPTED);};
    signal.addEventListener('abort',abort,{once:true});
    try{Promise.resolve(fn()).then(x=>finish(resolve,x),e=>finish(reject,e));}
    catch(e){finish(reject,e);}
  });
}

async function searchThread(v,book,thread,options) {
  const {signal,stillCurrent,preview}=options??{};
  if(signal?.aborted)return status('cancelled');
  if(!threadMeta(thread)||typeof stillCurrent!=='function'||typeof preview!=='function'||
     typeof book?.call!=='function')return status('unavailable');
  const pin={id:thread.id,revision:thread.revision,name:thread.name,count:thread.count};
  const guard=()=>{
    if(signal?.aborted)return 'cancelled';
    try{return stillCurrent()===true?null:'changed';}catch{return 'changed';}
  };
  const title='Search local thread: '+(plain(pin.name)||'Untitled thread');
  let tokens,totalPages=0;
  const run=fn=>waiting(signal,()=>{
    if(guard())return INTERRUPTED;
    return fn();
  },()=>tokens?.cancel());
  try{
    let stopped=guard();if(stopped)return status(stopped);
    if(typeof v.CancellationTokenSource==='function')tokens=new v.CancellationTokenSource();
    for(let queryNumber=0;queryNumber<MAX_QUERIES&&totalPages<MAX_PAGES;queryNumber++){
      const query=await run(()=>v.window.showInputBox({
        title:'Search this local thread',
        prompt:'Enter literal text (case-insensitive, no regex). Nothing is sent.',
        ignoreFocusOut:true,validateInput,
      },tokens?.token));
      stopped=guard();if(stopped)return status(stopped);
      if(query===undefined||query===null||query===INTERRUPTED)return status('cancelled');
      if(!validQuery(query))return status('unavailable');
      let cursor,scanned=0;
      for(;;){
        const page=await run(()=>book.call('search',{
          id:pin.id,revision:pin.revision,query,...(cursor===undefined?{}:{before:cursor}),
        },{signal}));
        stopped=guard();if(stopped)return status(stopped);
        if(page===INTERRUPTED)return status('cancelled');
        const state=responseState(page,pin);
        if(state)return status(state);
        if(!validPage(page,pin,cursor,scanned))return status('unavailable');
        scanned+=page.examined;totalPages++;

        // Only VS Code's selected object from THIS picker dispatches anything.
        // A message excerpt cannot become a command, a link, or an action item.
        const choices=new Map();
        const items=page.hits.map(h=>{
          const item={
            label:(h.role==='user'?'You':'SleepyCode')+' · #'+h.seq,
            description:plain(h.excerpt)||'No displayable text in this excerpt.',
          };
          choices.set(item,{seq:h.seq,role:h.role});
          return item;
        });
        const more=page.before!==null&&totalPages<MAX_PAGES;
        const requery=queryNumber+1<MAX_QUERIES&&totalPages<MAX_PAGES;
        const older=more?{label:'Search older messages',alwaysShow:true}:null;
        const fresh=requery?{label:'New search…',alwaysShow:true}:null;
        const done={label:'Done',alwaysShow:true};
        if(older)items.push(older);
        if(fresh)items.push(fresh);
        items.push(done);
        let placeHolder='Choose a message to read it locally.';
        if(!page.hits.length)placeHolder=more
          ? 'No matches on this page. Search older messages to continue.'
          : page.before!==null?'Search limit reached. Reopen search to try again.'
          : cursor===undefined?'No matching messages in this thread.'
          : 'No matching messages in the remaining history. End of thread.';

        const picked=await run(()=>v.window.showQuickPick(items,{
          title,placeHolder,canPickMany:false,matchOnDescription:true,
        },tokens?.token));
        stopped=guard();if(stopped)return status(stopped);
        if(picked===undefined||picked===null||picked===INTERRUPTED)return status('cancelled');
        if(picked===done)return status('done');
        if(fresh&&picked===fresh)break;
        if(older&&picked===older){cursor=page.before;continue;}
        const hit=choices.get(picked);
        if(!hit)return status('unavailable');

        const result=await run(()=>book.call('entry',{id:pin.id,revision:pin.revision,seq:hit.seq},{signal}));
        stopped=guard();if(stopped)return status(stopped);
        if(result===INTERRUPTED)return status('cancelled');
        const entryState=responseState(result,pin);
        if(entryState)return status(entryState);
        if(!validEntry(result.entry,hit))return status('unavailable');
        const opened=await run(()=>preview(result.entry.text));
        stopped=guard();if(stopped)return status(stopped);
        if(opened===INTERRUPTED)return status('cancelled');
        return status(opened===false?'changed':'viewed');
      }
    }
    return status('done');
  }catch(e){
    const stopped=guard();
    if(stopped)return status(stopped);
    return status(e?.code==='conflict'||e?.code==='not_found'?'changed':'unavailable');
  }finally{
    try{tokens?.dispose();}catch{}
  }
}

module.exports={searchThread};
