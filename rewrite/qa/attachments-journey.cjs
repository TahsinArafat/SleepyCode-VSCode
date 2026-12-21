'use strict';
// Actual extension Controller, attachment guard, and native chat process.
// Disposable synthetic files and fake VS Code APIs, account, and model only.
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');

const root = path.resolve(__dirname, '../..');
const bin = path.resolve(process.env.SLEEPYCODE_TEST_BINARY ||
  path.join(root, 'rewrite/core/target/release', process.platform === 'win32' ? 'sleepycore.exe' : 'sleepycore'));
const baseLoad = Module._load;
let Controller;
try {
  Module._load = function (name, ...args) {return name === 'vscode' ? {} : baseLoad.call(this,name,...args);};
  ({ Controller } = require('../host/extension.cjs'));
} finally {Module._load = baseLoad;}
const realBridge = require('../host/bridge.cjs');
const { PrivateSpace } = require('../host/private-space.cjs');
const fixtureRead = fs.readFile;
const fetch = globalThis.fetch, accountWire = realBridge.account, inferenceWire = realBridge.inference;
const networkForbidden = () => assert.fail('Real network/account access is outside this fixture.');
globalThis.fetch = realBridge.account = realBridge.inference = networkForbidden;
after(() => {globalThis.fetch = fetch; realBridge.account = accountWire; realBridge.inference = inferenceWire;});

const VAULT_A = 'aa000000-aaaa-4bbb-8ccc-000000000001';
const VAULT_B = 'bb000000-aaaa-4bbb-9ccc-000000000002';
const RECENT = 'rust-conversation-v1.json';
const OLD_MARKER = 'sleepycoderust.activeThread.v1';
const OLD_THREAD = 73;
const LEGACY = 'FICTIONAL_SHARED_ATTACHMENT_CHAT';
const MODEL = 'fixture/review';
const OTHER_MODEL = 'fixture/review-next';
const TOKEN = 'synthetic_approved_provider_token';
const BASE = 'https://www.sleepyai.org/api/v1';
const DEST = BASE+'/chat/completions';
const SAMPLE = 'const reviewedQaMarker = "বাংলা";\n// A synthetic workspace file.\n';
const GUIDE = '# Synthetic guide\nOnly the selected file should leave on Send.\n';
const CHANGED = 'const qaFileWasChangedAfterReview = true;\n';
const OUTSIDE = 'Synthetic file outside the workspace; must never be read.\n';
const PROMPT = 'What does the selected fixture say?';
const FOLLOWUP = 'Answer using only this message and prior replies.';
const FENCE = String.fromCharCode(96).repeat(3);
const REPLY = FENCE+'js\nconst reviewOnlyAnswer = 42;\n'+FENCE;
const REPLY2 = 'A second synthetic answer.';
const APPROVE = 'Attach these files';
const REVIEW_SCHEME = 'sleepycoderust-attachment-review';
const MODEL_QUESTION = 'A prompt which must not enter the paid model.';
const copy = x => structuredClone(x);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes,no) => {resolve = yes; reject = no;});
  return {resolve,reject,promise};
}
async function until(fn, label, max = 4000) {
  const end = performance.now()+max;
  while (!fn()) {
    if (performance.now()>end) throw Error('Timed out: '+label);
    await wait(5);
  }
}
const localUri = p => {
  const u = pathToFileURL(p);
  return {scheme:'file',authority:'',fsPath:p,path:p,query:'',fragment:'',toString:() => u.href};
};
function virtualUri(value) {
  const o = typeof value === 'string' ? new URL(value) : value;
  const scheme = o.scheme || o.protocol.slice(0,-1), authority = o.authority || o.host || '';
  const p = o.path || o.pathname || '/';
  const query = o.query || o.search?.slice(1) || '', fragment = o.fragment || o.hash?.slice(1) || '';
  return {scheme,authority,path:p,fsPath:p,query,fragment,
    toString:() => scheme+':'+(authority ? '//'+authority : '')+p+(query?'?'+query:'')+(fragment?'#'+fragment:'')};
}
class Emitter {
  constructor() {
    this.listeners = new Set();
    this.event = fn => {this.listeners.add(fn);return {dispose:() => this.listeners.delete(fn)};};
  }
  fire(v) {for (const fn of this.listeners) fn(v);}
  dispose() {this.listeners.clear();}
}
class TabInputText {constructor(uri) {this.uri = uri;}}
function makeView() {
  let receiver, dispose, visibility;
  const stateFrames = [];
  const state = () => stateFrames.findLast(m => m.type === 'state');
  const view = {
    visible:true,
    onDidDispose(fn) {dispose = fn;return {dispose(){}};},
    onDidChangeVisibility(fn) {visibility = fn;return {dispose(){}};},
    webview:{
      cspSource:'https://editor.fixture.invalid',
      asWebviewUri:u => ({toString:() => 'https://editor.fixture.invalid/'+path.basename(u.fsPath)}),
      onDidReceiveMessage(fn) {receiver = fn; return {dispose(){}};},
      postMessage(m) {
        stateFrames.push(copy(m));
        if (m.type === 'captureDraft') queueMicrotask(() => {
          const live = state();
          if (view.visible && m.historyViewId === live?.historyViewId && m.historyEpoch === live?.historyEpoch && m.threadId === live?.threadId)
            receiver?.({type:'draftSnapshot',nonce:m.nonce,threadId:m.threadId,historyViewId:live.historyViewId,historyEpoch:live.historyEpoch,text:''});
        });
        return Promise.resolve(true);
      }
    }
  };
  return {
    view,frames:stateFrames,
    state,
    send(m, stamp=state()) {
      assert(receiver,'dashboard webview callback is registered');
      receiver({threadId:stamp?.threadId??0,historyViewId:stamp?.historyViewId,historyEpoch:stamp?.historyEpoch,...m});
    },
    hide() {view.visible=false; visibility?.();},
    close:() => dispose?.()
  };
}

async function withFixture(run) {
  const d = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'sleepy-review-qa-'));
  const project = path.join(d,'workspace'), storage = path.join(d,'storage');
  const vaults = [new PrivateSpace(storage,VAULT_A),new PrivateSpace(storage,VAULT_B)];
  const oldPath = path.join(storage,RECENT), oldAccess = [];
  const oldRecord = JSON.stringify({entries:[{role:'user',text:LEGACY}],omitted:0,busy:false});
  const files = {
    source:path.join(project,'document.ts'), guide:path.join(project,'guide.md'), data:path.join(project,'example.json'),
    extra:path.join(project,'extra.txt'), large:path.join(project,'large.txt'), hidden:path.join(project,'.fixture','secret.txt'),
    halfA:path.join(project,'half-a.txt'),halfB:path.join(project,'half-b.txt'),
    credential:path.join(project,'settings-example.txt'),
    outside:path.join(d,'outside.txt'), linked:path.join(project,'linked.txt')
  };
  const watchers = [], dialogs = [], viewDocuments = [], tabs = [], closedTabs = [], watcherRemovers = [];
  const opened = [], pickers = [], upstream = [], native = [], providers = new Map(), memento = new Map();
  const workspaceDocuments = [], views = [];
  let controller, credentials=0;
  let identity = {}, scope = VAULT_A, model = MODEL, connected = true;
  memento.set(OLD_MARKER,OLD_THREAD);
  await Promise.all([fs.mkdir(path.dirname(files.hidden),{recursive:true}),fs.mkdir(storage,{mode:0o700})]);
  await fs.writeFile(oldPath,oldRecord,{mode:0o600});
  await Promise.all([
    fs.writeFile(files.source,SAMPLE),fs.writeFile(files.guide,GUIDE),fs.writeFile(files.data,'{"synthetic":true}\n'),
    fs.writeFile(files.extra,'fixture\n'),fs.writeFile(files.large,'x'.repeat(16*1024+1)),
    fs.writeFile(files.hidden,'synthetic (excluded) hidden file\n'),fs.writeFile(files.outside,OUTSIDE),
    fs.writeFile(files.halfA,'a'.repeat(8192)),fs.writeFile(files.halfB,'b'.repeat(8192)),
    fs.writeFile(files.credential,'api_key = "SYNTHETIC_NOT_AN_API_KEY_DO_NOT_USE"\n')
  ]);
  await fs.symlink(files.outside,files.linked);
  const account = {
    ready:async () => {},
    snapshot:() => connected ? {status:'signedIn',method:'account',label:'Fixture account',model} : {status:'signedOut',method:'account'},
    historyScope:() => connected ? scope : undefined,
    binding:() => connected ? identity : undefined,
    async credentials() {
      credentials++; assert(connected && model);
      if (f.credentialBehavior) await f.credentialBehavior();
      return {apiKey:TOKEN,model};
    },
    dispose(){}
  };
  const f = {
    d,project,storage,vaults,files,opened,dialogs,viewDocuments,tabs,closedTabs,pickers,upstream,native,workspaceDocuments,views,account,watchers,
    get credentials(){return credentials;},
    chosen:undefined, decision:undefined, approveSwitch:false, pickerBehavior:undefined, warningBehavior:undefined, chooserBehavior:undefined,
    credentialBehavior:undefined,
    setModel:value => {model = value;},
    swapAccount:() => {scope=VAULT_B;identity={};controller.post();},
    disconnect:() => {connected=false;identity={};controller.post();},
    contentReads:() => opened.filter(x => ['open','readFile'].includes(x.op)),
    abs:paths => paths.map(k => localUri(files[k])),
    async openView() {
      const w = makeView(); views.push(w); controller.resolveWebviewView(w.view); w.send({type:'ready'});
      await until(() => w.state()?.historyMode==='private' && !!w.state().historyViewId, 'initial private sidebar state');
      assert(![VAULT_A,VAULT_B].includes(w.state().historyViewId),'renderer receipt is not the grant UUID');
      return w;
    },
    async idle() {await until(() => !controller.attaching && !controller.fileRefs?.operation && !controller.job, 'controller is idle'); await wait(12);},
    async attach(w, options={}) {
      const n = pickers.length;
      if (options.choice !== undefined) f.chosen = f.abs(options.choice);
      if (options.decision !== undefined) f.decision = options.decision;
      w.send({type:'attachFiles',threadId:w.state().threadId,...options.overrides});
      if (options.expectPicker !== false) await until(() => pickers.length > n,'native OS picker requested');
    },
    async stage(w, choice=['source','guide']) {
      await f.attach(w,{choice,decision:APPROVE});
      await until(() => !!w.state()?.fileContext?.id, 'successful attachment metadata posted');
      await f.idle();
      return w.state().fileContext.id;
    },
    async saved() {
      await controller.store?.running;
      return JSON.parse(await fixtureRead(path.join(vaults[0].path,RECENT),'utf8'));
    },
    async assertNoFileLeak() {
      const disk = [];
      const walk = async where => {
        for (const x of await fs.readdir(where,{withFileTypes:true}).catch(e => {if (e.code === 'ENOENT') return []; throw e;})) {
          const p = path.join(where,x.name);
          if (x.isDirectory()) await walk(p); else if (x.isFile()) disk.push(await fs.readFile(p,'utf8'));
        }
      };
      for (const vault of vaults) await walk(vault.path);
      const state = JSON.stringify(views.flatMap(x => x.frames));
      for (const marker of [VAULT_A,VAULT_B,LEGACY]) assert(!state.includes(marker),'grant or old chat never enters renderer state');
      assert(!JSON.stringify(upstream).includes(LEGACY),'model must not receive old shared chat');
      assert.deepEqual(oldAccess,[],'old storage was never accessed by Controller');
      assert.equal(await fixtureRead(oldPath,'utf8'),oldRecord,'old storage remains untouched');
      assert.equal(memento.get(OLD_MARKER),OLD_THREAD,'old thread marker remains untouched');
      for (const value of [SAMPLE,GUIDE,OUTSIDE,CHANGED,TOKEN,files.source,project]) {
        // Test both encoded forms and real UTF-8 file bytes in local state.
        assert(!state.includes(value) && !state.includes(JSON.stringify(value).slice(1,-1)), 'private inputs are not sent to the sidebar');
        assert(disk.every(x => !x.includes(value) && !x.includes(JSON.stringify(value).slice(1,-1))), 'private inputs are not stored in chat history');
      }
    }
  };
  const sdk = f.sdk = {
    EventEmitter:Emitter,TabInputText,
    Uri:{file:localUri,parse:virtualUri,from:virtualUri,joinPath:(u,...bits) => localUri(path.join(u.fsPath,...bits))},
    env:{openExternal:networkForbidden},
    languages:{async setTextDocumentLanguage(doc,language) {doc.languageId=language;return doc;}},
    workspace:{
      isTrusted:true,workspaceFolders:[{uri:localUri(project),name:'fixture'}],textDocuments:workspaceDocuments,
      getConfiguration:()=>({get:(_k,fallback) => fallback}),
      getWorkspaceFolder(u) {
        if (u?.scheme !== 'file') return;
        const sub = path.relative(project,u.fsPath);
        if (sub && !sub.startsWith('..'+path.sep) && sub !== '..' && !path.isAbsolute(sub))
          return {uri:localUri(project),name:'fixture'};
      },
      registerTextDocumentContentProvider(s,provider) {providers.set(s,provider); return {dispose(){providers.delete(s);}};},
      async openTextDocument(u) {
        assert.equal(u?.scheme,REVIEW_SCHEME,'preview a native virtual document, never open a real document');
        const p = providers.get(u.scheme); assert(p,'preview registered a real document provider');
        const text = await p.provideTextDocumentContent(u);
        assert.equal(typeof text,'string');
        return {uri:u,getText:() => text,languageId:'plaintext',isDirty:false,isClosed:false};
      }
    },
    window:{
      tabGroups:{
        get all() {return [{tabs}];},
        async close(tabOrTabs) {
          for(const tab of Array.isArray(tabOrTabs) ? tabOrTabs : [tabOrTabs]) {
            assert.equal(tab.input?.uri?.scheme,REVIEW_SCHEME,'never close another tab in the editor');
            assert(tabs.includes(tab)); tabs.splice(tabs.indexOf(tab),1); closedTabs.push(tab);
          }
          return true;
        }
      },
      async showOpenDialog(opts) {
        pickers.push(opts); return f.pickerBehavior ? f.pickerBehavior(opts) : f.chosen;
      },
      async showTextDocument(doc,opts) {
        assert.equal(doc.uri?.scheme,REVIEW_SCHEME);
        assert.equal(doc.languageId,'plaintext');
        const tab = {input:new TabInputText(doc.uri)}; tabs.push(tab);
        viewDocuments.push({text:doc.getText(),opts,uri:doc.uri.toString()});
        return {document:doc};
      },
      async showWarningMessage(...args) {
        dialogs.push(args);
        if (args.includes(APPROVE)) {
          assert(tabs.length && viewDocuments.length,'data and destination must be visible before approval dialog');
          const review = viewDocuments.at(-1).text;
          assert(review.includes(DEST),'exact locked endpoint is in read-only preview');
          assert(review.includes(model),'model is in the preview');
          if (f.warningBehavior) return f.warningBehavior(args);
          return f.decision;
        }
        if (args.includes('Switch conversation') && f.approveSwitch) return 'Switch conversation';
        return undefined;
      },
      async showInformationMessage(...args) {dialogs.push(args);},
      async showErrorMessage(...args) {dialogs.push(args);},
      async showQuickPick(items,opts) {
        const list = await items;
        dialogs.push([opts?.title,list]);
        return f.chooserBehavior?.(list,opts);
      }
    },
    commands:{async executeCommand(cmd) {assert.fail('No edit, shell or external command expected: '+cmd);}}
  };
  const active = {
    get:(k,b) => memento.has(k) ? memento.get(k) : b,
    async update(k,v) {if(v===undefined)memento.delete(k);else memento.set(k,v);}
  };
  const context = {
    extensionPath:root,extensionUri:localUri(root),storageUri:localUri(storage),
    globalState:active,workspaceState:active,
    secrets:{async get(){assert.fail('Fixture should use only the supplied mock account.');}},
  };
  // Observe only calls addressed to this disposable workspace or its fake
  // outside file. Testing neither scans nor examines a real workspace.
  for (const op of ['open','lstat','stat','readFile','realpath','readdir']) {
    const original = fs[op];
    fs[op] = function (p,...a) {
      if (p===oldPath) oldAccess.push(op);
      if (typeof p === 'string' && (p === project || p.startsWith(project+path.sep)||p === files.outside))
        opened.push({op,p});
      return original.call(fs,p,...a);
    };
    watcherRemovers.push(() => {fs[op] = original;});
  }
  try {
    controller = f.controller = new Controller(context,sdk,{
      bin,account,bridge:{
        Bridge:class extends realBridge.Bridge {
          constructor(p) {assert.equal(p,bin);super(p);native.push(this);}
          async request(op,args) {
            const event={op,args:copy(args)}; watchers.push(event);
            event.result = await super.request(op,args); return event.result;
          }
        },
        async inference(p,payload,signal) {
          assert.equal(p,bin); assert(!signal.aborted);
          upstream.push(copy(payload));
          return upstream.length===1 ? REPLY : REPLY2;
        }
      }
    });
    const web = await f.openView();
    await run(f,web);
  } finally {
    for (const remove of watcherRemovers) remove();
    for (const v of views) v.close();
    controller?.dispose();
    for (const p of native) p.close();
    await controller?.store?.running?.catch(() => {});
    await fs.rm(d,{recursive:true,force:true});
  }
}

test('real picker, exact read-only review, separate Send and one-shot context', async () => {
  await withFixture(async (f,w) => {
    assert.deepEqual(f.opened,[]);
    assert.equal(f.credentials,0);
    assert.deepEqual(f.upstream,[]);
    assert.deepEqual(f.native,[]);
    const picker = deferred(), confirmation = deferred();
    const unrelatedTab = {input:new TabInputText(localUri(f.files.guide))};
    f.tabs.push(unrelatedTab);
    f.pickerBehavior = () => picker.promise;
    f.warningBehavior = () => confirmation.promise;
    await f.attach(w,{overrides:{files:[localUri(f.files.outside)]}});
    assert.equal(f.pickers[0].canSelectMany,true);
    assert.deepEqual(f.opened,[],'no file I/O before native picker explicitly chooses paths');
    assert.equal(f.viewDocuments.length,0);
    assert.equal(f.credentials,0);
    assert.deepEqual(f.upstream,[]);
    assert.deepEqual(f.native,[]);
    picker.resolve(f.abs(['source','guide']));
    await until(() => f.dialogs.some(args => args.includes(APPROVE)), 'native reviewed data and destination get an explicit approval choice');
    const preview = f.viewDocuments.at(-1).text;
    assert(preview.includes(SAMPLE) && preview.includes(GUIDE),'exact bytes, including Unicode, are shown before approval');
    assert(preview.includes('document.ts') && preview.includes('guide.md'),'file labels visible in review');
    assert(preview.includes(DEST) && preview.includes('Account: Fixture account'),'right origin, endpoint, account and model');
    assert(!preview.includes(f.project));
    assert(!f.contentReads().some(x => x.p === f.files.outside),'ignore paths sent by the webview');
    assert.equal(f.credentials,0);
    assert.deepEqual(f.upstream,[]);
    assert.deepEqual(f.native,[]);
    assert(!w.state().fileContext?.id,'not yet approved');
    // Composer activation while a review awaits consent must not silently send
    // the prompt without its file. This is a policy check, with no real gateway.
    w.send({type:'send',threadId:0,text:MODEL_QUESTION});
    await wait(20);
    assert.deepEqual(f.upstream,[]);
    assert.deepEqual(f.native,[]);
    confirmation.resolve(APPROVE);
    await until(() => !!w.state().fileContext?.id,'publish bounded approved handles');
    await f.idle();
    const meta = w.state().fileContext;
    assert.match(meta.id,/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    assert.deepEqual(Object.keys(meta).sort(),['bytes','count','id','intent','names']);
    assert.equal(meta.intent,'read','a read-only attachment cannot request edit proposals');
    assert.equal(meta.count,2);
    assert(meta.bytes >= Buffer.byteLength(SAMPLE)+Buffer.byteLength(GUIDE) && meta.bytes <= 16*1024);
    assert.deepEqual([...meta.names].sort(),['document.ts','guide.md']);
    assert.equal(f.closedTabs.length,1);
    assert.deepEqual(f.tabs,[unrelatedTab],'close only the dedicated review tab after consent');
    assert.equal(f.credentials,0);
    assert.deepEqual(f.upstream,[]);
    assert.deepEqual(f.native,[]);
    await f.assertNoFileLeak();

    // A stale or missing handle cannot downgrade this into a paid plain send.
    for (const fileId of [undefined,'00000000-1111-4222-8333-444444444444']) {
      w.send({type:'send',threadId:0,text:MODEL_QUESTION,fileId});
      await f.idle();
      assert.deepEqual(f.upstream,[]);
      assert.deepEqual(f.native,[]);
    }
    w.send({type:'send',threadId:0,fileId:meta.id,text:PROMPT});
    await until(() => w.state().entries?.at(-1)?.text === REPLY && !w.state().busy,'native chat stores accepted read-only reply',7000);
    assert((await f.saved()).entries.some(item => item.text===REPLY),'the completed reply persisted inside the account vault');
    assert.equal(f.upstream.length,1);
    assert.equal(f.upstream[0].base_url,BASE);
    assert.equal(f.upstream[0].api_key,TOKEN);
    assert.equal(f.upstream[0].model,MODEL);
    const sent = JSON.stringify(f.upstream[0].messages);
    for (const x of [PROMPT,SAMPLE,GUIDE,'document.ts','guide.md']) assert(sent.includes(JSON.stringify(x).slice(1,-1)));
    assert(!sent.includes(f.project) && !sent.includes(OUTSIDE));
    const begin = f.watchers.find(x => x.op==='begin');
    assert.equal(typeof begin?.args?.read_only_context,'string');
    assert(!begin.args.context,'a reviewed file never becomes editable selection');
    assert.equal(meta.bytes,Buffer.byteLength(begin.args.read_only_context),'combined cap includes file names and separators');
    assert(preview.endsWith(begin.args.read_only_context),'the exact file frame read in the native preview reaches native chat, byte for byte');
    assert(w.state().entries.at(-1).text.startsWith(FENCE));
    assert(!Object.hasOwn(f.watchers.find(x => x.op==='finish').result,'replacement'),'Rust refuses to offer an edit for file-only context');
    assert.equal(w.state().canApply,false,'even a fenced answer must not create an edit');
    assert(!w.state().proposalId);
    assert(!w.state().fileContext?.id,'first successful begin consumes staged context');
    await f.assertNoFileLeak();

    // Old attachment IDs must not be accepted when no current ID exists.
    w.send({type:'send',threadId:0,fileId:meta.id,text:MODEL_QUESTION});
    await f.idle(); assert.equal(f.upstream.length,1);
    w.send({type:'send',threadId:0,text:FOLLOWUP});
    await until(() => w.state().entries?.at(-1)?.text === REPLY2 && !w.state().busy,'plain follow-up');
    assert((await f.saved()).entries.some(item => item.text===REPLY2),'follow-up persisted inside the same account vault');
    assert.equal(f.upstream.length,2);
    const next = JSON.stringify(f.upstream[1].messages);
    for (const x of [SAMPLE,GUIDE,'document.ts','guide.md',f.project]) assert(!next.includes(JSON.stringify(x).slice(1,-1)));
    assert(!w.state().canApply);
    await f.assertNoFileLeak();
  });
});

test('trust, picker cancellation, review cancellation and file restrictions never trigger chat', async () => {
  await withFixture(async (f,w) => {
    f.sdk.workspace.isTrusted = false;
    await f.attach(w,{expectPicker:false});
    await f.idle();
    assert.equal(f.pickers.length,0);
    assert.deepEqual(f.opened,[]);
    f.sdk.workspace.isTrusted = true;
    f.setModel(undefined);
    await f.attach(w,{expectPicker:false});await f.idle();
    assert.equal(f.pickers.length,0);
    assert.deepEqual(f.opened,[]);
    f.setModel(MODEL);
    f.disconnect();
    await f.attach(w,{expectPicker:false});await f.idle();
    assert.equal(f.pickers.length,0);
    assert.deepEqual(f.opened,[]);
  });
  await withFixture(async (f,w) => {
    w.send({type:'attachFiles',threadId:44});
    await f.idle();
    assert.equal(f.pickers.length,0);
    assert.deepEqual(f.opened,[]);
    await f.attach(w);await f.idle();
    assert.equal(f.viewDocuments.length,0,'picker dismissed without preview');
    assert.deepEqual(f.opened,[]);
    await f.attach(w,{choice:['source'],decision:'Cancel'});await f.idle();
    assert.equal(f.viewDocuments.length,1);
    assert(!w.state().fileContext?.id,'review dismissed without staging');
    assert.deepEqual(f.upstream,[]);
    assert.equal(f.credentials,0);
    for (const choice of [['hidden'],['outside'],['linked'],['large'],['credential'],['halfA','halfB'],['source','guide','data','extra']]) {
      await f.attach(w,{choice,decision:APPROVE});await f.idle();
      assert.equal(f.viewDocuments.length,1,'disallowed selection has no preview: '+choice.join(','));
      assert(!w.state().fileContext?.id,'disallowed files never stage');
    }
    assert(!f.contentReads().some(x => x.p===f.files.outside||x.p===f.files.hidden));
    assert.deepEqual(f.native,[]);
    assert.deepEqual(f.upstream,[]);
    assert.equal(f.credentials,0);
    const id = await f.stage(w,['source','guide','data']);
    assert.equal(w.state().fileContext.count,3);
    assert.equal(typeof id,'string');
    assert.deepEqual(f.upstream,[]);
    await f.assertNoFileLeak();
  });
});

for (const [name,change] of [
  ['modified file',async f => fs.writeFile(f.files.source,CHANGED)],
  ['unsaved document',async f => f.workspaceDocuments.push({uri:localUri(f.files.source),isDirty:true,isClosed:false})],
  ['account change',async f => f.swapAccount()],
  ['model change',async f => f.setModel(OTHER_MODEL)],
  ['lost trust',async f => {f.sdk.workspace.isTrusted=false;}],
  ['sign-out',async f => f.disconnect()]
]) {
  test('approved files cannot enter a request after '+name, async () => {
    await withFixture(async (f,w) => {
      const id = await f.stage(w,['source']);
      const receipt = w.state();
      await change(f);
      w.send({type:'send',threadId:0,fileId:id,text:MODEL_QUESTION},receipt);
      await f.idle();
      assert.deepEqual(f.upstream,[]);
      assert.deepEqual(f.native,[]);
      await f.assertNoFileLeak();
    });
  });
}

for (const [name,change] of [
  ['the approved file changes',async f => fs.writeFile(f.files.source,CHANGED)],
  ['the sidebar is hidden',async (_f,w) => w.hide()]
]) {
  test('while authorization is waiting, block inference if '+name,async () => {
    await withFixture(async (f,w) => {
      const fileId = await f.stage(w,['source']);
      const authorization = deferred();
      f.credentialBehavior = () => authorization.promise;
      w.send({type:'send',threadId:0,fileId,text:MODEL_QUESTION});
      await until(() => f.credentials === 1,'mock account authorization began and is still pending');
      await change(f,w); authorization.resolve();
      await f.idle();
      assert.equal(f.upstream.length,0,'stale review must not cause a paid call');
      assert(!f.controller.worker,'discard any native provisional turn');
      assert.deepEqual(w.state().entries,[],'no phantom turn appears in the conversation');
      const stored = await fs.readdir(f.vaults[0].path).catch(e => {if(e.code==='ENOENT')return [];throw e;});
      assert.equal(stored.length,0,'no phantom turn written to disk');
      await f.assertNoFileLeak();
    });
  });
}

test('closing the sidebar before picker completion never reads a late selection', async () => {
  await withFixture(async (f,w) => {
    const pending = deferred();
    f.pickerBehavior = () => pending.promise;
    await f.attach(w);
    w.hide(); pending.resolve(f.abs(['source']));
    await f.idle();
    assert.deepEqual(f.contentReads(),[]);
    assert.equal(f.viewDocuments.length,0);
    assert(!w.state()?.fileContext?.id);
    assert.equal(f.credentials,0);
    assert.deepEqual(f.upstream,[]);
  });
});

test('replace marks old IDs stale and remove leaves no active attachment',async () => {
  await withFixture(async (f,w) => {
    const first = await f.stage(w,['source']);
    f.chooserBehavior = list => list.find(x => x === 'Replace attached files');
    const pickerCount = f.pickers.length;
    f.chosen = f.abs(['guide']);
    w.send({type:'attachFiles',threadId:0});
    await until(() => f.pickers.length > pickerCount,'replacement explicitly uses picker');
    await until(() => w.state().fileContext?.id && w.state().fileContext.id !== first,'recognized fresh reviewed ID');
    await f.idle();
    assert.deepEqual(w.state().fileContext.names,['guide.md']);
    w.send({type:'send',threadId:0,fileId:first,text:MODEL_QUESTION});
    await f.idle();
    assert.deepEqual(f.upstream,[]);
    f.chooserBehavior = list => list.find(x => x === 'Remove attached files');
    const oldPicker = f.pickers.length;
    w.send({type:'attachFiles',threadId:0});
    await until(() => !w.state().fileContext?.id,'remove active reference');
    assert.equal(f.pickers.length,oldPicker);
    await f.idle();
    assert.deepEqual(f.upstream,[]);
    assert.equal(f.credentials,0);
    await f.assertNoFileLeak();
  });
});

test('stale review and view disposal do not approve old bytes', async () => {
  await withFixture(async (f,w) => {
    const pending = deferred();
    f.warningBehavior = () => pending.promise;
    await f.attach(w,{choice:['source']});
    await until(() => f.dialogs.some(a => a.includes(APPROVE)),'first approval prompt');
    f.swapAccount();pending.resolve(APPROVE);
    await f.idle();
    assert(!w.state().fileContext?.id,'account changed before click');
    f.warningBehavior = undefined;
    const id = await f.stage(w,['source']);
    w.hide();
    await until(() => !w.state().fileContext?.id,'hiding the sidebar drops its files');
    w.send({type:'send',threadId:0,fileId:id,text:MODEL_QUESTION});
    await f.idle();
    w.close();
    const next = await f.openView();
    assert(!next.state().fileContext?.id,'candidate cannot survive renderer disposal');
    assert.equal(f.credentials,0);
    assert.deepEqual(f.upstream,[]);
    assert.deepEqual(f.native,[]);
    await f.assertNoFileLeak();
  });
});

test('switching to a local named thread drops approved workspace files', async () => {
  await withFixture(async (f,w) => {
    const id = await f.stage(w,['source']);
    f.approveSwitch = true;
    assert.equal(await f.controller.switchThread(-1,'Synthetic next thread'),true);
    await until(() => w.state().threadId>0,'native named thread switched');
    assert(!w.state().fileContext?.id,'previous workspace files not staged in next thread');
    w.send({type:'send',threadId:w.state().threadId,fileId:id,text:MODEL_QUESTION});
    await f.idle();
    assert.deepEqual(f.upstream,[]);
    assert.deepEqual(f.native,[]);
    await f.assertNoFileLeak();
  });
});
