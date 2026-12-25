'use strict';
// The account transport, browser, clock, Memento, and SecretStorage are all
// synthetic. This suite never starts VS Code or contacts any account service.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Account,AccountError}=require('./account.cjs');
const SECRET='sleepycoderust.sleepyai.account.v1';
const HINT='sleepycoderust.sleepyai.hasAccount.v1';
const VAULT_A='a1b2c3d4-1111-4222-8333-b1c2d3e4f567';
const VAULT_B='b1c2d3e4-2222-4333-9444-a2b3c4d5e678';
const UUID_V4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DEVICE='01234567-89ab-4cde-8f01-23456789abcd';
const CODE='QA-83BN6';
const ACCESS='fixture-access-first-private';
const REFRESH='fixture-refresh-first-private';
const NEW_ACCESS='fixture-access-rotated-private';
const NEW_REFRESH='fixture-refresh-rotated-private';
const WHEN=1_700_000_000_000;
const VERIFY='https://www.sleepyai.org/auth/device?code='+CODE;
const FIXED={
  start:()=>({deviceCode:DEVICE,userCode:CODE,expiresIn:600,interval:5}),
  poll:()=>({status:'success',accessToken:ACCESS,refreshToken:REFRESH,expiresIn:3600,label:'fixture@example.invalid',plan:'Fixture Demo'}),
  refresh:()=>({accessToken:NEW_ACCESS,refreshToken:NEW_REFRESH,expiresIn:3600}),
  models:()=>({models:[{id:'preview/chat',label:'Preview Chat'},{id:'preview/other',label:'Preview Other'}]}),
};
const packed=(changes={})=>JSON.stringify({
  v:1,accessToken:ACCESS,refreshToken:REFRESH,expiresAt:WHEN+60_000,label:'fixture@example.invalid',plan:'Fixture Demo',model:'preview/chat',...changes,
});
const packedScoped=(vaultId,changes={})=>packed({v:2,vaultId,...changes});
const wireError=code=>Object.assign(new Error('DO NOT ECHO '+ACCESS+' '+REFRESH+' https://enigma.invalid/private'),{code});
function deferred(){
  let resolve,reject;
  const promise=new Promise((a,b)=>{resolve=a;reject=b;});
  return {promise,resolve,reject};
}
async function until(fn) {
  for(let i=0;i<120;i++){if(fn())return;await new Promise(r=>setImmediate(r));}
  assert.fail('synthetic operation did not reach expected checkpoint');
}
function fixture(t,opts={}) {
  let f={time:WHEN,record:opts.saved,reads:[],writes:[],deletes:[],events:[],wire:[],picks:[],browser:[],waits:[],memento:[],commands:[],hooks:{...opts.hooks}};
  const m=new Map(opts.hint===undefined?[]:[[HINT,opts.hint]]);
  const events=new Set();
  f.vaultEvents=[];f.warnings=[];f.observers=events;
  f.change=key=>{for(const fn of [...events])fn({key});};
  f.replace=raw=>{f.record=raw;f.change(SECRET);};
  assert.ok(!opts.saved||typeof opts.saved==='string');
  const v={
    Uri:{parse:(s,strict)=>{assert.equal(strict,true);return {toString:()=>s};}},
    env:{openExternal:async url=>{f.browser.push(url.toString());return f.hooks.browser?f.hooks.browser(url):true;}},
    commands:{executeCommand:async(id,...args)=>{f.commands.push([id,...args]);return f.hooks.command?f.hooks.command(id,...args):true;}},
    window:{showQuickPick:async(items,options)=>{
      f.picks.push({items,options});
      return f.hooks.pick?f.hooks.pick(items,options):items.find(x=>x.id==='preview/chat');
    },showWarningMessage:async(...args)=>{
      f.warnings.push(args);
      return f.hooks.warn?f.hooks.warn(...args):undefined;
    }},
  };
  const context={
    globalState:{
      get:(k,d)=>{f.memento.push(['get',k]);return m.has(k)?m.get(k):d;},
      update:async(k,val)=>{f.memento.push(['update',k,val]);if(val===undefined)m.delete(k);else m.set(k,val);},
    },
    secrets:{
      ...(opts.noObservation?{}:{onDidChange(fn){events.add(fn);return{dispose:()=>events.delete(fn)};}}),
      get:async k=>{
        f.reads.push(k);assert.equal(k,SECRET);
        return f.hooks.get?f.hooks.get():f.record;
      },
      store:async(k,val)=>{
        assert.equal(k,SECRET);f.writes.push({k,val});
        if(f.hooks.store&&await f.hooks.store(val)===false)return;
        f.replace(val);
      },
      delete:async k=>{
        assert.equal(k,SECRET);f.deletes.push(k);
        if(f.hooks.delete)await f.hooks.delete();
        f.replace(undefined);
      },
    },
  };
  const a=new Account(v,context,{
    now:()=>f.time,
    delay:async(ms,signal)=>{
      assert.equal(signal.aborted,false);f.waits.push(ms);
      if(f.hooks.delay)await f.hooks.delay(ms,signal);
      f.time+=ms;
    },
    wire:async(op,args,signal)=>{
      assert.ok(Object.hasOwn(FIXED,op));assert.equal(signal.aborted,false);
      f.wire.push({op,args,signal});
      const expected={start:[],poll:['deviceCode'],refresh:['refreshToken'],models:['accessToken']};
      assert.deepEqual(Object.keys(args),expected[op]);
      return (f.hooks[op]||FIXED[op])(args,signal);
    },
    onChange:(...args)=>{assert.equal(args.length,0);f.events.push(a.snapshot());f.vaultEvents.push(a.historyScope());}
  });
  t.after(()=>a.dispose());
  f.a=a;f.m=m;return f;
}
function codes(f){return f.wire.map(x=>x.op);}
function noSurfaceLeak(f,expected=[DEVICE,ACCESS,REFRESH,NEW_ACCESS,NEW_REFRESH]){
  const text=JSON.stringify([f.events,f.a.snapshot(),f.picks,f.browser,f.memento,f.warnings]);
  for(const secret of expected)assert.ok(!text.includes(secret),'secret escaped a private channel');
}
async function rejectCode(p,code){
  await assert.rejects(p,e=>e instanceof AccountError&&e.code===code&&!e.message.includes(ACCESS)&&!e.message.includes(REFRESH));
}

test('constructor and clean/irrelevant-hint ready have no secret, browser, or transport work',async t=>{
  const f=fixture(t,{hint:{legacy:1}});
  assert.deepEqual(f.a.snapshot(),{status:'signedOut',method:'account'});
  assert.deepEqual(f.memento,[]);
  await Promise.all([f.a.ready(),f.a.ready()]);
  assert.deepEqual(f.memento,[['get',HINT]]);
  assert.equal(f.reads.length,0);
  assert.equal(f.writes.length,0);
  assert.deepEqual(codes(f),[]);
  await rejectCode(f.a.credentials(),'signed_out');
  assert.equal(f.reads.length,0);
});
test('saved account is restored once, but ready never contacts or refreshes SleepyAI',async t=>{
  const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN-1})});
  await Promise.all([f.a.ready(),f.a.ready(),f.a.ready()]);
  assert.deepEqual(f.reads,[SECRET]);
  assert.deepEqual(codes(f),[]);
  assert.deepEqual(f.a.snapshot(),{status:'signedIn',method:'account',label:'fixture@example.invalid',plan:'Fixture Demo',model:'preview/chat'});
  noSurfaceLeak(f);
});
test('official device flow opens only canonical URL, persists pair together, and never auto-picks',async t=>{
  const f=fixture(t,{hooks:{
    start:()=>({...FIXED.start(),verificationUri:'https://fixture.invalid/steal',verificationUriComplete:'https://fixture.invalid/extra'}),
    poll:()=>({...FIXED.poll(),label:DEVICE,plan:ACCESS,endpoint:'https://fixture.invalid/rogue'}),
  }});
  assert.equal(await f.a.signIn(),true);
  assert.deepEqual(codes(f),['start','poll']);
  assert.deepEqual(f.wire[1].args,{deviceCode:DEVICE});
  assert.deepEqual(f.waits,[5000]);assert.deepEqual(f.browser,[VERIFY]);
  assert.equal(f.a.snapshot().status,'signedIn');assert.ok(!f.a.snapshot().model);
  assert.ok(!f.a.snapshot().userCode);assert.ok(!f.a.snapshot().canReopen);
  assert.ok(f.events.some(s=>s.userCode===CODE&&s.canReopen));
  assert.equal(f.writes.length,1);
  const stored=JSON.parse(f.writes[0].val);
  const vault=f.a.historyScope();
  assert.match(vault,UUID_V4);
  assert.deepEqual(stored,{v:2,accessToken:ACCESS,refreshToken:REFRESH,expiresAt:WHEN+3_605_000,vaultId:vault});
  assert.equal(f.m.get(HINT),true);
  await rejectCode(f.a.credentials(),'no_model');
  assert.deepEqual(codes(f),['start','poll']);
  noSurfaceLeak(f);
});
test('only the approved human code can reopen an active browser page',async t=>{
  const waiting=deferred();
  const f=fixture(t,{hooks:{poll:()=>waiting.promise,browser:()=>false}});
  const login=f.a.signIn();
  await until(()=>f.wire.some(x=>x.op==='poll'));
  assert.equal(f.a.snapshot().userCode,CODE);
  assert.match(f.a.snapshot().detail,/browser didn’t open/);
  assert.equal(await f.a.reopenSignIn(),false);
  assert.deepEqual(f.browser,[VERIFY,VERIFY]);
  f.a.cancelSignIn();assert.equal(await login,false);
  assert.equal(await f.a.reopenSignIn(),false);
  waiting.resolve(FIXED.poll());
  await new Promise(r=>setImmediate(r));
  assert.equal(f.writes.length,0);
  assert.equal(f.a.snapshot().status,'signedOut');
  noSurfaceLeak(f);
});
test('pending, slow-down and retry preserve polling cadence; late grant is discarded',async t=>{
  const results=[{status:'slow_down'},wireError('network'),{status:'pending'},FIXED.poll()];
  const f=fixture(t,{hooks:{start:()=>({...FIXED.start(),interval:2}),poll:()=>{
    const n=results.shift();if(n instanceof Error)throw n;return n;
  }}});
  assert.equal(await f.a.signIn(),true);
  assert.deepEqual(f.waits,[2000,7000,14000,7000]);
  assert.equal(f.wire.filter(x=>x.op==='start').length,1);
  assert.equal(f.writes.length,1);
  noSurfaceLeak(f);

  const l=fixture(t,{hooks:{start:()=>({...FIXED.start(),expiresIn:6}),poll:()=>{l.time+=1001;return FIXED.poll();}}});
  assert.equal(await l.a.signIn(),false);
  assert.match(l.a.snapshot().detail,/expired/i);
  assert.equal(l.writes.length,0);
});
test('invalid browser code shape, malformed token, and denial never persist',async t=>{
  const a=fixture(t,{hooks:{start:()=>({...FIXED.start(),userCode:'QA-83BN62'})}});
  assert.equal(await a.a.signIn(),false);assert.deepEqual(a.browser,[]);assert.deepEqual(codes(a),['start']);
  const b=fixture(t,{hooks:{poll:()=>({...FIXED.poll(),accessToken:ACCESS+'\nX: fail'})}});
  assert.equal(await b.a.signIn(),false);assert.equal(b.writes.length,0);assert.equal(b.a.snapshot().status,'unavailable');
  const c=fixture(t,{hooks:{poll:()=>({status:'denied',description:REFRESH})}});
  assert.equal(await c.a.signIn(),false);assert.equal(c.writes.length,0);assert.equal(c.a.snapshot().status,'signedOut');
  noSurfaceLeak(a);noSurfaceLeak(b);noSurfaceLeak(c);
});
test('cancelling a pending grant lets a new one win without later stale overwrite',async t=>{
  const first=deferred();let n=0;
  const f=fixture(t,{hooks:{poll:()=>++n===1?first.promise:{...FIXED.poll(),accessToken:NEW_ACCESS,refreshToken:NEW_REFRESH}}});
  const old=f.a.signIn();await until(()=>f.wire.some(x=>x.op==='poll'));
  assert.equal(f.a.cancelSignIn(),true);
  assert.equal(await old,false);assert.equal(await f.a.signIn(),true);
  first.resolve(FIXED.poll());await new Promise(r=>setImmediate(r));
  assert.equal(f.writes.length,1);
  assert.equal(JSON.parse(f.record).refreshToken,NEW_REFRESH);
  noSurfaceLeak(f);
});
test('cancellation while SecretStorage store is pending removes only the exact late record',async t=>{
  const out=deferred();
  const f=fixture(t,{hooks:{store:()=>out.promise}});
  const login=f.a.signIn();await until(()=>f.writes.length===1);
  assert.equal(f.a.cancelSignIn(),true);out.resolve();
  assert.equal(await login,false);
  assert.equal(f.record,undefined);
  assert.deepEqual(f.deletes,[SECRET]);
  assert.equal(f.a.snapshot().status,'signedOut');
});
test('model chooser uses only entitled options; no user-provided or secret-bearing ID can be saved',async t=>{
  const f=fixture(t,{saved:packed({model:undefined}),hint:true,hooks:{models:()=>({models:[
    {id:'preview/chat',label:ACCESS},
    {id:'preview/other',label:'preview real'},
    {id:'no-run',runnable:false},
    {id:'image',modelType:'image'},
    {id:REFRESH,label:'do not show'},
    {id:'unvalidated\ntext',label:'bad'},
    {id:'preview/chat',label:'duplicate'},
  ]})}});
  assert.equal(await f.a.selectModel(),true);
  assert.deepEqual(f.picks[0].items.map(x=>x.id),['preview/chat','preview/other']);
  assert.equal(f.a.snapshot().model,'preview/chat');
  assert.equal(JSON.parse(f.record).model,'preview/chat');
  const cr=await f.a.credentials();
  assert.deepEqual(cr,{apiKey:ACCESS,model:'preview/chat'});
  assert.deepEqual(codes(f),['models','models']);
  f.hooks.pick=()=>({id:'fake/public-model'});assert.equal(await f.a.selectModel(),false);
  assert.equal(JSON.parse(f.record).model,'preview/chat');
  noSurfaceLeak(f);
});
test('a revoked model is cleared only after authoritative catalog; empty catalog keeps account signed in',async t=>{
  const f=fixture(t,{saved:packed(),hint:true,hooks:{models:()=>{throw wireError('network');}}});
  await rejectCode(f.a.credentials(),'network');
  assert.equal(JSON.parse(f.record).model,'preview/chat');
  assert.equal(f.writes.length,0);assert.equal(f.deletes.length,0);
  f.hooks.models=()=>({models:[]});
  await rejectCode(f.a.credentials(),'model_unavailable');
  assert.equal(f.a.snapshot().status,'signedIn');assert.ok(!f.a.snapshot().model);
  assert.match(f.a.snapshot().detail,/No chat models/);
  assert.ok(!JSON.parse(f.record).model);assert.equal(JSON.parse(f.record).accessToken,ACCESS);
  assert.equal(await f.a.selectModel(),false);assert.equal(f.picks.length,0);
  noSurfaceLeak(f);
});
test('rotation is single-flight and returns a current account entitlement, preserving display details',async t=>{
  const deferredRefresh=deferred();
  const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN+10_000}),hooks:{refresh:()=>deferredRefresh.promise}});
  const x=f.a.credentials(), y=f.a.credentials();
  await until(()=>codes(f).includes('refresh'));
  assert.deepEqual(codes(f),['refresh']);
  deferredRefresh.resolve(FIXED.refresh());
  const result=await Promise.all([x,y]);
  assert.deepEqual(result,[{apiKey:NEW_ACCESS,model:'preview/chat'},{apiKey:NEW_ACCESS,model:'preview/chat'}]);
  assert.equal(f.wire.filter(x=>x.op==='refresh').length,1);
  assert.equal(f.writes.length,1);
  assert.deepEqual(JSON.parse(f.record),{
    v:1,accessToken:NEW_ACCESS,refreshToken:NEW_REFRESH,expiresAt:WHEN+3_600_000,label:'fixture@example.invalid',plan:'Fixture Demo',model:'preview/chat'
  });
  noSurfaceLeak(f);
});
test('temporary network refresh failure keeps secrets; if a rotated write fails, retry persists new pair without reusing old refresh token',async t=>{
  const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN-1}),hooks:{refresh:()=>{throw wireError('network');}}});
  const old=f.record;
  await rejectCode(f.a.credentials(),'network');assert.equal(f.record,old);assert.equal(f.deletes.length,0);
  f.hooks.refresh=FIXED.refresh;
  f.hooks.store=()=>{throw Error('Cannot write '+NEW_REFRESH);};
  await rejectCode(f.a.credentials(),'storage');assert.equal(f.record,old);
  f.hooks.store=undefined;
  assert.deepEqual(await f.a.credentials(),{apiKey:NEW_ACCESS,model:'preview/chat'});
  assert.equal(f.wire.filter(x=>x.op==='refresh').length,2); // one failed network + one actual rotation
  assert.equal(JSON.parse(f.record).refreshToken,NEW_REFRESH);
  assert.equal(f.a.snapshot().status,'signedIn');
  noSurfaceLeak(f);
});
test('invalid refresh TTL causes no access use or secret replacement',async t=>{
  const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN-1}),hooks:{refresh:()=>({...FIXED.refresh(),expiresIn:0})}});
  const old=f.record;
  await rejectCode(f.a.credentials(),'invalid');
  assert.deepEqual(codes(f),['refresh']);assert.equal(f.record,old);assert.equal(f.writes.length,0);assert.equal(f.deletes.length,0);
});
test('unauthorized old refresh adopts another window’s newer pair without reauth or deleting it',async t=>{
  const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN-1}),hooks:{
    refresh:()=>{f.record=packed({accessToken:NEW_ACCESS,refreshToken:NEW_REFRESH,expiresAt:WHEN+120_000,label:'other-fixture@example.invalid'});throw wireError('unauthorized');}
  }});
  await rejectCode(f.a.credentials(),'changed');
  assert.equal(f.deletes.length,0);assert.equal(f.a.snapshot().status,'signedIn');assert.equal(f.a.snapshot().label,'other-fixture@example.invalid');
  assert.deepEqual(await f.a.credentials(),{apiKey:NEW_ACCESS,model:'preview/chat'});
  noSurfaceLeak(f);
});
test('a twice-checked invalid current refresh signs out locally, never opens or logs out the website',async t=>{
  const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN-1}),hooks:{refresh:()=>{throw wireError('unauthorized');}}});
  await rejectCode(f.a.credentials(),'unauthorized');
  assert.equal(f.a.snapshot().status,'signedOut');
  assert.deepEqual(codes(f),['refresh']);
  assert.equal(f.record,undefined);assert.deepEqual(f.deletes,[SECRET]);
  assert.equal(f.m.has(HINT),false);assert.deepEqual(f.browser,[]);
  noSurfaceLeak(f);
});
test('sign-out aborts late refresh even when the transport ignores its cancellation',async t=>{
  const late=deferred();const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN-1}),hooks:{refresh:()=>late.promise}});
  const pending=f.a.credentials();const failed=rejectCode(pending,'changed');
  await until(()=>codes(f).includes('refresh'));
  assert.equal(await f.a.signOut(),true);
  late.resolve(FIXED.refresh());await failed;
  assert.equal(f.writes.length,0);assert.equal(f.record,undefined);
  assert.equal(f.a.snapshot().status,'signedOut');assert.match(f.a.snapshot().detail,/website session was not changed/);
  noSurfaceLeak(f);
});
test('sign-out waits behind an already-started rotation write and leaves no revived account',async t=>{
  const write=deferred();const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN-1}),hooks:{store:()=>write.promise}});
  const pending=f.a.credentials(),failed=rejectCode(pending,'changed');
  await until(()=>f.writes.length===1);
  const leave=f.a.signOut();write.resolve();
  assert.equal(await leave,true);await failed;
  assert.equal(f.record,undefined);assert.equal(f.a.snapshot().status,'signedOut');
});
test('old model picker and disposed grant cannot resave an account across generations',async t=>{
  const pick=deferred();const f=fixture(t,{hint:true,saved:packed(),hooks:{pick:()=>pick.promise}});
  const select=f.a.selectModel();await until(()=>f.picks.length===1);
  await f.a.signOut();pick.resolve({id:'preview/other'});
  assert.equal(await select,false);assert.equal(f.writes.length,0);assert.equal(f.record,undefined);

  const late=deferred();const g=fixture(t,{hooks:{start:()=>late.promise}});
  const start=g.a.signIn();await until(()=>codes(g).includes('start'));
  g.a.dispose();late.resolve(FIXED.start());
  assert.equal(await start,false);assert.deepEqual(g.browser,[]);assert.equal(g.writes.length,0);
});
test('unavailable menu offers retry and the malformed/oversized saved pair can be explicitly removed',async t=>{
  const f=fixture(t,{hint:true,saved:'z'.repeat(17*1024),hooks:{pick:items=>items.find(x=>x.id==='retry')}});
  await f.a.ready();assert.equal(f.a.snapshot().status,'unavailable');
  assert.equal(await f.a.menu(),false);
  assert.ok(f.picks[0].items.some(i=>i.label==='Retry connection'));
  assert.equal(await f.a.signOut(),true);assert.equal(f.record,undefined);
  assert.deepEqual(codes(f),[]);
});

test('account menu offers preview settings that open the native Settings editor filtered to the preview',async t=>{
  const f=fixture(t,{hint:true,saved:packedScoped(VAULT_A),hooks:{pick:items=>items.find(x=>x.id==='settings')}});
  await f.a.ready();
  assert.equal(f.a.snapshot().status,'signedIn');
  assert.equal(await f.a.menu(),true);
  assert.ok(f.picks[0].items.some(i=>i.label==='Open preview settings…'));
  assert.deepEqual(f.commands,[['workbench.action.openSettings','sleepycoderust']]);
  // Direct openSettings works without ready state and fails closed without a command surface.
  const g=fixture(t,{hooks:{command:id=>{assert.equal(id,'workbench.action.openSettings');}}});
  assert.equal(await g.a.openSettings(),true);
  assert.equal(g.a.openSettings.length,0);
  noSurfaceLeak(f);
});

test('browser retries coalesce while the initial external opener is pending',async t=>{
  const browser=deferred(),poll=deferred();
  const f=fixture(t,{hooks:{browser:()=>browser.promise,poll:()=>poll.promise}});
  const login=f.a.signIn();await until(()=>f.browser.length===1);
  assert.equal(await f.a.reopenSignIn(),false);
  assert.equal(await f.a.reopenSignIn(),false);
  assert.deepEqual(f.browser,[VERIFY]);
  browser.resolve(true);poll.resolve(FIXED.poll());
  assert.equal(await login,true);
  assert.equal(f.a.cancelSignIn(),false,'past the commit point, use explicit sign out');
  assert.equal(f.a.snapshot().status,'signedIn');
  assert.equal(f.writes.length,1);
  noSurfaceLeak(f);
});
test('secrets that become unreadable during sign-out yield an honest unavailable state, never report deletion',async t=>{
  const f=fixture(t,{hint:true,saved:packed(),hooks:{delete:()=>{throw wireError('unavailable');}}});
  await f.a.ready();
  assert.equal(await f.a.signOut(),false);
  assert.equal(f.a.snapshot().status,'unavailable');
  assert.match(f.a.snapshot().detail,/Could not remove/);
  assert.ok(f.record);assert.equal(f.m.get(HINT),true);
  f.hooks.delete=undefined;assert.equal(await f.a.signOut(),true);
  assert.equal(f.record,undefined);
  noSurfaceLeak(f);
});

test('file-review bindings are opaque, survive same-account token renewal, and cannot cross account replacement',async t=>{
  const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN+1000})});
  assert.equal(f.a.binding(),undefined);await f.a.ready();
  const original=f.a.binding();assert(original&&Object.isFrozen(original));assert.deepEqual(Object.getOwnPropertyNames(original),[]);
  assert.equal(await f.a.credentials().then(x=>x.apiKey),NEW_ACCESS);assert.equal(f.a.binding(),original);
  f.record=packed({accessToken:'fixture-different-access',refreshToken:'fixture-different-refresh',label:'other@example.invalid'});
  await rejectCode(f.a.credentials(),'changed');
  const changed=f.a.binding();assert(changed);assert.notEqual(changed,original);
  assert.equal(JSON.stringify(f.a.snapshot()).includes('binding'),false);
  await f.a.signOut();assert.equal(f.a.binding(),undefined);
});

test('valid legacy auth can restore and rotate but never opens or assigns a history vault',async t=>{
  const f=fixture(t,{hint:true,saved:packed({expiresAt:WHEN-1})});
  assert.equal(f.a.historyScope(),undefined);
  await f.a.ready();
  assert.equal(f.a.snapshot().status,'signedIn');assert.equal(f.a.historyScope(),undefined);
  assert.deepEqual(codes(f),[]);
  assert.deepEqual(await f.a.credentials(),{apiKey:NEW_ACCESS,model:'preview/chat'});
  assert.equal(JSON.parse(f.record).v,1);
  assert.equal(JSON.parse(f.record).vaultId,undefined);
  assert.equal(f.a.historyScope(),undefined);
  assert.ok(f.vaultEvents.every(x=>x===undefined));
});
test('fresh device grant waits for exact durability and ignores a vault field supplied by the provider',async t=>{
  const pending=laterGet();
  const f=fixture(t,{hooks:{poll:()=>({...FIXED.poll(),vaultId:VAULT_A})}});
  f.hooks.get=()=>{
    if(f.record&&!pending.entered){pending.entered=true;return pending.promise;}
    return f.record;
  };
  const login=f.a.signIn();
  await until(()=>pending.entered);
  assert.equal(f.a.historyScope(),undefined);
  assert.equal(f.a.snapshot().status,'signingIn');
  pending.resolve(f.record);
  assert.equal(await login,true);
  const scope=f.a.historyScope();
  assert.match(scope,UUID_V4);assert.notEqual(scope,VAULT_A);
  assert.equal(JSON.parse(f.record).vaultId,scope);
  assert.equal(f.writes.length,1);
  assert.ok(f.wire.every(call=>!JSON.stringify(call.args).includes(scope)));
  noSurfaceLeak(f,[DEVICE,ACCESS,REFRESH,scope,VAULT_A]);
});
function laterGet(){return {...deferred(),entered:false};}
test('one exact saved v2 session in another fresh host restores the same local scope; fresh same-email grants do not',async t=>{
  const f=fixture(t);assert.equal(await f.a.signIn(),true);
  const first=f.a.historyScope(),saved=f.record;
  const reopened=fixture(t,{hint:true,saved});
  assert.equal(reopened.a.historyScope(),undefined);
  await reopened.a.ready();
  assert.equal(reopened.a.historyScope(),first);
  assert.deepEqual(reopened.reads,[SECRET]);
  assert.deepEqual(codes(reopened),[]);
  assert.equal(await f.a.signOut(),true);assert.equal(f.a.historyScope(),undefined);
  assert.equal(await f.a.signIn(),true);
  const newer=f.a.historyScope();
  assert.match(first,UUID_V4);assert.match(newer,UUID_V4);assert.notEqual(newer,first);
  assert.equal(JSON.parse(saved).label,JSON.parse(f.record).label);
  assert.equal(JSON.parse(saved).accessToken,JSON.parse(f.record).accessToken);
  noSurfaceLeak(f,[ACCESS,REFRESH,first,newer]);
});
test('same-grant local token renewal and model selection preserve the durable UUID and opaque binding',async t=>{
  const f=fixture(t,{hint:true,saved:packedScoped(VAULT_A,{expiresAt:WHEN+1000})});
  await f.a.ready();assert.equal(f.a.historyScope(),VAULT_A);
  const binding=f.a.binding();
  assert.deepEqual(await f.a.credentials(),{apiKey:NEW_ACCESS,model:'preview/chat'});
  assert.equal(JSON.parse(f.record).vaultId,VAULT_A);
  assert.equal(JSON.parse(f.record).v,2);assert.equal(f.a.historyScope(),VAULT_A);assert.equal(f.a.binding(),binding);
  assert.equal(await f.a.selectModel(),true);
  assert.equal(f.a.historyScope(),VAULT_A);assert.equal(f.a.binding(),binding);
  assert.ok(f.wire.every(call=>!JSON.stringify(call.args).includes(VAULT_A)));
  noSurfaceLeak(f,[ACCESS,REFRESH,NEW_ACCESS,NEW_REFRESH,VAULT_A]);
});
test('malformed shared credentials and failed/no-op persistence cannot expose any UUID',async t=>{
  for(const invalidRecord of [
    packedScoped(undefined),packedScoped(VAULT_A.toUpperCase()),packedScoped(VAULT_A+'\n'),
    packedScoped(VAULT_A.replace('-4222-','-5222-')),
    packedScoped(VAULT_A.replace('-8333-','-7333-')),
    packed({vaultId:VAULT_A}),
  ]){
    const f=fixture(t,{hint:true,saved:invalidRecord});
    await f.a.ready();assert.equal(f.a.historyScope(),undefined);
    assert.equal(f.a.snapshot().status,'unavailable');
    assert.deepEqual(codes(f),[]);
    noSurfaceLeak(f,[VAULT_A]);
  }
  const g=fixture(t,{hooks:{store:()=>false}});
  assert.equal(await g.a.signIn(),false,'a resolved no-op store is not durable evidence');
  assert.equal(g.record,undefined);assert.equal(g.a.historyScope(),undefined);
  assert.equal(g.a.snapshot().status,'unavailable');
  const h=fixture(t,{noObservation:true});
  assert.equal(await h.a.signIn(),true);
  assert.match(JSON.parse(h.record).vaultId,UUID_V4);
  assert.equal(h.a.historyScope(),undefined,'no live vault if fresh secret changes cannot be observed');
});
test('same-vault foreign rotation temporarily hides scope and revalidates it with a new operation binding',async t=>{
  const f=fixture(t,{hint:true,saved:packedScoped(VAULT_A)});
  await f.a.ready();const original=f.a.binding();
  const calls=f.reads.length;
  f.change('unrelated.secret');await new Promise(r=>setImmediate(r));
  assert.equal(f.reads.length,calls);assert.equal(f.a.historyScope(),VAULT_A);
  f.replace(packedScoped(VAULT_A,{accessToken:NEW_ACCESS,refreshToken:NEW_REFRESH}));
  assert.equal(f.a.historyScope(),undefined,'observed replacement locks before its async reread');
  await until(()=>f.a.historyScope()===VAULT_A);
  assert.notEqual(f.a.binding(),original);
  assert.deepEqual(codes(f),[],'revalidating SecretStorage is not a provider call');
  assert.ok(f.vaultEvents.includes(undefined));
  f.a.dispose();assert.equal(f.a.historyScope(),undefined);assert.equal(f.observers.size,0);
  const before=f.reads.length;
  f.replace(packedScoped(VAULT_B));
  await new Promise(r=>setImmediate(r));
  assert.equal(f.reads.length,before);
});
test('foreign new vault cannot reopen history from an older operation despite the same email',async t=>{
  const f=fixture(t,{hint:true,saved:packedScoped(VAULT_A)});
  await f.a.ready();assert.equal(f.a.historyScope(),VAULT_A);
  const old=f.a.binding();
  f.replace(packedScoped(VAULT_B,{accessToken:NEW_ACCESS,refreshToken:NEW_REFRESH}));
  assert.equal(f.a.historyScope(),undefined);
  await until(()=>f.a.binding()&&f.a.binding()!==old);
  assert.equal(f.a.snapshot().status,'signedIn','temporary chat remains possible with the checked replacement');
  assert.equal(f.a.historyScope(),undefined);
  assert.deepEqual(await f.a.credentials(),{apiKey:NEW_ACCESS,model:'preview/chat'});
  assert.equal(f.a.historyScope(),undefined,'an ordinary send must not switch private history namespace');
  f.hooks.pick=items=>items.find(x=>x.id==='retry');
  assert.equal(await f.a.menu(),true,'an explicit reconnect can validate the saved grant independently');
  assert.equal(f.a.historyScope(),VAULT_B);
  noSurfaceLeak(f,[VAULT_A,VAULT_B,ACCESS,REFRESH,NEW_ACCESS,NEW_REFRESH]);
});
test('no saved field can echo its vault identifier through account/model display',async t=>{
  const f=fixture(t,{hint:true,saved:packedScoped(VAULT_A,{label:'echo '+VAULT_A,plan:VAULT_A.toUpperCase(),model:VAULT_A})});
  await f.a.ready();
  assert.equal(f.a.historyScope(),VAULT_A);
  assert.equal(f.a.snapshot().model,undefined);assert.equal(f.a.snapshot().label,undefined);assert.equal(f.a.snapshot().plan,undefined);
  f.hooks.models=()=>({models:[{id:'preview/chat',label:VAULT_A},{id:VAULT_A,label:'Possibly private'}]});
  assert.equal(await f.a.selectModel(),true);
  assert.deepEqual(f.picks[0].items.map(m=>[m.id,m.label]),[['preview/chat','preview/chat']]);
  assert.equal(f.a.historyScope(),VAULT_A);
  noSurfaceLeak(f,[VAULT_A,VAULT_A.toUpperCase()]);
  assert.ok(f.wire.every(call=>!JSON.stringify(call.args).includes(VAULT_A)));
});
test('foreign secret change aborts an old refresh before it can persist or assign another vault',async t=>{
  const pending=deferred(),f=fixture(t,{hint:true,saved:packedScoped(VAULT_A,{expiresAt:WHEN-1}),hooks:{refresh:()=>pending.promise}});
  const c=f.a.credentials(),bad=rejectCode(c,'changed');
  await until(()=>f.wire.some(x=>x.op==='refresh'));
  const signal=f.wire.find(x=>x.op==='refresh').signal;
  const foreign=packedScoped(VAULT_B,{accessToken:'new-window-private-access',refreshToken:'new-window-private-refresh'});
  f.replace(foreign);
  assert.equal(f.a.historyScope(),undefined);
  await bad;
  pending.resolve(FIXED.refresh());await new Promise(r=>setImmediate(r));
  assert.ok(signal.aborted);assert.equal(f.record,foreign);assert.equal(f.writes.length,0);
  assert.equal(f.deletes.length,0);assert.equal(f.a.historyScope(),undefined);
  noSurfaceLeak(f,[VAULT_A,VAULT_B,'new-window-private-access','new-window-private-refresh']);
});
test('sign-out prompts warn to export first, cancel safely, and drop scope before SecretStorage finishes deleting',async t=>{
  const f=fixture(t,{hint:true,saved:packedScoped(VAULT_A)});
  await f.a.ready();
  assert.equal(await f.a.confirmSignOut(),false);
  assert.equal(f.a.historyScope(),VAULT_A);assert.deepEqual(f.deletes,[]);
  f.hooks.pick=items=>items.find(x=>x.id==='out');
  f.hooks.warn=()=> 'Cancel';
  assert.equal(await f.a.menu(),false);
  assert.equal(f.warnings.length,2);
  assert.match(f.warnings[0][1].detail,/Export .* private named threads/i);
  assert.match(f.warnings[0][1].detail,/fresh sign-in .* separate history/i);
  const wait=deferred();f.hooks.delete=()=>wait.promise;
  f.hooks.warn=()=> 'Sign out of this extension';
  const leaving=f.a.confirmSignOut();
  await until(()=>f.deletes.length===1);
  assert.equal(f.a.historyScope(),undefined,'sign-out closes history before durable delete finishes');
  wait.resolve();assert.equal(await leaving,true);
  assert.equal(f.record,undefined);assert.equal(f.a.snapshot().status,'signedOut');
  noSurfaceLeak(f,[VAULT_A,ACCESS,REFRESH]);
  const prompts=f.warnings.length;
  assert.equal(await f.a.confirmSignOut(),true,'already signed-out bypass is harmless');
  assert.equal(f.warnings.length,prompts);
});
test('a late sign-out confirmation must not remove a different window’s replacement grant',async t=>{
  const reply=deferred(),f=fixture(t,{hint:true,saved:packedScoped(VAULT_A),hooks:{warn:()=>reply.promise}});
  await f.a.ready();
  const leaving=f.a.confirmSignOut();
  await until(()=>f.warnings.length===1);
  const foreign=packedScoped(VAULT_B,{accessToken:NEW_ACCESS,refreshToken:NEW_REFRESH});
  f.replace(foreign);
  assert.equal(await leaving,false);
  reply.resolve('Sign out of this extension');await new Promise(r=>setImmediate(r));
  assert.equal(f.record,foreign);
  assert.equal(f.deletes.length,0);
  assert.equal(f.a.historyScope(),undefined);
});

test('already signed-out confirmation does not delete a grant that appeared in a different window',async t=>{
  const f=fixture(t,{hint:false,saved:packedScoped(VAULT_B)});
  await f.a.ready();assert.equal(f.a.snapshot().status,'signedOut');assert.equal(f.a.historyScope(),undefined);
  assert.equal(await f.a.confirmSignOut(),true);
  assert.equal(f.warnings.length,0);assert.equal(f.reads.length,0);assert.equal(f.deletes.length,0);
  assert.equal(JSON.parse(f.record).vaultId,VAULT_B);
});
