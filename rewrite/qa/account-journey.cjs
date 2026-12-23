'use strict';
// Current Controller + Account + panel.js, with a real Rust chat child.
// Only local synthetic fixtures. Never opens a real browser or talks to SleepyAI.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { isDeepStrictEqual } = require('node:util');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { test, after } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
const bin = path.resolve(process.env.SLEEPYCODE_TEST_BINARY ||
  path.join(root, 'rewrite/core/target/release', process.platform === 'win32' ? 'sleepycore.exe' : 'sleepycore'));
const script = fs.readFile(path.join(root, 'rewrite/ui/panel.js'), 'utf8');
const load = Module._load;
let Controller;
try {
  Module._load = function (name, ...args) { return name === 'vscode' ? {} : load.call(this, name, ...args); };
  ({ Controller } = require('../host/extension.cjs'));
} finally { Module._load = load; }
const bridge = require('../host/bridge.cjs');
const fetch = globalThis.fetch;
const nativeAccount = bridge.account;
const noNetwork = () => assert.fail('Network and real account transport are outside this fixture.');
globalThis.fetch = noNetwork;
bridge.account = noNetwork;
after(() => { globalThis.fetch = fetch; bridge.account = nativeAccount; });

const SITE = 'https://www.sleepyai.org';
const CHALLENGE = 'QA-83BN6';
const DEVICE = '00000000-aaaa-4bbb-8ccc-000000000172';
const ACCESS = 'scqa_fixture_access_041_first';
const REFRESH = 'scqa_fixture_refresh_042_first';
const NEXT_ACCESS = 'scqa_fixture_access_043_rotated';
const NEXT_REFRESH = 'scqa_fixture_refresh_044_rotated';
const MODEL_A = 'fixture/alpha';
const MODEL_B = 'fixture/beta';
const PROMPT = 'হ্যালো from a synthetic editor.';
const REPLY = 'Synthetic answer; no live inference.';
const SELECTION = 'const qaOnlySelectedSource = 42;';
const models = [{ id:MODEL_A, label:'Fixture Alpha' }, { id:MODEL_B, label:'Fixture Beta' }];
const tokens = { accessToken:ACCESS, refreshToken:REFRESH, expiresIn:3600, label:'Fixture Account', plan:'Fixture Plan' };
const challenge = { deviceCode:DEVICE, userCode:CHALLENGE, expiresIn:600, interval:5 };
const snapshots = {
  start:{ok:true,...challenge}, pollPending:{ok:true,status:'pending'},
  pollSuccess:{ok:true,status:'success',...tokens},
  refresh:{ok:true,accessToken:NEXT_ACCESS,refreshToken:NEXT_REFRESH,expiresIn:3600},
  models:{ok:true,models}
};
const emitted = (async () => {
  const file = process.env.SLEEPYCODE_ACCOUNT_WIRE_FIXTURE;
  if (!file) return snapshots;
  // Opt-in, known synthetic normalized native test frames only. Do not accept
  // real authorization output or arbitrary service/model data into this harness.
  const stat = await fs.lstat(file);
  assert(stat.isFile() && stat.size <= 16 * 1024,'fixture must be a small regular file');
  const external = JSON.parse(await fs.readFile(file,'utf8'));
  assert(isDeepStrictEqual(external,snapshots),'native serializer fixture must contain only expected synthetic frames');
  return external;
})();
const repeat = t => JSON.parse(JSON.stringify(t));
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => {resolve = done; reject = fail;});
  return { promise, resolve, reject };
}
async function until(check, name, timeout = 2500) {
  const end = performance.now() + timeout;
  while (!check()) {
    if (performance.now() > end) throw Error('Timed out: ' + name);
    await wait(5);
  }
}
function fixtureClock() {
  let now = 1800000000000;
  const active = new Set();
  return {
    now: () => now,
    next: () => Math.min(Infinity, ...Array.from(active, a => a.when - now)),
    advance(ms) {
      assert(Number.isSafeInteger(ms) && ms >= 0, 'advance a real pending fixture event');
      now += ms;
      for (const task of active) if (task.when <= now) task.complete();
    },
    delay(ms, signal) {
      assert(Number.isFinite(ms) && ms >= 0);
      return new Promise((resolve, reject) => {
        const finish = fn => {
          active.delete(task); signal?.removeEventListener('abort', abort); fn();
        };
        const abort = () => finish(() => reject(Object.assign(new Error('Fixture clock aborted.'), {code:'cancelled'})));
        const task = { when:now + ms, complete:() => finish(resolve) };
        if (signal?.aborted) { abort(); return; }
        active.add(task); signal?.addEventListener('abort', abort, {once:true});
      });
    }
  };
}

function events(object = {}) {
  const listeners = new Map();
  return Object.assign(object, {
    addEventListener(type, fn) {
      const list = listeners.get(type) || []; list.push(fn); listeners.set(type, list);
    },
    fire(type, extra = {}) {
      const e = {type,target:object,preventDefault(){},...extra};
      for (const fn of listeners.get(type) || []) fn(e);
    }
  });
}

// A strict small DOM double: absent IDs are null (not invented), visibility and
// disabled assertions are explicit, and scripts can't use a browser or network.
function makeView() {
  let receive, close, window, elements, doc;
  const timers = new Set(), frames = [], outbound = [];
  const browserTimer = (fn, ms) => {
    const handle = setTimeout(() => {timers.delete(handle); fn();}, ms);
    timers.add(handle); handle.unref(); return handle;
  };
  const clear = handle => { timers.delete(handle); clearTimeout(handle); };
  class Element {
    constructor(type = 1, text = '') {
      events(this); this.nodeType = type; this.data = text; this.childNodes = [];
      this.attributes = new Map(); this.hidden = this.disabled = false; this.value = '';
      this.scrollHeight = this.clientHeight = this.scrollTop = 0;
      this.classList = {toggle(){}};
    }
    appendData(s) {this.data += s;}
    get firstChild() {return this.childNodes[0];}
    get textContent() {return this.nodeType === 3 ? this.data : this.data + this.childNodes.map(n => n.textContent).join('');}
    set textContent(s) { this.replaceChildren(); this.data = String(s); }
    append(...nodes) {
      for (const n of nodes) {
        if (n.nodeType === 11) { this.append(...n.childNodes); continue; }
        n.remove(); n.parentNode = this; this.childNodes.push(n);
      }
    }
    replaceChildren(...nodes) {
      for (const n of this.childNodes) n.parentNode = undefined;
      this.childNodes = []; this.data = ''; this.append(...nodes);
    }
    contains(node) {return node === this || this.childNodes.some(n => n.contains(node));}
    cloneNode(deep = false) {
      const node = new Element(this.nodeType,this.data);
      node.id = this.id;
      node.attributes = new Map(this.attributes);
      node.hidden = this.hidden; node.disabled = this.disabled;
      node.value = this.value; node.defaultValue = this.defaultValue;
      // DOM cloning copies attributes/state, not listeners.
      if (deep) node.append(...this.childNodes.map(n => n.cloneNode(true)));
      return node;
    }
    replaceWith(node) {
      if (this.parentNode) {
        const p = this.parentNode;
        node.remove();
        p.childNodes.splice(p.childNodes.indexOf(this),1,node);
        node.parentNode = p; this.parentNode = undefined;
      }
      // Template roots are otherwise represented by the fixture's ID map.
      if (this.id && elements.get(this.id) === this) {
        elements.delete(this.id);
        if (node.id) elements.set(node.id,node);
      }
      this.blur();
    }
    remove() {
      if (this.parentNode) {
        const p = this.parentNode; this.parentNode = undefined;
        p.childNodes.splice(p.childNodes.indexOf(this), 1);
      }
    }
    focus() {doc.activeElement = this;}
    blur() {if (doc.activeElement === this) doc.activeElement = null;}
    setAttribute(k, v) {this.attributes.set(k, String(v));}
    getAttribute(k) {return this.attributes.get(k);}
    removeAttribute(k) {this.attributes.delete(k);}
    setSelectionRange() {}
    requestSubmit() {this.fire('submit');}
  }
  const get = id => {
    const el = elements.get(id); assert(el, 'Missing real template control #' + id); return el;
  };
  const target = {
    visible:true,
    onDidDispose(fn) {close = fn; return {dispose(){}};},
    webview:{
      html:'',
      cspSource:'https://editor.fixture.invalid',
      asWebviewUri(u) {return {toString:() => 'https://editor.fixture.invalid/' + path.basename(u.fsPath)};},
      onDidReceiveMessage(fn) {receive = fn; return {dispose(){}};},
      postMessage(msg) {
        const data = repeat(msg); frames.push(data);
        queueMicrotask(() => window?.fire('message', {data})); return Promise.resolve(true);
      }
    }
  };
  return {
    target, frames, outbound, get,
    maybe: id => elements.get(id),
    state: () => frames.findLast(f => f.type === 'state'),
    click(id) {
      const el = get(id); assert(!el.disabled && !el.hidden, '#' + id + ' is usable'); el.focus(); el.fire('click');
      // Mock the real submit button's default browser action.
      if (id === 'send') get('composer').requestSubmit();
    },
    enter(text) {const p = get('prompt'); p.focus(); p.value = text; p.fire('input');},
    act(msg) {assert(receive); receive(msg);},
    close() {window?.fire('pagehide'); for (const t of timers) clear(t); window = undefined; close?.();},
    async mount() {
      const html = target.webview.html;
      assert.match(html, /connect-src &#39;none&#39;/);
      elements = new Map();
      for (const m of html.matchAll(/<([a-z][\w-]*)\b([^<>]*\bid="([\w-]+)"[^<>]*)>/gi)) {
        assert(!elements.has(m[3]), 'duplicate real template id #' + m[3]);
        const el = new Element();
        el.id = m[3]; el.setAttribute('id',m[3]);
        el.hidden = /\shidden(?:\s|$)/.test(m[2]);
        el.disabled = /\sdisabled(?:\s|$)/.test(m[2]);
        elements.set(m[3], el);
      }
      window = events();
      doc = events({
        activeElement:null, hidden:false, visibilityState:'visible',
        getElementById:id => elements.get(id) || null,
        createDocumentFragment:() => new Element(11),
        createElement:() => new Element(),
        createTextNode:text => new Element(3,text)
      });
      const acquireVsCodeApi = () => ({
        postMessage(msg) {const data = repeat(msg); outbound.push(data); queueMicrotask(() => receive(data));},
        getState() {assert.fail('The webview must not read persistent UI state.');},
        setState() {assert.fail('The webview must not persist account or chat state.');}
      });
      vm.runInNewContext(await script, {
        document:doc, window, acquireVsCodeApi, Node:{TEXT_NODE:3}, TextEncoder, TextDecoder,
        setTimeout:browserTimer, clearTimeout:clear, requestAnimationFrame:f => browserTimer(f, 1), cancelAnimationFrame:clear
      }, {filename:'rewrite/ui/panel.js', timeout:1000, codeGeneration:{strings:false,wasm:false}});
    }
  };
}

const resource = p => ({scheme:'file',fsPath:p,path:p,toString:() => p});
function presentation(state,mode) {
  assert.equal(state.historyMode,mode);
  assert.match(state.historyViewId,/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert(Number.isSafeInteger(state.historyEpoch) && state.historyEpoch >= 0);
  return {historyViewId:state.historyViewId,historyEpoch:state.historyEpoch};
}
function savedFixtureVault(f) {
  assert.equal(f.secrets.size,1);
  const record = JSON.parse([...f.secrets.values()][0]);
  assert.equal(record.v,2);
  assert.match(record.vaultId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return record.vaultId;
}
// The fixture owns this temp tree. Inspect nested plain-file outputs as well as
// the top level now that private history is stored below a scope directory.
async function plaintextOutputs(folder, depth = 0) {
  assert(depth <= 6, 'fixture storage tree should be small');
  const written = [];
  const entries = await fs.readdir(folder,{withFileTypes:true});
  assert(entries.length <= 24, 'one synthetic conversation cannot create an unbounded number of files');
  for (const entry of entries) {
    const location = path.join(folder,entry.name);
    if (entry.isDirectory()) written.push(...await plaintextOutputs(location,depth+1));
    else if (entry.isFile()) {
      const stat = await fs.lstat(location);
      assert(stat.isFile() && stat.size <= 128 * 1024, 'small synthetic plain-file output expected');
      written.push(await fs.readFile(location,'utf8'));
    } else assert.fail('fixture did not create a link or special file');
  }
  return written;
}
async function withFixture(run) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sleepy-account-qa-')));
  const storageFolder = path.join(folder,'workspaceStorage'), workspaceFolder = path.join(folder,'workspace');
  await Promise.all([fs.mkdir(storageFolder,{mode:0o700}),fs.mkdir(workspaceFolder,{mode:0o700})]);
  const profile = new Map(), workspace = new Map(), secrets = new Map(), secretEvents = new Set();
  const globalWrites = [], workspaceWrites = [], vault = [], prompts = [], http = [], opens = [], provider = [], children = [];
  const controllers = [], views = [], clock = fixtureClock();
  const f = {
    chooser:() => undefined, confirmation:() => undefined, onWire:undefined,
    http, opens, provider, children, clock, vault, profile, secrets,
    polls:() => http.filter(c => c.op === 'poll'),
    async start() {
      const view = makeView(), controller = new Controller(context, sdk, deps);
      controllers.push(controller); views.push(view);
      controller.resolveWebviewView(view.target); await view.mount();
      await until(() => !!view.state(), 'initial sidebar state');
      return {controller,view};
    },
    async waitStatus(view, status) {await until(() => view.state()?.auth?.status === status, 'account state ' + status);},
    async nextPoll() {
      const n = f.polls().length;
      await until(() => Number.isFinite(clock.next()), 'account schedules next poll');
      clock.advance(clock.next());
      await until(() => f.polls().length > n, 'synthetic native account poll');
    },
    async challenge(view, expected = CHALLENGE) {
      await until(() => view.get('userCode').textContent === expected, 'user code shown');
      assert.equal(view.state()?.auth?.status,'signingIn');
      assert.equal(view.get('challenge').hidden,false);
      assert.equal(view.get('dock').hidden,true);
      assert.equal(view.get('cancelSignIn').hidden,false);
      await until(() => opens.length > 0, 'official browser requested');
      for (const u of opens) {
        // Only the public one-time code may be prefilled at this exact page.
        assert.equal(u,SITE+'/auth/device?code='+encodeURIComponent(expected));
      }
    },
    async cleanSurfaces() {
      const written = await plaintextOutputs(folder);
      const surfaces = {
        publicAndStored:JSON.stringify({frames:views.flatMap(v => v.frames), checkpoint:[...profile,...workspace],
          globalWrites,workspaceWrites, prompts, written, opens, ui:views.map(v => v.target.webview.html)}),
        webviewToHost:JSON.stringify(views.flatMap(v => v.outbound)),
        browserAndDisk:JSON.stringify({checkpoint:[...profile,...workspace],globalWrites,workspaceWrites,prompts,written}),
        modelInputs:JSON.stringify(provider.map(p => p.payload))
      };
      for (const token of [DEVICE,ACCESS,REFRESH,NEXT_ACCESS,NEXT_REFRESH]) {
        assert(!surfaces.publicAndStored.includes(token),'private account values must not reach external UI, plain state or conversation files');
        assert(!surfaces.webviewToHost.includes(token),'private account values must not reach UI messages');
      }
      assert(!surfaces.publicAndStored.includes(SELECTION),'attached source may only be in the explicitly sent provider request');
      for (const [surface,values] of [[surfaces.webviewToHost,[CHALLENGE,SELECTION]],
        [surfaces.browserAndDisk,[CHALLENGE]], [surfaces.modelInputs,[DEVICE,REFRESH,NEXT_REFRESH,CHALLENGE]]])
        for (const token of values) assert(!surface.includes(token),'fixture credential left its intended boundary');
    }
  };
  const memento = (data, writes) => ({
    get:(key, fallback) => data.has(key) ? repeat(data.get(key)) : fallback,
    async update(key,value) {
      writes.push([key,value]);
      if (value === undefined) data.delete(key); else data.set(key,repeat(value));
    },
    setKeysForSync(keys) {assert.deepEqual(keys, [], 'Account records must not sync across profiles.');}
  });
  const context = {
    extensionPath:root, extensionUri:resource(root), storageUri:resource(storageFolder),
    globalState:memento(profile,globalWrites), workspaceState:memento(workspace,workspaceWrites),
    secrets:{
      async get(k) {vault.push(['get',k]); return secrets.get(k);},
      async store(k,v) {vault.push(['store',k]); assert.equal(typeof v,'string'); secrets.set(k,v); for (const cb of secretEvents) queueMicrotask(() => cb({key:k}));},
      async delete(k) {vault.push(['delete',k]); const existed = secrets.delete(k); if (existed) for (const cb of secretEvents) queueMicrotask(() => cb({key:k}));},
      onDidChange(fn) {secretEvents.add(fn); return {dispose(){secretEvents.delete(fn);}};}
    }
  };
  const syntheticDocument = {uri:resource(path.join(workspaceFolder,'editor.ts')),version:1,isClosed:false,getText:() => SELECTION,offsetAt:p => p.character};
  const sdk = f.sdk = {
    Range:class {constructor(start,end) {this.start = start; this.end = end;}},
    Uri:{
      parse: value => {const u = new URL(value);return {scheme:u.protocol.slice(0,-1),authority:u.host,path:u.pathname,query:u.search.slice(1),fragment:u.hash.slice(1),toString:() => u.href};},
      joinPath:(u,...parts) => resource(path.join(u.fsPath,...parts))
    },
    env:{async openExternal(uri) {opens.push(uri.toString()); return true;}},
    workspace:{isTrusted:true,workspaceFolders:[{uri:resource(workspaceFolder)}],
      getConfiguration:()=>({get:(_k,defaultValue) => defaultValue}),
      getWorkspaceFolder:u => u === syntheticDocument.uri ? {uri:resource(workspaceFolder)} : undefined},
    window:{
      activeTextEditor:{document:syntheticDocument,selection:{isEmpty:false,start:{line:0,character:0},end:{line:0,character:SELECTION.length}}},
      async showQuickPick(items, opts) { items = await items; prompts.push({items,opts}); return f.chooser(items,opts); },
      async showInformationMessage(...args) {prompts.push(args); return f.confirmation(args);},
      async showWarningMessage(...args) {prompts.push(args); return f.confirmation(args);},
      async showErrorMessage(...args) {prompts.push(args);}
    }
  };
  const deps = {
    bin, accountNow:clock.now, accountDelay:clock.delay,
    accountWire: (op,args,signal) => {
      http.push({op,args:repeat(args),signal});
      assert(!signal?.aborted,'do not begin an operation after cancellation');
      // Run the *real* JS account bridge. Only its subprocess is a double,
      // returning the same normalized frames as the Rust test serializer.
      return nativeAccount(bin,op,args,signal,(file,mode) => {
        assert.equal(file,bin); assert.equal(mode,'account');
        const child = new EventEmitter(); child.stdin = new EventEmitter(); child.stdout = new EventEmitter();
        child.stdin.destroy = () => {}; child.kill = () => {};
        child.stdin.end = bytes => {
          assert.equal(Buffer.from(bytes).at(-1),10);
          assert.deepEqual(JSON.parse(Buffer.from(bytes).toString()),{op,...args});
          void (async () => {
            const frame = await emitted;
            const response = f.onWire?.(op,args,signal,frame);
            if (response !== undefined) return {ok:true,...await response};
            switch (op) {
              case 'start': assert.deepEqual(args,{}); return frame.start;
              case 'poll': assert.deepEqual(args,{deviceCode:DEVICE}); return frame.pollPending;
              case 'models': assert.ok([ACCESS,NEXT_ACCESS].includes(args.accessToken)); return frame.models;
              case 'refresh': assert.deepEqual(args,{refreshToken:REFRESH}); return frame.refresh;
              default: assert.fail('Unexpected synthetic account operation ' + op);
            }
          })().then(frame => {
            child.stdout.emit('data',Buffer.from(JSON.stringify(frame)+'\n')); child.emit('close',0);
          },e => child.emit('error',e));
        };
        return child;
      });
    },
    bridge:{
      Bridge:class extends bridge.Bridge {
        constructor(file) {assert.equal(file,bin); super(file); children.push(this);}
      },
      inference:async (file,payload,signal,partial) => {
        assert.equal(file,bin); assert(!signal.aborted); provider.push({payload:repeat(payload),signal});
        partial('Synthetic answer');
        return REPLY;
      }
    }
  };
  try {await run(f);}
  finally {
    for (const view of views) view.close();
    for (const c of controllers) c.dispose();
    for (const child of children) child.close();
    await Promise.all(controllers.map(c => c.store?.running?.catch(() => {})));
    await fs.rm(folder,{force:true,recursive:true});
  }
}

const matches = (item, value) => typeof item === 'string' ? item === value :
  [item?.id,item?.value,item?.label,item?.description].includes(value);

test('pristine editor stays idle and does not offer account-free chat', async () => {
  await withFixture(async f => {
    const {view} = await f.start();
    await f.waitStatus(view,'signedOut');
    assert.equal(view.get('authGate').hidden,false);
    assert.equal(view.get('dock').hidden,true);
    assert.equal(view.get('signIn').disabled,false);
    assert.deepEqual(view.outbound,[{type:'ready'}]);
    assert.deepEqual(f.vault,[]);
    assert.deepEqual(f.http,[]);
    assert.deepEqual(f.opens,[]);
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);
    // Even if a stale renderer attempts Send, no account process or provider
    // may start. This is a local guard check, not a live request.
    const locked = presentation(view.state(),'locked');
    view.act({type:'send',threadId:0,text:PROMPT,...locked});
    await wait(25);
    assert.equal(view.state()?.auth?.status,'signedOut','host rejects even a current-looking signed-out Send');
    assert.deepEqual(view.state().entries??[],[]);
    assert.deepEqual(f.vault,[]);
    assert.deepEqual(f.http,[]);
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);
    await f.cleanSurfaces();
  });
});

test('explicit sign-in opens only SleepyAI and cancel ignores a late approval', async () => {
  await withFixture(async f => {
    const {view} = await f.start();
    const late = deferred();
    f.onWire = op => op === 'poll' ? late.promise : undefined;
    view.click('signIn'); await f.challenge(view);
    assert.deepEqual(f.http.map(x => x.op),['start']);
    await until(() => Number.isFinite(f.clock.next()),'first poll timer');
    assert.equal(f.clock.next(),5000);
    view.click('reopenSignIn'); await until(() => f.opens.length === 2,'explicit reopen');
    assert.equal(f.opens[0],f.opens[1]);
    assert.deepEqual(f.http.map(x => x.op),['start']);
    await f.nextPoll();
    const call = f.polls()[0];
    assert.deepEqual(call.args,{deviceCode:DEVICE});
    view.click('cancelSignIn');
    await f.waitStatus(view,'signedOut');
    assert.equal(call.signal.aborted,true);
    assert.equal(view.get('userCode').textContent,'');
    assert.equal(view.get('challenge').hidden,true);
    late.resolve({status:'success',...tokens});
    await wait(20);
    assert.equal(view.state().auth.status,'signedOut');
    assert.equal(f.secrets.size,0);
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);
    await f.cleanSurfaces();
  });
});

test('a pending challenge expires locally without saving or reopening anything', async () => {
  await withFixture(async f => {
    const {view} = await f.start();
    view.click('signIn'); await f.challenge(view);
    await f.nextPoll();
    await until(() => Number.isFinite(f.clock.next()),'pending response schedules another poll');
    // Fast-forward beyond the issued ten-minute validity, not a real wait.
    f.clock.advance(601000);
    await f.waitStatus(view,'signedOut');
    assert.equal(view.get('userCode').textContent,'');
    assert.equal(view.get('challenge').hidden,true);
    assert.equal(view.get('signIn').disabled,false);
    assert.equal(f.polls().length,1);
    assert.equal(f.opens.length,1);
    assert.equal(f.secrets.size,0);
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);
    await f.cleanSurfaces();
  });
});

test('approval, explicit entitled model, trusted Send, restore and sign out', async () => {
  await withFixture(async f => {
    const {controller,view} = await f.start();
    let approved = false;
    let entitled = true;
    f.onWire = (op,_args,_signal,frame) => {
      if (op === 'poll' && approved) return frame.pollSuccess;
      if (op === 'models' && !entitled) return {models:[models[0]]};
    };
    view.click('signIn'); await f.challenge(view);
    await f.nextPoll();
    assert.equal(view.state().auth.status,'signingIn');
    assert.equal(f.secrets.size,0);
    approved = true;
    await f.nextPoll();
    await f.waitStatus(view,'signedIn');
    await until(() => view.state().historyMode==='private','fresh sign-in opens isolated history');
    const signedInPresentation = presentation(view.state(),'private');
    assert.equal(view.get('userCode').textContent,'');
    assert.equal(view.get('authGate').hidden,true);
    assert.equal(view.get('dock').hidden,false);
    assert.equal(view.get('accountLabel').textContent,tokens.label);
    assert.equal(view.get('plan').textContent,tokens.plan);
    assert.equal(view.get('send').disabled,true);
    const vaultId = savedFixtureVault(f);
    assert.notEqual(signedInPresentation.historyViewId,vaultId,'the webview authority is not the storage ID');
    const issued = JSON.stringify([...f.secrets.values()]);
    assert(issued.includes(REFRESH),'only SecretStorage may handle the refresh bearer');
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);
    f.chooser = items => {
      assert.equal(items.length,2);
      assert(items.some(x => matches(x,'Fixture Alpha') || matches(x,MODEL_A)));
      const beta = items.find(x => matches(x,'Fixture Beta') || matches(x,MODEL_B));
      assert(beta,'choose from the server-provided catalog only');
      return beta;
    };
    view.click('selectModel'); await until(() => view.state().auth.model === MODEL_B,'requested entitled model');
    assert.equal(view.get('modelLabel').textContent,MODEL_B);
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);

    const sendFromView = (mode='private') => {
      const scope = presentation(view.state(),mode);
      view.click('send');
      const action = view.outbound.at(-1);
      assert.equal(action?.type,'send');
      assert.equal(action.threadId,0);
      assert.equal(action.historyViewId,scope.historyViewId);
      assert.equal(action.historyEpoch,scope.historyEpoch);
    };
    // Draft preparation and an explicit send in an untrusted workspace are
    // not permission to start model inference or to read a provider bearer.
    view.click('attach');
    await until(() => view.get('contextLabel').textContent.includes('editor.ts'),'view attachment label, not source');
    assert.deepEqual(f.provider,[]);
    view.enter(PROMPT);
    const trusted = presentation(view.state(),'private'), oldComposer = view.get('prompt');
    f.sdk.workspace.isTrusted = false;
    const secretsBefore = f.vault.length, accountBefore = f.http.length;
    sendFromView(); // The queued action still bears the now-stale trusted view.
    await wait(25);
    assert.equal(f.vault.length,secretsBefore);
    assert.equal(f.http.length,accountBefore);
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);
    await controller.ready(); // Simulate the workbench requesting fresh presentation.
    await until(() => view.state().historyMode==='sessionOnly','trust change removes private history');
    const temporary = presentation(view.state(),'sessionOnly');
    assert.notEqual(temporary.historyViewId,trusted.historyViewId);
    assert.notEqual(view.get('prompt'),oldComposer,'scope changes replace the native composer node');
    assert.equal(oldComposer.value,'','the detached composer is wiped too');
    assert.equal(view.get('prompt').value,'','the old private draft must not cross the trust boundary');
    assert.equal(view.get('contextLabel').textContent,'','the old selected source must also be detached');

    // Even an action with the current temporary presentation cannot send
    // without workspace trust. The newly typed draft remains in this view.
    view.enter(PROMPT);
    sendFromView('sessionOnly');
    await until(() => /trust this workspace/i.test(view.state().error||''),'untrusted current Send refused');
    assert.equal(f.vault.length,secretsBefore);
    assert.equal(f.http.length,accountBefore);
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);
    assert.equal(view.get('prompt').value,PROMPT,'blocked Send keeps the current draft');

    f.sdk.workspace.isTrusted = true;
    await controller.ready();
    await until(() => view.state().historyMode==='private','trust restores the same scoped history');
    assert.equal(view.get('prompt').value,'','temporary text must not appear in the reopened private scope');
    view.click('attach');
    await until(() => view.get('contextLabel').textContent.includes('editor.ts'),'explicitly reattach selection');
    view.enter(PROMPT);
    entitled = false;
    sendFromView(); await until(() => /model is no longer available/i.test(view.state().error||''),'revalidate entitlement immediately before sending');
    assert.deepEqual(f.provider,[]);
    assert.deepEqual(f.children,[]);
    assert.equal(view.get('prompt').value,PROMPT,'no automatic fallback or resend');
    await until(() => view.get('send').disabled && !view.state().auth.model,'stale model is deselected');
    entitled = true;
    assert.deepEqual(f.provider,[],'entitlement recovery does not replay a stale Send');
    view.click('selectModel'); await until(() => view.state().auth.model === MODEL_B && !view.get('send').disabled,'explicit model reselection');
    sendFromView();
    await until(() => view.state().entries?.at(-1)?.text === REPLY && !view.state().busy,'first chat reply',6000);
    await controller.store?.running;
    assert.equal(view.get('messages').textContent.includes(REPLY),true);
    assert.equal(f.provider.length,1);
    assert.equal(f.children.length,1);
    const sent = f.provider[0].payload;
    assert.equal(sent.base_url,SITE+'/api/v1');
    assert.equal(sent.api_key,ACCESS);
    assert.equal(sent.model,MODEL_B);
    assert(sent.messages.at(-1).content.startsWith(PROMPT));
    assert(sent.messages.at(-1).content.includes(SELECTION));
    assert.equal(view.outbound.filter(x => x.type === 'send').length,4);
    assert(!view.outbound.some(x => Object.hasOwn(x,'api_key')));
    const priorPresentation = presentation(view.state(),'private');
    view.close(); controller.dispose();

    // Same isolated profile after a new controller, not a real editor restart.
    // The new process must not open the approval browser or send on its own.
    const before = f.http.length;
    const {view:reopened} = await f.start();
    await f.waitStatus(reopened,'signedIn');
    await until(() => reopened.state().historyMode==='private' && reopened.state().entries?.at(-1)?.text===REPLY,
      'same saved sign-in restores the scoped transcript');
    const resumed = presentation(reopened.state(),'private');
    assert.notEqual(resumed.historyViewId,priorPresentation.historyViewId,'a new view must reject previous view actions');
    assert.equal(reopened.state().auth.model,MODEL_B);
    assert.equal(reopened.state().entries.at(-1).text,REPLY);
    assert.equal(f.provider.length,1);
    assert.equal(f.children.length,1);
    assert.equal(f.opens.length,1);
    assert.equal(f.http.length,before,'reopen is a local SecretStorage restore, not a network action');
    f.clock.advance(tokens.expiresIn * 1000);
    f.chooser = items => items.find(x => matches(x,'Refresh account'));
    reopened.click('account');
    await until(() => f.http.slice(before).some(c => c.op === 'models' && c.args.accessToken === NEXT_ACCESS), 'explicit account action rotates expired local session');
    await f.waitStatus(reopened,'signedIn');
    assert(JSON.stringify([...f.secrets.values()]).includes(NEXT_REFRESH),'refreshed account is saved privately');
    assert.equal(reopened.get('accountLabel').textContent,tokens.label);
    assert.equal(reopened.get('plan').textContent,tokens.plan);
    assert.equal(reopened.state().auth.model,MODEL_B);
    assert.equal(f.provider.length,1);
    assert.equal(savedFixtureVault(f),vaultId,'token renewal does not create a new local vault');
    await until(() => reopened.state().historyMode==='private' && reopened.state().entries?.at(-1)?.text===REPLY,
      'token renewal retains the same scoped conversation');
    const activeAfterRefresh = presentation(reopened.state(),'private');

    f.chooser = items => {
      const signOut = items.find(x => matches(x,'Sign out') || matches(x,'Sign out of SleepyAI') ||
        /sign out/i.test(typeof x === 'string' ? x : x.label||''));
      assert(signOut,'account menu has explicit sign-out control'); return signOut;
    };
    f.confirmation = args => {
      assert.equal(args[0],'Sign out of SleepyCode?');
      assert.equal(args[1].modal,true);
      assert.match(args[1].detail,/export any private named threads/i);
      return args.find(x => x === 'Sign out of this extension');
    };
    const priorFrames = reopened.frames.length;
    reopened.click('account'); await f.waitStatus(reopened,'signedOut');
    assert.equal(reopened.get('authGate').hidden,false);
    assert.equal(reopened.get('dock').hidden,true);
    assert.notEqual(reopened.maybe('openLocal')?.hidden,false,'signed-out view cannot open another sign-in’s transcript');
    assert.equal(reopened.get('thread').hidden,true);
    assert.equal(reopened.get('messages').textContent.includes(REPLY),false,'sign-out removes the reply from the DOM, not only visual display');
    assert.deepEqual(reopened.state().entries??[],[]);
    const locked = presentation(reopened.state(),'locked');
    assert.notEqual(locked.historyViewId,activeAfterRefresh.historyViewId,'sign-out invalidates the old view authority');
    assert(locked.historyEpoch>activeAfterRefresh.historyEpoch);
    const lock = reopened.frames.findIndex((frame,i) => i>=priorFrames && frame.type==='state' && frame.auth?.status==='signedOut');
    assert(lock>=priorFrames,'a signed-out state was posted for this sign-out');
    assert(!JSON.stringify(reopened.frames.slice(lock)).includes(REPLY),'no old reply is sent after the history lock');
    assert.equal(f.secrets.size,0);
    assert.equal(f.provider.length,1);
    assert.equal(f.opens.length,1);
    const afterVault = f.vault.length, afterAccount = f.http.length;
    reopened.act({type:'send',threadId:0,text:PROMPT,...activeAfterRefresh});
    await wait(25);
    assert.equal(f.vault.length,afterVault,'a stale view Send cannot access credentials');
    assert.equal(f.http.length,afterAccount);
    assert.equal(f.provider.length,1,'a stale view Send cannot replay a request');
    assert.deepEqual(reopened.state().entries??[],[]);
    assert(!JSON.stringify({frames:[...view.frames,...reopened.frames],outbound:[...view.outbound,...reopened.outbound],providers:f.provider.map(p=>p.payload)})
      .includes(vaultId),'the vault ID stays outside the renderer and model');
    await f.cleanSurfaces();

    const after = f.http.length;
    const {view:afterSignOut} = await f.start();
    await f.waitStatus(afterSignOut,'signedOut');
    assert.equal(f.http.length,after);
    assert.deepEqual(afterSignOut.state().entries??[],[]);
    assert.equal(afterSignOut.get('messages').textContent.includes(REPLY),false);
    assert.notEqual(afterSignOut.maybe('openLocal')?.hidden,false);
    assert(!JSON.stringify(afterSignOut.frames).includes(REPLY),'restart without a saved sign-in does not replay history');
  });
});
