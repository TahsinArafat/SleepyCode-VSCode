'use strict';
// Native VS Code host only. The transport owns the official HTTP routes. This
// module cannot fetch another origin, accept a token from a webview, or read the
// legacy extension's credentials. Only an explicitly authorized device grant
// or its rotation can create an account record.
const ACCOUNT_SECRET = 'sleepycoderust.sleepyai.account.v1';
const ACCOUNT_HINT = 'sleepycoderust.sleepyai.hasAccount.v1';
const VERIFY_PAGE = 'https://www.sleepyai.org/auth/device';
const MAX_SECRET = 16 * 1024;
const BAD_RECORD = Symbol('unreadable account');
const NO_MODELS = 'No chat models are available for this SleepyAI account.';
const MAX_MODELS = 512;
const REFRESH_MARGIN = 30_000;
const WIRE_TIMEOUT = 12_000;
const DEVICE_MAX_SECONDS = 1800;
const ACCESS_MAX_SECONDS = 366 * 24 * 60 * 60;
const messages = Object.freeze({
  signed_out:'Sign in with SleepyAI before sending.',
  no_model:'Choose a SleepyAI model before sending.',
  model_unavailable:'Your selected model is no longer available to this account. Choose another model.',
  unauthorized:'Your SleepyAI session expired. Sign in again.',
  unavailable:'SleepyAI sign-in is unavailable right now. Try again.',
  network:'Could not connect to SleepyAI. Try again.',
  invalid:'SleepyAI returned an invalid account response.',
  denied:'SleepyAI sign-in was declined. No account was saved.',
  expired:'The sign-in code expired. Start a new sign-in.',
  changed:'The SleepyAI account changed. Reopen the account menu and try again.',
  cancelled:'SleepyAI sign-in was cancelled.',
  storage:'Could not access the SleepyAI account in VS Code’s secret storage. Try again.',
});
class AccountError extends Error {
  constructor(code) {
    const safe = Object.hasOwn(messages,code) ? code : 'unavailable';
    super(messages[safe]); this.name='AccountError'; this.code=safe;
  }
}
const invalid=()=>new AccountError('invalid');
const rejected=code=>new AccountError(code);
const validToken=s=>typeof s==='string'&&/^[A-Za-z0-9._~+\/=\-]{8,4096}$/.test(s);
const validModel=s=>typeof s==='string'&&/^[A-Za-z0-9][A-Za-z0-9._/+@:\-]{0,127}$/.test(s);
const validCode=s=>typeof s==='string'&&/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{2}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/.test(s);
const validDevice=s=>typeof s==='string'&&/^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(s);
const seconds=(n,max)=>Number.isSafeInteger(n)&&n>=1&&n<=max;
const safeModel=(s,p)=>validModel(s)&&!mentions(s,p)?s:undefined;
function mentions(s,p) {
  return !!(p?.accessToken&&s.includes(p.accessToken)||p?.refreshToken&&s.includes(p.refreshToken));
}
function display(s,p,max=120) {
  if(typeof s!=='string'||s.length>max*2||mentions(s,p))return undefined;
  // No command/QuickPick icon syntax, line breaks, direction controls, or
  // arbitrary token-like strings from an upstream error masquerading as labels.
  const x=s.trim();
  if(!x||x.length>max||/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(x)
      ||/(\bbearer\s+|sk-[a-z0-9_\-]{12,})/i.test(x))return undefined;
  return x.replace(/\$\(/g,'＄(');
}
function safeError(e,fallback='unavailable') {
  if(e instanceof AccountError)return e;
  return rejected(fallback);
}
function wireError(e) {
  let code;
  try{code=e?.code;}catch{}
  return rejected(['unauthorized','network','invalid','unavailable'].includes(code)?code:'unavailable');
}
function makePair(raw,now,prior) {
  if(!raw||!validToken(raw.accessToken)||!validToken(raw.refreshToken)||!seconds(raw.expiresIn,ACCESS_MAX_SECONDS))throw invalid();
  const p={v:1,accessToken:raw.accessToken,refreshToken:raw.refreshToken,expiresAt:now+raw.expiresIn*1000};
  if(!Number.isSafeInteger(p.expiresAt))throw invalid();
  const label=display(raw.label,p)||display(prior?.label,p),plan=display(raw.plan,p,48)||display(prior?.plan,p,48);
  const model=safeModel(prior?.model,p);
  if(label)p.label=label;if(plan)p.plan=plan;if(model)p.model=model;
  return p;
}
function decode(raw) {
  if(typeof raw!=='string'||raw.length>MAX_SECRET||Buffer.byteLength(raw)>MAX_SECRET)return null;
  try{
    const p=JSON.parse(raw);
    if(p?.v!==1||!validToken(p.accessToken)||!validToken(p.refreshToken)||!Number.isSafeInteger(p.expiresAt)||p.expiresAt<1)return null;
    if(Object.keys(p).some(k=>!['v','accessToken','refreshToken','expiresAt','label','plan','model'].includes(k)))return null;
    const out={v:1,accessToken:p.accessToken,refreshToken:p.refreshToken,expiresAt:p.expiresAt};
    const label=display(p.label,p),plan=display(p.plan,p,48),model=safeModel(p.model,p);
    if(label)out.label=label;if(plan)out.plan=plan;if(model)out.model=model;return out;
  }catch{return null;}
}
function normalizedModels(raw,p) {
  if(!Array.isArray(raw?.models)||raw.models.length>MAX_MODELS)throw invalid();
  const items=new Map();
  for(const row of raw.models){
    const id=safeModel(row?.id,p);
    if(!id||items.has(id)||row.runnable===false
        ||(row.modelType!==undefined&&!['chat-completion','anthropic-responses'].includes(row.modelType)))continue;
    items.set(id,{id,label:display(row.label,p)||id});
  }
  return items;
}
function abortable(p,signal) {
  return new Promise((resolve,reject)=>{
    let done=false;
    const settle=(ok,v)=>{if(done)return;done=true;signal.removeEventListener('abort',abort);ok?resolve(v):reject(v);};
    const abort=()=>settle(false,rejected('cancelled'));
    Promise.resolve(p).then(v=>settle(true,v),e=>settle(false,e));
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted)abort();
  });
}
function clockDelay(ms,signal) {
  return new Promise((resolve,reject)=>{
    if(signal.aborted){reject(rejected('cancelled'));return;}
    const abort=()=>{clearTimeout(timer);reject(rejected('cancelled'));};
    const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);
    timer.unref?.();
    signal.addEventListener('abort',abort,{once:true});
  });
}
class Account {
  #v; #c; #transport; #now; #delay; #change;
  #life = new AbortController();
  #binding=Object.freeze({});
  #disposed = false;
  #status = 'signedOut';
  #detail;
  #session;
  #raw;
  #known = false;
  #lastWrite;
  #queue = Promise.resolve();
  #ready;
  #flow;
  #refresh;
  #rotation;
  #catalog;
  #leaving;
  #picking = false;
  #menu = false;

  constructor(vscode,context,{wire,now=Date.now,delay=clockDelay,onChange}={}) {
    this.#v=vscode;this.#c=context;this.#transport=wire;this.#now=now;this.#delay=delay;this.#change=onChange;
  }
  #time() {
    const t=this.#now();
    if(!Number.isSafeInteger(t)||t<0||t>Number.MAX_SAFE_INTEGER-ACCESS_MAX_SECONDS*1000)throw invalid();
    return t;
  }
  #current(s) { return !this.#disposed && s===this.#life && !s.signal.aborted; }
  #check(s) { if(!this.#current(s))throw rejected('changed'); }
  #newLife() {
    this.#binding=Object.freeze({});this.#life.abort();this.#life=new AbortController();
    this.#refresh=undefined;this.#rotation=undefined;this.#catalog=undefined;
    return this.#life;
  }
  #set(status,detail) {
    this.#status=status;this.#detail=detail;
    if(this.#disposed)return;
    try{Promise.resolve(this.#change?.()).catch(()=>{});}catch{}
  }
  // Opaque process-local identity only; never contains a token, name, or persisted account ID.
  binding(){return !this.#disposed&&this.#status==='signedIn'&&this.#session?this.#binding:undefined;}
  snapshot() {
    const out={status:this.#status,method:'account'};
    const p=this.#session,f=this.#flow;
    if(p?.label)out.label=p.label;if(p?.plan)out.plan=p.plan;if(p?.model)out.model=p.model;
    if(this.#detail)out.detail=this.#detail;
    if(f?.humanCode&&this.#current(f.scope)){
      let live=false;try{live=this.#time()<f.deadline;}catch{}
      if(live){out.userCode=f.humanCode;out.canReopen=true;}
    }
    return out;
  }
  #serial(fn) {
    const run=this.#queue.then(fn);this.#queue=run.catch(()=>{});return run;
  }
  async #read() {
    try{
      const x=await this.#c.secrets.get(ACCOUNT_SECRET);
      if(x!==undefined&&(typeof x!=='string'||x.length>MAX_SECRET||Buffer.byteLength(x)>MAX_SECRET))return BAD_RECORD;
      return x;
    }catch{throw rejected('storage');}
  }
  #adopt(raw,detail) {
    this.#binding=Object.freeze({});this.#raw=raw;this.#known=true;this.#lastWrite=undefined;this.#session=decode(raw)||undefined;
    if(this.#session)this.#set('signedIn',detail||(this.#session.model?undefined:'Choose a model before sending.'));
    else if(raw!==undefined)this.#set('unavailable','The saved SleepyAI account could not be read. Sign out of this extension, then sign in again.');
    else this.#set('signedOut',detail);
  }
  #other(raw) {
    this.#flow=undefined;
    this.#newLife();
    this.#adopt(raw,messages.changed);
    throw rejected('changed');
  }
  #confirm(s) {
    return this.#serial(async()=>{
      this.#check(s);
      const x=await this.#read();this.#check(s);
      if(!this.#known){
        if(x!==undefined)this.#other(x);
        this.#known=true;this.#raw=undefined;return;
      }
      if(x!==this.#raw)this.#other(x);
    });
  }
  ready() {
    if(this.#ready)return this.#ready;
    if(this.#disposed)return Promise.resolve();
    let hint=false,failed=false;
    try{hint=this.#c.globalState.get(ACCOUNT_HINT,false)===true;}
    catch{failed=true;}
    if(!hint){this.#ready=Promise.resolve();if(failed)this.#set('unavailable',messages.storage);return this.#ready;}
    const s=this.#life;
    this.#ready=this.#serial(async()=>{
      try{const raw=await this.#read();if(this.#current(s))this.#adopt(raw);}
      catch{if(this.#current(s))this.#set('unavailable',messages.storage);}
    });
    this.#set('checking','Checking your saved SleepyAI account.');
    return this.#ready;
  }
  async #call(s,op,args,budget=WIRE_TIMEOUT) {
    this.#check(s);
    if(typeof this.#transport!=='function')throw rejected('unavailable');
    const opAbort=new AbortController();
    const abort=()=>opAbort.abort();
    const timer=setTimeout(abort,Math.min(WIRE_TIMEOUT,Math.max(1,budget)));timer.unref?.();
    s.signal.addEventListener('abort',abort,{once:true});
    try{
      const pending=Promise.resolve().then(()=>{this.#check(s);if(opAbort.signal.aborted)throw rejected('network');return this.#transport(op,args,opAbort.signal);});
      const result=await abortable(pending,opAbort.signal);
      this.#check(s);return result;
    }catch(e){
      this.#check(s);
      if(opAbort.signal.aborted)throw rejected('network');
      throw wireError(e);
    }finally{clearTimeout(timer);s.signal.removeEventListener('abort',abort);}
  }
  #save(s,make,fresh=false) {
    return this.#serial(async()=>{
      this.#check(s);
      const before=await this.#read();this.#check(s);
      if(!this.#known||before!==this.#raw)this.#other(before);
      const p=make(this.#session),raw=JSON.stringify(p);
      if(!decode(raw))throw invalid();
      try{
        // A flag written first may become stale on a failed save; it contains
        // no secrets. A durable saved account can always be restored lazily.
        if(fresh)await this.#c.globalState.update(ACCOUNT_HINT,true);
        this.#check(s);
        await this.#c.secrets.store(ACCOUNT_SECRET,raw);
        this.#lastWrite=raw;
      }catch(e){throw safeError(e,'storage');}
      finally{
        // SecretStorage store cannot be cancelled. In the serialized lane,
        // remove only this exact still-current record from a cancelled grant.
        if(fresh&&!this.#current(s)){
          try{
            if(await this.#read()===raw){
              await this.#c.secrets.delete(ACCOUNT_SECRET);
              this.#lastWrite=undefined;
            }
          }catch{}
        }
      }
      this.#check(s);
      this.#raw=raw;this.#known=true;this.#session=p;
      if(fresh){
        // Authentication is committed at this point. Hide Cancel and the
        // browser code in the same turn as publishing the live account.
        this.#flow=undefined;
        this.#set('signedIn','Signed in to SleepyAI. Choose a model before sending.');
      }
      return p;
    });
  }
  async signIn() {
    await this.ready();
    if(this.#disposed||this.#leaving||this.#flow)return false;
    if(this.#session){
      this.#set('signedIn','You’re already signed in. Sign out of this extension before switching accounts.');
      return false;
    }
    const scope=this.#newLife(), f={scope};
    this.#flow=f;
    this.#set('signingIn','Starting SleepyAI sign-in.');
    try{
      await this.#confirm(scope);
      if(this.#raw!==undefined)throw rejected('storage');
      const grant=await this.#call(scope,'start',{});
      if(!grant||!validDevice(grant.deviceCode)||!validCode(grant.userCode)||grant.userCode===grant.deviceCode
          ||!seconds(grant.expiresIn,DEVICE_MAX_SECONDS)||!seconds(grant.interval,120))throw invalid();
      f.humanCode=grant.userCode;f.deadline=this.#time()+grant.expiresIn*1000;
      this.#set('signingIn','Finish sign-in in your browser.');
      void this.#open(f);
      let base=grant.interval*1000, wait=base,budget=grant.expiresIn*1000;
      for(;;){
        const left=Math.min(budget,f.deadline-this.#time());
        if(left<=0)throw rejected('expired');
        const elapsed=Math.min(wait,left);
        await abortable(Promise.resolve().then(()=>this.#delay(elapsed,scope.signal)),scope.signal);
        this.#check(scope);budget-=elapsed;
        const remaining=Math.min(budget,f.deadline-this.#time());
        if(remaining<=0)throw rejected('expired');
        let r;
        try{r=await this.#call(scope,'poll',{deviceCode:grant.deviceCode},remaining);}
        catch(e){
          if(!['network','unavailable'].includes(e.code))throw e;
          // Handle intermittent transport failures without turning a browser
          // retry into a new device request or polling faster than allowed.
          wait=Math.max(base,Math.min(60_000,2*wait));
          this.#set('signingIn','Waiting for SleepyAI. Keep the browser open.');
          continue;
        }
        if(this.#time()>=f.deadline)throw rejected('expired');
        if(r?.status==='pending'){wait=base;continue;}
        if(r?.status==='slow_down'){base+=5000;wait=base;continue;}
        if(r?.status==='denied'||r?.status==='expired')throw rejected(r.status);
        if(r?.status!=='success')throw invalid();
        const p=makePair(r,this.#time());
        if(p.label?.includes(grant.deviceCode))delete p.label;
        if(p.plan?.includes(grant.deviceCode))delete p.plan;
        // No code stays available to reopen once authorization was accepted.
        f.humanCode=undefined;
        this.#set('signingIn','Saving your authorized SleepyAI account.');
        await this.#save(scope,()=>p,true);
        return this.#current(scope);
      }
    }catch(e){
      if(this.#current(scope)){
        this.#flow=undefined;
        const a=safeError(e);
        const off=['denied','expired','unauthorized','cancelled'].includes(a.code);
        this.#set(off?'signedOut':'unavailable',a.message);
      }
      return false;
    }
  }
  cancelSignIn() {
    if(!this.#flow||this.#disposed)return false;
    this.#flow=undefined;this.#newLife();
    this.#set('signedOut',messages.cancelled);return true;
  }
  async #open(f) {
    let opened=false;
    try{
      if(this.#flow!==f||!this.#current(f.scope)||f.opening||!f.humanCode||this.#time()>=f.deadline)return false;
      f.opening=true;opened=true;
      const uri=this.#v.Uri.parse(VERIFY_PAGE+'?code='+encodeURIComponent(f.humanCode),true);
      const ok=await abortable(this.#v.env.openExternal(uri),f.scope.signal);
      if(!this.#current(f.scope)||this.#flow!==f||!f.humanCode)return false;
      if(!ok)this.#set('signingIn','The browser didn’t open. Use Open sign-in page to try again.');
      return !!ok;
    }catch{
      if(this.#current(f.scope)&&this.#flow===f&&f.humanCode)this.#set('signingIn','The browser didn’t open. Use Open sign-in page to try again.');
      return false;
    }finally{if(opened)f.opening=false;}
  }
  async reopenSignIn() { return this.#flow ? this.#open(this.#flow) : false; }
  #access(s,forceFor) {
    this.#check(s);
    if(!this.#session)throw rejected('signed_out');
    if(this.#refresh?.scope===s)return this.#refresh.promise;
    const p=this.#session;
    if(!this.#rotation&&p.expiresAt-this.#time()>REFRESH_MARGIN&&forceFor!==p.accessToken)return Promise.resolve(p);
    const slot={scope:s};
    slot.promise=this.#rotate(s,forceFor).finally(()=>{if(this.#refresh===slot)this.#refresh=undefined;});
    this.#refresh=slot;return slot.promise;
  }
  async #rotate(s,forceFor) {
    try{
      // If SecretStorage failed after the one-use refresh token rotated, keep
      // the new pair private in memory and retry saving it, not the old grant.
      if(this.#rotation){
        const pending=this.#rotation;
        await this.#save(s,prior=>this.#merged(prior,pending));
        this.#rotation=undefined;
        if(this.#session.expiresAt-this.#time()>REFRESH_MARGIN&&forceFor!==this.#session.accessToken)return this.#session;
      }
      const old=this.#session;
      if(!old)throw rejected('signed_out');
      let r;
      try{r=await this.#call(s,'refresh',{refreshToken:old.refreshToken});}
      catch(e){
        if(e.code==='unauthorized'&&this.#current(s)){
          // Another window can consume a refresh token first. Never clear its
          // replacement or silently bill a different identity on this send.
          await this.#confirm(s);
          const removed=await this.#leave(messages.unauthorized);
          if(!removed)throw rejected(this.#session?'changed':'storage');
        }
        throw e;
      }
      const pair=makePair(r,this.#time(),old);
      this.#rotation=pair;
      const p=await this.#save(s,prior=>this.#merged(prior,pair));
      this.#rotation=undefined;
      return p;
    }catch(e){
      const safe=safeError(e);
      if(this.#current(s))this.#set('unavailable',safe.message);
      throw safe;
    }
  }
  #merged(prior,pair) {
    const out={...pair};
    delete out.model;
    const m=safeModel(prior?.model,pair);if(m)out.model=m;
    return out;
  }
  #models(s,p) {
    if(this.#catalog?.scope===s&&this.#catalog.access===p.accessToken)return this.#catalog.promise;
    const row={scope:s,access:p.accessToken};
    row.promise=this.#call(s,'models',{accessToken:p.accessToken})
      .then(raw=>normalizedModels(raw,p))
      .finally(()=>{if(this.#catalog===row)this.#catalog=undefined;});
    this.#catalog=row;return row.promise;
  }
  async #entitled(s) {
    let p=await this.#access(s),items;
    if(p.expiresAt<=this.#time())throw rejected('unavailable');
    try{items=await this.#models(s,p);}
    catch(e){
      if(e.code!=='unauthorized')throw e;
      // Do not send the old refresh token if another window has replaced it.
      await this.#confirm(s);
      p=await this.#access(s,p.accessToken);
      if(p.expiresAt<=this.#time())throw rejected('unavailable');
      items=await this.#models(s,p);
    }
    await this.#confirm(s);
    this.#check(s);
    if(!this.#session||this.#session.accessToken!==p.accessToken)throw rejected('changed');
    if(p.expiresAt<=this.#time())throw rejected('unavailable');
    return {p,items};
  }
  async #discardUnavailableModel(s,p,items) {
    const old=this.#session?.model;
    if(!old||items.has(old))return;
    try{
      await this.#save(s,prior=>{
        if(!prior||prior.model!==old||prior.accessToken!==p.accessToken)throw rejected('changed');
        const next={...prior};delete next.model;return next;
      });
    }catch(e){
      if(e.code!=='storage'||!this.#current(s))throw e;
      // Still disable the stale model for this session if it could not be
      // written. On restart the live entitlement check runs before any send.
      if(this.#session?.model===old&&this.#session.accessToken===p.accessToken){
        this.#session={...this.#session};delete this.#session.model;
      }
    }
  }
  async credentials() {
    await this.ready();
    const s=this.#life;
    try{
      this.#check(s);
      if(!this.#session)throw rejected(this.#status==='unavailable'?'unavailable':'signed_out');
      await this.#confirm(s);
      const model=this.#session?.model;
      if(!model)throw rejected('no_model');
      const {p,items}=await this.#entitled(s);
      this.#check(s);
      if(this.#session?.model!==model)throw rejected('changed');
      if(!items.has(model)){
        await this.#discardUnavailableModel(s,p,items);
        this.#check(s);
        this.#set('signedIn',items.size?messages.model_unavailable:NO_MODELS);
        throw rejected('model_unavailable');
      }
      this.#set('signedIn');
      this.#check(s);
      return {apiKey:p.accessToken,model};
    }catch(e){
      const error=safeError(e);
      if(this.#current(s)&&this.#session){
        const selection=['no_model','model_unavailable'].includes(error.code);
        const detail=error.code==='model_unavailable'&&this.#detail===NO_MODELS?NO_MODELS:error.message;
        this.#set(selection?'signedIn':'unavailable',detail);
      }
      throw error;
    }
  }
  async selectModel() {
    await this.ready();
    if(this.#disposed||this.#picking||this.#flow||this.#leaving)return false;
    const s=this.#life;
    this.#picking=true;
    try{
      await this.#confirm(s);
      if(!this.#session)throw rejected('signed_out');
      const {p,items}=await this.#entitled(s);
      await this.#discardUnavailableModel(s,p,items);
      if(!items.size){this.#check(s);this.#set('signedIn',NO_MODELS);return false;}
      const pick=await abortable(this.#v.window.showQuickPick(
        [...items.values()].map(m=>({label:m.label,detail:m.id,id:m.id,picked:m.id===this.#session?.model})),
        {title:'Choose a SleepyAI model',placeHolder:'Only models available to your signed-in account are shown'}
      ),s.signal);
      this.#check(s);
      if(!pick||!items.has(pick.id))return false;
      await this.#save(s,prior=>{
        if(!prior||prior.accessToken!==p.accessToken||prior.expiresAt<=this.#time())throw rejected('changed');
        return {...prior,model:pick.id};
      });
      if(this.#current(s))this.#set('signedIn','Model saved.');
      return this.#current(s);
    }catch(e){
      if(this.#current(s))this.#set(this.#session?'unavailable':'signedOut',safeError(e).message);
      return false;
    }finally{this.#picking=false;}
  }
  async #retry() {
    if(this.#disposed||this.#flow||this.#leaving)return false;
    const s=this.#life;
    try{
      await this.#serial(async()=>{
        this.#check(s);const raw=await this.#read();this.#check(s);
        if(!this.#known)this.#adopt(raw);
        else if(raw!==this.#raw)this.#other(raw);
      });
      if(!this.#session)return false;
      this.#set('checking','Checking your SleepyAI account.');
      const {p,items}=await this.#entitled(s);
      await this.#discardUnavailableModel(s,p,items);
      this.#check(s);
      const has=this.#session.model&&items.has(this.#session.model);
      this.#set('signedIn',!items.size?NO_MODELS:has?'Connected to SleepyAI.':'Choose a model before sending.');
      return true;
    }catch(e){if(this.#current(s))this.#set('unavailable',safeError(e).message);return false;}
  }
  async menu() {
    await this.ready();
    if(this.#disposed||this.#menu)return false;
    const s=this.#life;
    this.#menu=true;
    try{
      const btn=(label,id)=>({label,id});
      const choices=this.#flow
        ? [btn('Open sign-in page','open'),btn('Cancel sign-in','cancel')]
        : this.#session
          ? [btn('Choose a model','model'),btn('Refresh account','retry'),btn('Sign out of this extension','out')]
          : this.#status==='unavailable'
            ? [btn('Sign in with SleepyAI','in'),btn('Retry connection','retry'),btn('Remove saved account from this extension','out')]
            : [btn('Sign in with SleepyAI','in')];
      const pick=await abortable(this.#v.window.showQuickPick(choices,{title:'SleepyCode · SleepyAI account'}),s.signal);
      if(!this.#current(s))return false;
      switch(pick?.id){
        case 'open':return this.reopenSignIn();
        case 'cancel':return this.cancelSignIn();
        case 'model':return this.selectModel();
        case 'retry':return this.#retry();
        case 'out':return this.signOut();
        case 'in':return this.signIn();
        default:return false;
      }
    }catch{return false;}finally{this.#menu=false;}
  }
  async #leave(detail) {
    if(this.#disposed)return false;
    if(this.#leaving)return this.#leaving;
    this.#flow=undefined;this.#session=undefined;
    const s=this.#newLife();
    this.#set('checking','Removing the saved account from this extension.');
    const row=this.#serial(async()=>{
      try{
        const x=await this.#read();this.#check(s);
        if(this.#known&&x!==undefined&&x!==this.#raw&&x!==this.#lastWrite)this.#other(x);
        if(x!==undefined)await this.#c.secrets.delete(ACCOUNT_SECRET);
        this.#check(s);this.#known=true;this.#raw=undefined;this.#lastWrite=undefined;
        try{await this.#c.globalState.update(ACCOUNT_HINT,undefined);}catch{}
        if(this.#current(s))this.#set('signedOut',detail);
        return this.#current(s);
      }catch(e){
        if(this.#current(s))this.#set('unavailable','Could not remove the saved SleepyAI account from this extension. Try signing out again.');
        return false;
      }
    });
    this.#leaving=row;
    try{return await row;}finally{if(this.#leaving===row)this.#leaving=undefined;}
  }
  async signOut() {return this.#leave('Signed out of this extension. Your SleepyAI website session was not changed.');}
  dispose() {
    if(this.#disposed)return;
    this.#disposed=true;this.#life.abort();this.#session=undefined;this.#flow=undefined;
    this.#refresh=undefined;this.#rotation=undefined;this.#catalog=undefined;
    this.#raw=undefined;this.#lastWrite=undefined;this.#status='signedOut';this.#detail=undefined;
  }
}
module.exports={Account,AccountError};
