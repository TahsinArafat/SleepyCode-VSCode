'use strict';
// Native VS Code host only. The transport owns the official HTTP routes. This
// module cannot fetch another origin, accept a token from a webview, or read the
// legacy extension's credentials. Only an explicitly authorized device grant
// or its rotation can create an account record.
const {randomUUID}=require('node:crypto');
// Keep the Rust extension's existing key for auth compatibility; only the
// v2 payload grants a private history scope.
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
const validVault=s=>typeof s==='string'&&s.length===36&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const safeModel=(s,p)=>validModel(s)&&!mentions(s,p)?s:undefined;
function mentions(s,p) {
  return !!(p?.accessToken&&s.includes(p.accessToken)||p?.refreshToken&&s.includes(p.refreshToken)
    ||p?.vaultId&&s.toLowerCase().includes(p.vaultId));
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
  // A successful new device grant creates its own local vault; names, tokens,
  // service response fields and earlier grants are never a vault identifier.
  const vaultId=prior===undefined?randomUUID():prior.vaultId;
  if(vaultId!==undefined&&!validVault(vaultId))throw invalid();
  const p={v:vaultId?2:1,accessToken:raw.accessToken,refreshToken:raw.refreshToken,expiresAt:now+raw.expiresIn*1000};
  if(vaultId)p.vaultId=vaultId;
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
    if(![1,2].includes(p?.v)||!validToken(p.accessToken)||!validToken(p.refreshToken)||!Number.isSafeInteger(p.expiresAt)||p.expiresAt<1)return null;
    if(p.v===2?!validVault(p.vaultId):Object.hasOwn(p,'vaultId'))return null;
    if(Object.keys(p).some(k=>!['v','accessToken','refreshToken','expiresAt','label','plan','model','vaultId'].includes(k)))return null;
    const out={v:p.v,accessToken:p.accessToken,refreshToken:p.refreshToken,expiresAt:p.expiresAt};
    if(p.v===2)out.vaultId=p.vaultId;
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
function usageNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e15
    ? (value === 0 ? 0 : value) : undefined;
}
const USAGE_FIELDS = ['balanceUsd','monthlyUsageUsd','monthlyAllowanceUsd','freeTokensToday','freeTokenLimit',
  'cost5h','limit5h','cost24h','limit24h','costWeekly','limitWeekly','costMonthly','limitMonthly','rpmLimit'];
function normalizedUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const out = {};
  for (const field of USAGE_FIELDS) {
    const n = usageNumber(raw[field]);
    if (n !== undefined) out[field] = n;
  }
  return out;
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
  #vaultAllowed;
  #vaultEpoch = -1;
  #secretEpoch = 0;
  #observer;
  #observing = false;
  #observerQueued = false;
  #writing;
  #queue = Promise.resolve();
  #ready;
  #flow;
  #refresh;
  #rotation;
  #catalog;
  #leaving;
  #picking = false;
  #menu = false;
  #signOutPrompt = false;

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
    this.#binding=Object.freeze({});this.#vaultAllowed=undefined;this.#vaultEpoch=-1;
    this.#life.abort();this.#life=new AbortController();
    this.#refresh=undefined;this.#rotation=undefined;this.#catalog=undefined;
    return this.#life;
  }
  #emit() {
    if(this.#disposed)return;
    try{Promise.resolve(this.#change?.()).catch(()=>{});}catch{}
  }
  #set(status,detail) {this.#status=status;this.#detail=detail;this.#emit();}
  // Opaque process-local identity only; never contains a token, name, or persisted account ID.
  binding(){return !this.#disposed&&this.#status==='signedIn'&&this.#session?this.#binding:undefined;}
  // Host-private: this is a durably observed local grant, not an email-derived
  // ID or evidence of a remote server identity. Do not add it to snapshot().
  historyScope() {
    const id=this.#session?.vaultId;
    return this.binding()&&this.#observing&&validVault(id)&&id===this.#vaultAllowed
      &&this.#vaultEpoch===this.#secretEpoch?id:undefined;
  }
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
  async #readStable(s) {
    // SecretStorage has no cross-window compare-and-swap. An observed change
    // invalidates a read straddling that event, including a stale keychain result.
    for(let i=0;i<3;i++){
      this.#check(s);
      const epoch=this.#secretEpoch,raw=await this.#read();
      this.#check(s);
      if(epoch===this.#secretEpoch)return {raw,epoch};
    }
    throw rejected('storage');
  }
  #requireEpoch(value) {
    if(value.epoch!==this.#secretEpoch)throw rejected('storage');
  }
  #prove(value,notify=false) {
    this.#requireEpoch(value);
    const before=this.historyScope();
    this.#vaultEpoch=value.epoch;
    if(notify&&before!==this.historyScope())this.#emit();
  }
  #listen() {
    if(this.#observer||this.#disposed||typeof this.#c.secrets?.onDidChange!=='function')return;
    try{
      this.#observer=this.#c.secrets.onDidChange(event=>{
        if(this.#disposed||event?.key!==ACCOUNT_SECRET)return;
        const before=this.historyScope();
        this.#secretEpoch++;
        // A local same-grant write is checked synchronously on read-back.
        // No notification churn on our own verified write; direct callers
        // still see no capability until we have that exact durable record.
        if(before&&!this.#writing)this.#emit();
        this.#observe();
      });
      this.#observing=typeof this.#observer?.dispose==='function';
    }catch{}
  }
  #observe() {
    if(this.#disposed||this.#observerQueued||!this.#known)return;
    this.#observerQueued=true;
    void this.#serial(async()=>{
      const s=this.#life,started=this.#secretEpoch;
      try{
        if(!this.#current(s))return;
        const seen=await this.#readStable(s);
        this.#requireEpoch(seen);
        if(seen.raw!==this.#raw)this.#other(seen);
        this.#prove(seen,true);
      }catch{
        // The history gate remains closed if we cannot verify the keychain.
        // Do not delete valid credentials on an unavailable observation.
      }finally{
        this.#observerQueued=false;
        if(this.#secretEpoch!==started&&this.#vaultEpoch!==this.#secretEpoch)this.#observe();
      }
    });
  }
  #adopt(observed,detail,allowed) {
    this.#requireEpoch(observed);
    const {raw}=observed;
    this.#binding=Object.freeze({});this.#raw=raw;this.#known=true;this.#lastWrite=undefined;this.#session=decode(raw)||undefined;
    const id=this.#session?.vaultId;
    this.#vaultAllowed=id&&(allowed===true||id===allowed)?id:undefined;
    this.#prove(observed);
    // A well-formed pre-0.17 record can still authenticate, but it has no
    // private-history authority. We never look up or migrate an old vault.
    if(this.#session)this.#set('signedIn',detail||(this.#session.model?undefined:'Choose a model before sending.'));
    else if(raw!==undefined)this.#set('unavailable','The saved SleepyAI account could not be read. Sign out of this extension, then sign in again.');
    else this.#set('signedOut',detail);
  }
  #other(observed) {
    this.#requireEpoch(observed);
    const allowed=this.#vaultAllowed;
    this.#flow=undefined;
    this.#newLife();
    // Same-vault rotation may restore it, but a foreign vault cannot inherit
    // the in-flight authorization. An explicit reconnect or new lazy restore
    // can validate the other saved grant separately.
    this.#adopt(observed,messages.changed,allowed);
    throw rejected('changed');
  }
  #confirm(s) {
    return this.#serial(async()=>{
      const observed=await this.#readStable(s);
      this.#requireEpoch(observed);
      if(!this.#known){
        if(observed.raw!==undefined)this.#other(observed);
        this.#known=true;this.#raw=undefined;return;
      }
      if(observed.raw!==this.#raw)this.#other(observed);
      this.#prove(observed,true);
    });
  }
  ready() {
    if(this.#ready)return this.#ready;
    if(this.#disposed)return Promise.resolve();
    this.#listen();
    let hint=false,failed=false;
    try{hint=this.#c.globalState.get(ACCOUNT_HINT,false)===true;}
    catch{failed=true;}
    if(!hint){this.#ready=Promise.resolve();if(failed)this.#set('unavailable',messages.storage);return this.#ready;}
    const s=this.#life;
    this.#ready=this.#serial(async()=>{
      try{const seen=await this.#readStable(s);if(this.#current(s))this.#adopt(seen,undefined,true);}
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
      const before=await this.#readStable(s);this.#requireEpoch(before);
      if(!this.#known||before.raw!==this.#raw)this.#other(before);
      const p=make(this.#session),raw=JSON.stringify(p);
      let durable;
      if(!decode(raw))throw invalid();
      try{
        // A flag written first may become stale on a failed save; it contains
        // no secrets. A durable saved account can always be restored lazily.
        if(fresh)await this.#c.globalState.update(ACCOUNT_HINT,true);
        this.#check(s);
        this.#writing=s;
        await this.#c.secrets.store(ACCOUNT_SECRET,raw);
        this.#lastWrite=raw;
        durable=await this.#readStable(s);
        this.#requireEpoch(durable);
        if(durable.raw!==raw){
          if(durable.raw!==before.raw)this.#other(durable);
          this.#vaultEpoch=-1;
          throw rejected('storage');
        }
      }catch(e){throw safeError(e,'storage');}
      finally{
        this.#writing=undefined;
        // SecretStorage store cannot be cancelled. In the serialized lane,
        // remove only this exact still-current record from a cancelled grant.
        if(fresh&&!this.#current(s)){
          try{
            const epoch=this.#secretEpoch;
            if(await this.#read()===raw&&epoch===this.#secretEpoch){
              await this.#c.secrets.delete(ACCOUNT_SECRET);
              this.#lastWrite=undefined;
            }
          }catch{}
        }
      }
      this.#check(s);
      this.#raw=raw;this.#known=true;this.#session=p;
      if(fresh)this.#vaultAllowed=p.vaultId;
      this.#prove(durable);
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
  async usage() {
    await this.ready();
    if (this.#disposed) throw rejected('signed_out');
    const s = this.#life;
    let p = await this.#access(s);
    if (!this.#session) throw rejected('signed_out');
    if (p.expiresAt <= this.#time()) throw rejected('unavailable');
    try {
      const raw = await this.#call(s, 'usage', {accessToken:p.accessToken});
      await this.#confirm(s);
      this.#check(s);
      if (!this.#session || this.#session.accessToken !== p.accessToken) throw rejected('changed');
      return normalizedUsage(raw);
    } catch (e) {
      if (e.code !== 'unauthorized') throw e;
      await this.#confirm(s);
      p = await this.#access(s, p.accessToken);
      if (p.expiresAt <= this.#time()) throw rejected('unavailable');
      const raw = await this.#call(s, 'usage', {accessToken:p.accessToken});
      await this.#confirm(s);
      this.#check(s);
      if (!this.#session || this.#session.accessToken !== p.accessToken) throw rejected('changed');
      return normalizedUsage(raw);
    }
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
        const observed=await this.#readStable(s);this.#requireEpoch(observed);
        if(!this.#known)this.#adopt(observed);
        else if(observed.raw!==this.#raw)this.#other(observed);
        else this.#prove(observed,true);
      });
      if(!this.#session)return false;
      this.#set('checking','Checking your SleepyAI account.');
      const {p,items}=await this.#entitled(s);
      await this.#discardUnavailableModel(s,p,items);
      this.#check(s);
      const has=this.#session.model&&items.has(this.#session.model);
      this.#vaultAllowed=this.#session.vaultId;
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
          ? [btn('Choose a model','model'),btn('Refresh account','retry'),btn('Open preview settings…','settings'),btn('Sign out of this extension','out')]
          : this.#status==='unavailable'
            ? [btn('Sign in with SleepyAI','in'),btn('Retry connection','retry'),btn('Open preview settings…','settings'),btn('Remove saved account from this extension','out')]
            : [btn('Sign in with SleepyAI','in'),btn('Open preview settings…','settings')];
      const pick=await abortable(this.#v.window.showQuickPick(choices,{title:'SleepyCode · SleepyAI account'}),s.signal);
      if(!this.#current(s))return false;
      switch(pick?.id){
        case 'open':return this.reopenSignIn();
        case 'cancel':return this.cancelSignIn();
        case 'model':return this.selectModel();
        case 'retry':return this.#retry();
        case 'out':return this.confirmSignOut();
        case 'in':return this.signIn();
        case 'settings':return this.openSettings();
        default:return false;
      }
    }catch{return false;}finally{this.#menu=false;}
  }
  // The preview's settings window is VS Code's native Settings editor,
  // filtered to this extension, so every preview setting (archiveHistory,
  // systemNotifications, memoryContext, trackUsage) is genuinely editable.
  // It never opens or edits the stable extension's settings.
  async openSettings() {
    try {
      const run = this.#v.commands?.executeCommand;
      if (typeof run !== 'function') return false;
      await run('workbench.action.openSettings', 'sleepycoderust');
      return true;
    } catch { return false; }
  }
  async #leave(detail) {
    if(this.#disposed)return false;
    if(this.#leaving)return this.#leaving;
    this.#flow=undefined;this.#session=undefined;
    const s=this.#newLife();
    this.#set('checking','Removing the saved account from this extension.');
    const row=this.#serial(async()=>{
      try{
        const observed=await this.#readStable(s);this.#requireEpoch(observed);
        const x=observed.raw;
        if(this.#known&&x!==undefined&&x!==this.#raw&&x!==this.#lastWrite)this.#other(observed);
        if(x!==undefined)await this.#c.secrets.delete(ACCOUNT_SECRET);
        const removed=await this.#readStable(s);this.#requireEpoch(removed);
        if(removed.raw!==undefined){
          if(removed.raw!==x)this.#other(removed);
          throw rejected('storage');
        }
        this.#known=true;this.#raw=undefined;this.#lastWrite=undefined;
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
  async confirmSignOut() {
    await this.ready();
    if(this.#disposed||this.#signOutPrompt)return false;
    // No write or deletion if this window is already signed out: another
    // window may have signed in without our previously seeing its grant.
    if(this.#status==='signedOut')return true;
    const s=this.#life,approve='Sign out of this extension';
    this.#signOutPrompt=true;
    try{
      const result=await abortable(this.#v.window.showWarningMessage(
        'Sign out of SleepyCode?',
        {modal:true,detail:'Export any private named threads you want to keep before signing out. A fresh sign-in starts a separate history and will not reopen older files. Signing out does not delete those files or change your SleepyAI website session.'},
        approve,'Cancel',
      ),s.signal);
      if(result!==approve||!this.#current(s))return false;
      await this.#confirm(s);
      if(!this.#current(s))return false;
      return this.signOut();
    }catch{return false;}
    finally{this.#signOutPrompt=false;}
  }
  async signOut() {return this.#leave('Signed out of this extension. Your SleepyAI website session was not changed.');}
  dispose() {
    if(this.#disposed)return;
    this.#disposed=true;this.#life.abort();this.#session=undefined;this.#flow=undefined;
    this.#refresh=undefined;this.#rotation=undefined;this.#catalog=undefined;
    this.#raw=undefined;this.#lastWrite=undefined;this.#vaultAllowed=undefined;this.#vaultEpoch=-1;
    this.#observing=false;
    try{this.#observer?.dispose();}catch{}
    this.#observer=undefined;this.#status='signedOut';this.#detail=undefined;
  }
}
module.exports={Account,AccountError};
