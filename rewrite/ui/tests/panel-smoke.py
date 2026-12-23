#!/usr/bin/env python3
"""Exercise the production webview assets offline in Chromium (test-only Playwright).
Run: python3 rewrite/ui/tests/panel-smoke.py [--screenshots /tmp/sleepy-ui]
No installed extension, real VS Code profile, provider key or provider endpoint.
"""
import argparse
import http.server
import os
from pathlib import Path
import shutil
import subprocess
import threading
import time
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

UI = Path(__file__).resolve().parents[1]
MOCK = """(() => {
  const sent = [], scopeErrors = [];
  const unscoped=new Set(['ready','signIn','cancelSignIn','reopenSignIn','selectModel','account']);
  const authenticated={status:'signedIn',model:'fixture/model'};
  let historyEpoch=0, kind='locked';
  const scope=()=>({historyEpoch,historyViewId:'d0da6a4b-f723-4c2d-96a8-'+historyEpoch.toString(16).padStart(12,'0')});
  const dispatch = data => window.dispatchEvent(new MessageEvent("message", {data}));
  window.acquireVsCodeApi = () => Object.freeze({postMessage: m => {
    const active=scope();
    if(unscoped.has(m.type)? ('historyViewId' in m||'historyEpoch' in m||'threadId' in m):
       (m.historyViewId!==active.historyViewId||m.historyEpoch!==active.historyEpoch||!Number.isSafeInteger(m.threadId)))scopeErrors.push(m.type);
    sent.push(m);
  }});
  window.__fixture = {
    sent, scope, scopeErrors, frame:dispatch,
    state: args => {
      const auth=Object.hasOwn(args,'auth')?args.auth:authenticated;
      const mode=Object.hasOwn(args,'historyMode')?args.historyMode:(auth?.status==='signedIn'?'private':'locked');
      const next=auth?.status==='signedIn'?mode:'locked';
      if(args.rotateScope||next!==kind){historyEpoch++;kind=next;}
      const m=Object.assign({type:'state',busy:false,entries:[],threadId:0,auth,historyMode:mode},scope(),args);
      delete m.rotateScope; dispatch(m);
    },
    partial: args => dispatch(Object.assign({type:'partial'},scope(),args)),
    capture: args => dispatch(Object.assign({type:'captureDraft'},scope(),args))
  };
})();"""
NONCE = 'fixtureOnlyNonce0123456789'
COLORS = {
    'light': {'--vscode-sideBar-background':'#f7f8fa','--vscode-foreground':'#20232a','--vscode-descriptionForeground':'#555d67','--vscode-input-background':'#fff','--vscode-input-foreground':'#151a20','--vscode-input-placeholderForeground':'#58626a','--vscode-button-background':'#2461a0','--vscode-button-foreground':'#fff','--vscode-textLink-foreground':'#155ea0'},
    'dark': {'--vscode-sideBar-background':'#202124','--vscode-foreground':'#e9ebee','--vscode-descriptionForeground':'#adb3bc','--vscode-input-background':'#2b2d31','--vscode-button-background':'#3369a8','--vscode-button-foreground':'#fff','--vscode-textLink-foreground':'#9ac7ff'},
}
def make_html():
    task = """const {render}=require(process.argv[1]);process.stdout.write(render({scriptUri:'/panel.js',styleUri:'/panel.css',cspSource:"'self'",nonce:process.argv[2]}));"""
    return subprocess.check_output(['node','-e',task,str(UI/'template.cjs'),NONCE])

def run_browser(root, args):
    guard = {'html':make_html()}
    class Files(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path).path
            if path in ('/','/index.html'): data, mime = guard['html'], 'text/html'
            elif path in ('/panel.js','/panel.css'): data, mime = (UI/path[1:]).read_bytes(), 'text/javascript' if path.endswith('.js') else 'text/css'
            elif path == '/favicon.ico': self.send_response(204); self.end_headers(); return
            else: self.send_error(404); return
            self.send_response(200); self.send_header('Content-Type', mime+';charset=utf-8')
            self.send_header('Cache-Control','no-store'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
        def log_message(self,*args): pass
    server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Files)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    origin='http://127.0.0.1:'+str(server.server_port)
    count=0
    def expect(truth, detail):
        nonlocal count
        if not truth: raise AssertionError(detail)
        count+=1
    try:
        with sync_playwright() as pw:
            installed=os.environ.get('CHROMIUM_PATH') or next((str(x) for x in ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',shutil.which('chromium'),shutil.which('google-chrome')] if x and Path(x).is_file()),None)
            kw={'headless':True,'args':['--disable-background-networking','--disable-component-update','--disable-sync','--disable-default-apps','--no-first-run']}
            if installed: kw['executable_path']=installed
            browser=pw.chromium.launch(**kw)
            for width,height,theme in [(780,650,'light'),(310,620,'dark'),(200,330,'dark')]:
                context=browser.new_context(viewport={'width':width,'height':height},color_scheme=theme,reduced_motion='reduce',device_scale_factor=1,service_workers='block')
                if width==200: context.set_default_timeout(4000)
                page=context.new_page(); page.set_default_timeout(3500)
                remote=[]; errors=[]
                def routing(route):
                    if route.request.url.startswith(origin+'/'): route.continue_()
                    else: remote.append(route.request.url); route.abort()
                page.route('**/*',routing)
                page.on('pageerror', lambda e: errors.append(str(e)))
                page.add_init_script(MOCK); page.goto(origin,wait_until='load')
                page.evaluate('(tokens)=>{for(const [k,v] of Object.entries(tokens))document.documentElement.style.setProperty(k,v)}',COLORS[theme])
                if width==200: page.emulate_media(forced_colors='active')
                def strip_scope(m):
                    return {key:value for key,value in m.items() if key not in ('historyViewId','historyEpoch')}
                def sent():
                    return [strip_scope(r) for r in page.evaluate('window.__fixture.sent.filter(x=>x.type!=="draft")')]
                def scope():
                    return page.evaluate('window.__fixture.scope()')
                def raw(**kwargs): page.evaluate('x=>window.__fixture.frame(x)',kwargs)
                def until(predicate):
                    # Poll through Playwright's automation context; do not weaken production CSP for eval.
                    deadline=time.monotonic()+3.5
                    while time.monotonic()<deadline:
                        if page.evaluate(predicate): return
                        time.sleep(.025)
                    raise AssertionError('timed out waiting for fixture condition: '+predicate)
                def state(**kwargs): page.evaluate('x=>window.__fixture.state(x)',kwargs)
                def partial(**kwargs): page.evaluate('x=>window.__fixture.partial(x)',kwargs)
                def paint(): page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
                def geometry():
                    return page.evaluate("""() => {
                      const d=document.documentElement, f=document.getElementById('composer').getBoundingClientRect(), s=document.getElementById('send').getBoundingClientRect(), t=document.getElementById('threads').getBoundingClientRect();
                      return {width:d.clientWidth,scroll:d.scrollWidth,composer:f.right<=d.clientWidth && f.bottom<=d.clientHeight && f.left>=0,
                        send:s.width===0 || (s.left>=0 && s.right<=d.clientWidth),picker:t.left>=0 && t.right<=d.clientWidth,doc:d.scrollHeight<=d.clientHeight+1};
                    }""")
                def fits(where):
                    g=geometry(); expect(g['width']==g['scroll'] and g['composer'] and g['send'] and g['picker'] and g['doc'],where+': '+str(g))
                def image(name):
                    if args.screenshots:
                        args.screenshots.mkdir(exist_ok=True,parents=True)
                        page.screenshot(path=str(args.screenshots/(name+'.png')),animations='disabled')
                expect(sent()==[{'type':'ready'}], 'initial handshake only')
                page.evaluate('window.__fixture.capture({threadId:0,nonce:"c7e6074b-f723-4c2d-96a8-8064b4081d03"})')
                expect(sent()==[{'type':'ready'}], 'unready view cannot return a draft snapshot')
                raw(type='state',threadId=0,historyMode='private',auth={'status':'signedIn','model':'fixture/model'})
                expect(page.locator('#signIn').is_disabled() and page.locator('#prompt').is_disabled(),'no action before the first valid state')
                state(auth=None)
                expect(page.locator('#authGate').is_visible() and page.get_by_role('button',name='Sign in with SleepyAI').count()==1,'missing auth safely defaults to account onboarding')
                expect(page.locator('#dock').is_hidden() and page.locator('#send').is_disabled() and page.locator('#attachFiles').is_disabled() and page.locator('#prepareFileEdits').is_disabled() and page.locator('#configure').count()==0,'signed out has no active composer or API-key fallback')
                auth_rect=page.locator('#signIn').bounding_box()
                expect(auth_rect['x']>=0 and auth_rect['x']+auth_rect['width']<=width and auth_rect['y']+auth_rect['height']<=height,'primary sign-in button fits narrow viewport')
                image('onboarding-'+str(width)+'-'+theme)
                state(auth={'status':'checking'}); expect(page.locator('#authTitle').inner_text().startswith('Checking') and page.locator('#signIn').is_hidden(),'checking is not authenticated or a fake action')
                state(auth={'status':'signedOut'}); page.locator('#signIn').focus(); page.keyboard.press('Enter')
                expect(sent()[-1]=={'type':'signIn'},'native sign-in requested via keyboard without URL or key')
                state(auth={'status':'signingIn','userCode':'AB-CDEFG','canReopen':True,'accessToken':'never-display-this','deviceCode':'also-not-visible'})
                expect(page.locator('#challenge').is_visible() and page.locator('#userCode').inner_text()=='AB-CDEFG','pending challenge renders verified short user code')
                expect(page.evaluate('document.activeElement.id==="cancelSignIn"') and page.locator('#send').is_disabled(),'pending sign-in remains cancellable and not authenticated')
                keyboard_code=page.locator('#userCode').bounding_box(); cancel_view=page.locator('#cancelSignIn').bounding_box()
                expect(0<=keyboard_code['y'] and keyboard_code['y']+keyboard_code['height']<=height and cancel_view['y']+cancel_view['height']<=height,'verification code and Cancel fit without scrolling')
                expect('never-display-this' not in page.locator('body').text_content() and 'also-not-visible' not in page.locator('body').text_content() and page.locator('a').count()==0,'auth secrets and remote links do not enter DOM')
                image('pending-sign-in-'+str(width)+'-'+theme)
                page.locator('#reopenSignIn').click(); expect(sent()[-1]=={'type':'reopenSignIn'},'reopen is a guarded native action with no arbitrary browser URL')
                state(auth={'status':'signingIn','userCode':'https://invalid.example/','canReopen':'true'})
                expect(page.locator('#challenge').is_hidden() and page.locator('#userCode').text_content()=='' and page.locator('#reopenSignIn').is_hidden(),'malformed challenge and non-boolean reopen are ignored')
                state(auth={'status':'signingIn','userCode':'AB-CDEFG\n'})
                expect(page.locator('#userCode').text_content()=='','verification code with trailing line break rejected')
                page.locator('#cancelSignIn').click(); expect(sent()[-1]=={'type':'cancelSignIn'},'cancel requests native stop')
                state(auth={'status':'unavailable','detail':'Try again later.'})
                expect(page.locator('#authDetail').inner_text()=='Try again later.' and page.locator('#signIn').is_hidden(),'known unavailable state has explanation rather than fake button')
                def baggage(marker):
                    return {
                      'threadId':83,'threadName':marker+' thread','omitted':18,
                      'entries':[{'role':'assistant','text':marker+' transcript'}],
                      'draft':marker+' draft','recoverDraft':marker+' recovered','draftContext':marker+' selection',
                      'notice':marker+' notice','error':marker+' error','busy':True,'streamId':'fixture-reused-id','partial':marker+' partial',
                      'canApply':True,'proposalId':marker+' single edit',
                      'fileContext':{'id':'c7e6074b-f723-4c2d-96a8-8064b4081d63','count':1,'bytes':100,'names':[marker+'.rs']},
                      'fileProposal':{'id':'c7e6074b-f723-4c2d-96a8-8064b4081d64','count':1,'names':[marker+'.txt']},
                    }
                def has_marker(marker):
                    return page.evaluate("""(marker) => {
                      if(document.body.textContent.includes(marker)||document.getElementById('prompt').value.includes(marker)) return true;
                      return [...document.querySelectorAll('[title],[aria-label]')].some(el=>[el.getAttribute('title'),el.getAttribute('aria-label')].some(v=>v?.includes(marker)));
                    }""",marker)
                def neutral(marker,detail):
                    expect(not has_marker(marker) and page.locator('#messages li').count()==0 and page.locator('#prompt').input_value()=='' and page.locator('#dock').is_hidden() and page.locator('#thread').is_hidden() and page.locator('#fileEditBar').is_hidden() and page.locator('#context').is_hidden() and page.locator('#fileContext').is_hidden(),detail)
                local_rows=[{'role':'assistant','text':'A current private saved conversation'}]
                requests_before=len(sent())
                for status_name in ['signedOut','checking','signingIn','unavailable']:
                    marker='OLD_SCOPE_'+status_name
                    state(auth={'status':status_name},historyMode='private',**baggage(marker))
                    neutral(marker,status_name+' drops accidentally present conversation data before rendering')
                expect(page.locator('#openLocal').count()==0 and page.locator('#localBar').count()==0 and len(sent())==requests_before,'unauthenticated welcome has no old-history affordance or eager read')
                state(auth={'status':'signedIn','label':'Fixture <b>Tester</b>','plan':'Student'})
                expect(page.locator('#accountLabel').inner_text()=='Fixture <b>Tester</b>' and page.locator('#accountLabel b').count()==0 and page.locator('#plan').inner_text()=='Student','known account name and plan render as text')
                page.locator('#prompt').fill('Test with no model')
                expect(page.locator('#send').is_disabled() and page.locator('#attachFiles').is_disabled() and page.locator('#prepareFileEdits').is_disabled() and page.locator('#inputHint').inner_text()=='Choose a model to send messages.','no model entitlement disables Send')
                page.get_by_role('button',name='Choose a model').click(); expect(sent()[-1]=={'type':'selectModel'},'use native account model picker')
                page.get_by_role('button',name='SleepyAI account: Fixture <b>Tester</b> · Student. Manage account or sign out').click()
                expect(sent()[-1]=={'type':'account'},'account menu and sign-out delegated to host')
                page.locator('#prompt').fill('')
                state(); fits('welcome'); expect(page.get_by_role('heading',name='SleepyCode').count()==1,'heading')
                expect(page.locator('#plan').is_hidden() and page.locator('#modelLabel').inner_text()=='fixture/model','unknown plan omitted and actual configured model visible')
                expect(page.locator('#threadName').inner_text()=='Workspace chat' and page.locator('#threadKind').inner_text()=='CHAT','unnamed chat labeled distinctly')
                expect(page.locator('#send').is_disabled(),'cannot send blank')
                expect(page.locator('#clear').is_disabled(),'cannot clear blank')
                expect(page.locator('#threadHistory').is_hidden(),'pristine workspace welcome has no history tool')
                # Mode availability is an explicit host capability, never inferred
                # from a model name, credentials or the user's preceding account.
                expect(page.locator('#agentBar').is_hidden(),'old host or untrusted workspace offers no agent control')
                state(agentAvailable='true',agentMode=True)
                expect(page.locator('#agentBar').is_hidden(),'a string cannot grant agent availability')
                state(agentAvailable=True,agentMode=True,auth={'status':'signedIn'})
                expect(page.locator('#agentBar').is_hidden(),'no selected model cannot opt into agent requests')
                state(agentUnavailable='selectModel',auth={'status':'signedIn'})
                expect(page.locator('#agentBar').is_visible() and page.locator('#agentMode').is_disabled() and 'Choose a chat model' in page.locator('#modeHint').inner_text(),'current host explains missing model without gaining Agent authority')
                state(agentUnavailable='singleLocalFolder')
                expect(page.locator('#agentBar').is_visible() and page.locator('#agentMode').is_disabled() and 'one trusted local folder' in page.locator('#modeHint').inner_text(),'current host explains local/single-root requirement')
                state(agentUnavailable='SECRET_FIXTURE')
                expect(page.locator('#agentBar').is_hidden() and not has_marker('SECRET_FIXTURE'),'unknown availability blocker does not render arbitrary text')
                tool={'phase':'awaitingApproval','label':'Read a workspace file','path':'/SECRET_FIXTURE/name','arguments':'SECRET_FIXTURE','result':'SECRET_FIXTURE'}
                enabled={'agentAvailable':True,'agentMode':True}
                state(agentAvailable=True,agentMode=False)
                expect(page.get_by_role('group',name='Conversation mode').is_visible() and page.locator('#chatMode').get_attribute('aria-pressed')=='true' and page.locator('#agentMode').get_attribute('aria-pressed')=='false','chat is an explicit default; Agent is separately advertised')
                mode_before=len(sent()); page.locator('#chatMode').focus();page.keyboard.press('Tab');page.keyboard.press('Enter')
                expect(page.evaluate('window.__fixture.sent.at(-1)')==dict(scope(),type='toggleAgentMode',enabled=True,threadId=0) and len(sent())==mode_before+1,'keyboard mode selection sends only scoped intent, not approval')
                page.locator('#prompt').fill('Read the fixture');page.locator('#prompt').press('Enter')
                expect(page.locator('#chatMode').get_attribute('aria-pressed')=='true' and page.locator('#send').is_disabled() and page.locator('#agentMode').is_disabled() and len(sent())==mode_before+1,'Enter or a second mode click cannot race the host acknowledgement')
                state(**enabled)
                expect(page.locator('#agentMode').get_attribute('aria-pressed')=='true' and not page.locator('#send').is_disabled() and 'review' in page.locator('#modeHint').inner_text(),'Agent shown only after host enables it; draft and Send retained')
                page.locator('#prompt').fill('')
                examples_before=len(sent()); page.get_by_role('button',name='Summarize README.md').click()
                expect(page.locator('#prompt').input_value()=='Read README.md and summarize the project.' and len(sent())==examples_before,'Agent example teaches a real tool journey; selecting it neither sends nor approves a file')
                page.locator('#prompt').fill('Read the fixture')
                state(draftContext='sample.txt:1–2',**enabled)
                expect(page.locator('#context').is_visible() and page.locator('#send').is_disabled() and 'Switch to Chat' in page.locator('#modeHint').inner_text() and page.locator('#attachFiles').is_disabled(),'existing editable selection is not lost, sent or converted to agent access')
                page.locator('#chatMode').click();state(agentAvailable=True,agentMode=False,draftContext='sample.txt:1–2')
                expect(page.locator('#context').is_visible() and not page.locator('#attach').is_disabled() and page.locator('#prompt').input_value()=='Read the fixture','switching back preserves attachment and draft for Chat')
                page.locator('#send').click()
                expect(sent()[-1]==dict(type='send',text='Read the fixture',threadId=0,agentMode=False),'ordinary chat pins false to avoid accidental tool use')
                state(error='Fixture validation stopped before sending.',agentAvailable=True,agentMode=False)
                page.locator('#agentMode').click();state(**enabled)
                page.locator('#send').click()
                expect(sent()[-1]==dict(type='send',text='Read the fixture',threadId=0,agentMode=True),'Agent Send pins the confirmed mode, never grants file permission')
                tool_rows=[{'role':'user','text':'Read the fixture'}]
                tool_turn=dict(entries=tool_rows,busy=True,streamId='agent-sample',**enabled)
                state(**tool_turn,toolStatus=tool)
                expect(page.locator('#toolStatus').is_visible() and page.locator('#toolPhase').inner_text()=='Review in editor' and page.locator('#toolLabel').inner_text()==tool['label'] and not has_marker('SECRET_FIXTURE'),'awaiting approval displays only allowlisted metadata; no arguments, path, result or file content in DOM')
                expect(page.locator('#agentMode').is_disabled() and page.locator('#cancel').is_visible() and page.locator('#waiting').is_hidden() and page.get_by_role('button',name='Approve',exact=True).count()==0,'tool approval stays native; Stop remains available, with no conflicting chat-wait status')
                fits('agent review'); image('agent-approval-'+str(width)+'-'+theme)
                page.evaluate('window.__fixture.agentRow=document.querySelector("#messages li")')
                state(**tool_turn,toolStatus={'phase':'running','label':'List a workspace directory'})
                expect(page.locator('#toolPhase').inner_text()=='Running tool' and page.locator('#toolLabel').inner_text()=='List a workspace directory' and page.evaluate('window.__fixture.agentRow===document.querySelector("#messages li")'),'in-place next tool status preserves the transcript row')
                for query_label in ('Search saved workspace text','Check cached file diagnostics'):
                    state(**tool_turn,toolStatus={'phase':'running','label':query_label,'query':'SECRET_FIXTURE'})
                    expect(page.locator('#toolStatus').is_visible() and page.locator('#toolLabel').inner_text()==query_label and not has_marker('SECRET_FIXTURE'),'query status renders only its fixed label')
                for invalid in ({'phase':'running','label':'/SECRET_FIXTURE/name'},{'phase':'SECRET_FIXTURE','label':tool['label']},None):
                    state(**tool_turn,toolStatus=invalid)
                    expect(page.locator('#toolStatus').is_hidden() and not has_marker('SECRET_FIXTURE'),'unknown status and labels never enter visible or accessible DOM')
                state(**tool_turn,toolStatus=tool)
                page.locator('#cancel').click()
                expect(sent()[-1]==dict(type='cancel',threadId=0),'stopping while waiting for native approval sends the usual scoped cancellation')
                state(entries=tool_rows,toolStatus=tool,**enabled)
                expect(page.locator('#toolStatus').is_hidden() and page.locator('#toolPhase').text_content()=='' and not page.locator('#cancel').is_visible(),'canceled or idle job cannot leave stale approval status')
                page.locator('#prompt').fill('')
                state(entries=[],recoverDraft='Read the fixture',recoverAgentDraft=True,**enabled)
                expect(page.locator('#prompt').input_value()=='Read the fixture' and page.locator('#send').is_enabled(),'canceled Agent prompt recovers in ordinary workspace chat without resending')
                page.locator('#prompt').fill('newer draft')
                state(entries=[],recoverDraft='older canceled draft',recoverAgentDraft=True,**enabled)
                expect(page.locator('#prompt').input_value()=='newer draft','agent recovery preserves newer typing')
                # A child is manually started through a *native* profile/task chooser,
                # never through a role, path, selected text or arbitrary webview argument.
                role_button=page.locator('#chooseProfile')
                state(**enabled,profileAvailable='true')
                expect(role_button.is_hidden(),'old host or mistyped workflow capability does not expose a chooser')
                state(agentAvailable=True,agentMode=False,profileAvailable=True)
                expect(role_button.is_hidden(),'ordinary chat cannot start a child workflow')
                profile_gate=dict(**enabled,profileAvailable=True)
                state(**profile_gate,draftContext='fixture.ts:3')
                expect(role_button.is_visible() and role_button.is_disabled() and 'remove' in role_button.get_attribute('title') and page.locator('#context').is_visible(),'staged context stays in place; it is not sent with the child task')
                state(**profile_gate)
                expect(not role_button.is_disabled() and 'Plan, Explore or Review' in role_button.get_attribute('aria-label'),'native single chooser is discoverable without claiming unsupported tools')
                page.locator('#prompt').fill('Keep this unsent chat draft')
                start_count=len(sent());role_button.focus();page.keyboard.press('Enter')
                expect(page.evaluate('window.__fixture.sent.filter(x=>x.type==="chooseAgentProfile").at(-1)')==dict(scope(),type='chooseAgentProfile',threadId=0) and len(sent())==start_count+1,'keyboard sends only the stamped request; no role, task, selected data, prompt or approval')
                role_button.dispatch_event('click');page.locator('#prompt').press('Enter')
                expect(page.locator('#send').is_disabled() and len(sent())==start_count+1 and page.locator('#prompt').input_value()=='Keep this unsent chat draft','duplicate chooser click or Enter cannot send a draft during the native transition')
                state(**profile_gate)
                expect(not role_button.is_disabled() and page.locator('#prompt').input_value()=='Keep this unsent chat draft','dismissed native chooser recovers the previous controls and draft')
                trace1={'profile':'explore','round':1,'action':'approved','label':'Read a file','raw':'PROFILE_PRIVATE'}
                trace2={'profile':'explore','round':2,'action':'skipped','label':'List a directory','path':'/PROFILE_PRIVATE'}
                trace3={'profile':'explore','round':3,'action':'approved','label':'Search local text','args':'PROFILE_PRIVATE'}
                trace4={'profile':'explore','round':3,'action':'finished','label':'Exploration findings','result':'PROFILE_PRIVATE'}
                current_run={'label':'Explore','phase':'awaitingApproval','round':2,'task':'PROFILE_PRIVATE'}
                run=dict(**profile_gate,busy=True,entries=tool_rows)
                state(**run,profileStatus=current_run,profileTrace=[trace1],toolStatus=tool)
                expect(page.locator('#workflowRole').inner_text()=='Explore workflow' and page.locator('#workflowPhase').inner_text()=='Review in the editor · Step 2' and not has_marker('PROFILE_PRIVATE'),'status shows fixed role and phase only; role-specific native approval must still occur')
                expect(page.locator('#waiting').is_hidden() and page.locator('#toolStatus').is_hidden() and page.locator('#cancel').is_visible() and role_button.is_disabled() and page.get_by_role('button',name='Approve',exact=True).count()==0,'child uses one Stop and native approvals; chat/tool spinners and profile start are not duplicated')
                details=page.locator('#workflowTrace');page.locator('#traceSummary').focus();page.keyboard.press('Enter')
                expect(details.get_attribute('open') is not None and page.locator('#workflowSteps li').all_text_contents()==['Approved: Read a file'],'keyboard opens the fixed local steps disclosure')
                page.evaluate('window.__fixture.workflowRow=document.querySelector("#workflowSteps li");window.__fixture.workflowChat=document.querySelector("#messages li")')
                state(**run,profileStatus=current_run,profileTrace=[trace1])
                expect(page.evaluate('window.__fixture.workflowRow===document.querySelector("#workflowSteps li") && window.__fixture.workflowChat===document.querySelector("#messages li")') and details.get_attribute('open') is not None,'identical host frames do not recreate transcript or trace nodes')
                state(**run,profileStatus=dict(current_run,phase='running',round=3),profileTrace=[trace1,trace2,trace3])
                expect(details.get_attribute('open') is not None and page.locator('#workflowSteps li').all_text_contents()==['Approved: Read a file','Skipped: List a directory','Approved: Search local text'],'bounded trace preserves expanded state when new settled steps arrive')
                fits('running workflow');image('workflow-'+str(width)+'-'+theme)
                page.locator('#cancel').click()
                expect(page.evaluate('window.__fixture.sent.filter(x=>x.type==="cancel").at(-1)')==dict(scope(),type='cancel',threadId=0),'one existing Stop carries the same active parent receipt')
                for bad in ([trace1]*300,[dict(trace1,profile='review')],[dict(trace1,round=2)],[dict(trace1,label='PROFILE_PRIVATE')],[dict(trace1,action='PROFILE_PRIVATE')],[dict(trace1,round=9)],[dict(trace1,action='finished',label='Exploration findings')]):
                    state(**run,profileStatus=current_run,profileTrace=bad)
                    expect(details.is_hidden() and not page.locator('#workflowSteps').text_content() and not has_marker('PROFILE_PRIVATE'),'reject unknown, out-of-order, oversize, cross-role, or early final steps')
                for bad in ({'label':'Plan','phase':'PROFILE_PRIVATE'},{'label':'PROFILE_PRIVATE','phase':'planning'},{'label':'Review','phase':'running','round':7}):
                    state(**run,profileStatus=bad,profileTrace=[trace1])
                    expect(page.locator('#workflowRun').is_hidden() and page.locator('#workflowPhase').text_content()=='' and not has_marker('PROFILE_PRIVATE'),'status enums and round bounds fail closed without echo')
                state(**profile_gate,profileStatus={'label':'Explore','phase':'finished','round':None,'text':'PROFILE_PRIVATE'},profileTrace=[trace1,trace2,trace3,trace4])
                expect(page.locator('#workflowPhase').inner_text()=='Finished' and page.locator('#traceSummary').inner_text()=='4 steps' and page.locator('#workflowSteps li').all_text_contents()[-1]=='Exploration findings ready' and not has_marker('PROFILE_PRIVATE'),'finished receipts remain available locally without putting the result itself in the trace')
                expect(page.locator('#cancel').is_hidden() and not role_button.is_disabled() and page.locator('#prompt').input_value()=='Keep this unsent chat draft','finished child releases the single Stop without altering the draft')
                state(**run,profileStatus={'label':'Plan','phase':'planning','round':None})
                expect(page.locator('#workflowRole').inner_text()=='Plan workflow' and page.locator('#workflowPhase').inner_text()=='Preparing' and details.is_hidden() and not page.locator('#workflowSteps').text_content(),'Plan has no fabricated tools or stale Explore trace')
                state(**run,profileStatus={'label':'Review','phase':'running','round':1},profileTrace=[dict(trace1,profile='review',label='Read editor diagnostics')])
                expect(page.locator('#workflowSteps li').all_text_contents()==['Approved: Read editor diagnostics'],'Review can display only a bounded native receipt under its own profile')
                state(**profile_gate,threadId=17,threadName='Other thread',profileStatus={'label':'Review','phase':'finished'},profileTrace=[dict(trace4,profile='review',label='Review findings')])
                expect(page.locator('#workflowRun').is_hidden() and page.locator('#workflowRole').text_content()=='' and not page.locator('#workflowSteps').text_content(),'new thread cannot display stale previous workflow status or trace')
                state(**profile_gate,threadId=17)
                role_button.click()
                expect(page.evaluate('window.__fixture.sent.filter(x=>x.type==="chooseAgentProfile").at(-1)')==dict(scope(),type='chooseAgentProfile',threadId=17),'named thread chooser carries the actual thread ID')
                state(**profile_gate,threadId=17)
                state(rotateScope=True,auth={'status':'signedOut'},agentAvailable=True,agentMode=True,toolStatus=tool,profileAvailable=True,profileStatus=current_run,profileTrace=[trace1])
                expect(role_button.is_hidden() and page.locator('#workflowRun').is_hidden() and not page.locator('#workflowSteps').text_content(),'sign-out removes the workflow control and data from the actual DOM')
                expect(page.locator('#agentBar').is_hidden() and page.locator('#toolStatus').is_hidden() and page.locator('#agentMode').get_attribute('aria-pressed')=='false','sign-out clears mode, approval label and controls')
                state()
                expect(page.locator('#welcome').is_visible() and page.locator('#agentBar').is_hidden(),'next account never inherits tool mode')
                page.locator('#account').focus(); page.keyboard.press('Tab')
                expect(page.evaluate('document.activeElement.id==="selectModel"'),'model chooser reachable by Tab')
                page.keyboard.press('Tab'); expect(page.evaluate('document.activeElement.id==="threads"'),'native thread chooser reachable by Tab')
                page.keyboard.press('Enter'); expect(sent()[-1]=={'type':'threads','threadId':0},'thread selection delegated to scoped host from keyboard')
                page.keyboard.press('Tab'); expect(page.evaluate('document.activeElement.id==="thread"'),'keyboard reaches scrollable transcript'); page.locator('#thread').evaluate('e=>e.blur()')
                image('welcome-'+str(width)+'-'+theme)
                starter_count=len(sent()); page.get_by_role('button',name='Explain a function').click()
                expect(page.locator('#prompt').input_value().startswith('Explain') and len(sent())==starter_count,'starter fills but never transmits')
                page.locator('#prompt').fill('my original draft')
                page.locator('#review').click(); expect(page.locator('#prompt').input_value()=='my original draft','starter preserves draft')
                page.locator('#attach').focus(); page.keyboard.press('Tab')
                expect(page.evaluate('document.activeElement.id==="attachFiles"'),'Files is in keyboard order after editable Selection')
                page.keyboard.press('Enter')
                expect(sent()[-1]=={'type':'attachFiles','threadId':0} and page.locator('#fileContext').is_hidden(),'Files opens native picker without anticipating its result')
                files_a={'id':'c7e6074b-f723-4c2d-96a8-8064b4081d30','count':2,'bytes':1536,'names':['module.rs','<notes>.md']}
                files_b={'id':'c7e6074b-f723-4c2d-96a8-8064b4081d31','count':1,'bytes':188,'names':['README.md']}
                state(fileContext=dict(files_a,source='synthetic file contents must not appear'),canApply=True,proposalId='stale-edit')
                expect(page.locator('#fileMeta').inner_text()=='2 files · 1.5 KiB' and 'Read-only' in page.locator('#fileContext').inner_text() and page.locator('#context').is_hidden() and page.locator('#editBar').is_hidden(),'confirmed file count/size is separate from editable selection and has no edit')
                expect(page.locator('#fileNames').text_content()=='module.rs, <notes>.md' and page.locator('#fileNames notes').count()==0 and 'synthetic file contents' not in page.locator('body').text_content(),'only literal basenames enter DOM; contents are ignored')
                expect('1,536 bytes' in page.locator('#attachFiles').get_attribute('aria-label') and 'module.rs' in page.locator('#attachFiles').get_attribute('title'),'accessible management tooltip names reviewed references')
                attach_bounds=page.locator('#attach').bounding_box(); files_bounds=page.locator('#attachFiles').bounding_box()
                expect(attach_bounds['x']+attach_bounds['width']<=files_bounds['x'] or attach_bounds['y']+attach_bounds['height']<=files_bounds['y'],'attachment controls never overlap')
                send_bounds=page.locator('#send').bounding_box()
                expect(abs(send_bounds['y']-files_bounds['y'])<3,'send and file control fit on the same row at normal font size')
                fits('read-only files'); image('reviewed-files-'+str(width)+'-'+theme)
                page.locator('#attachFiles').click(); expect(sent()[-1]=={'type':'attachFiles','threadId':0},'add/review/remove use the one native picker')
                page.locator('#prompt').fill('Check the module with the references'); page.locator('#send').click()
                expect(sent()[-1]=={'type':'send','threadId':0,'text':'Check the module with the references','fileId':files_a['id']},'Send includes exact confirmed ID, not filenames or contents')
                expect(page.locator('#attachFiles').is_disabled(),'file control cannot change a pending Send')
                state(fileContext=files_b,error='The files changed. Review and try again.')
                expect(page.locator('#prompt').input_value()=='Check the module with the references' and page.locator('#fileNames').text_content()=='README.md','new reviewed ID appears while preserving rejected prompt')
                page.locator('#send').click(); expect(sent()[-1]['fileId']==files_b['id'],'next Send uses new confirmed file ID')
                state(fileContext=None,error='References removed.')
                expect(page.locator('#fileContext').is_hidden() and page.locator('#fileNames').text_content()=='','explicit removal clears summary and tooltip')
                page.locator('#send').click(); expect(sent()[-1]=={'type':'send','threadId':0,'text':'Check the module with the references'},'Send after removing files has no attachment ID')
                state(draftCleared=True)
                invalid_contexts=[dict(files_a,id='not-confirmed'),dict(files_a,bytes=16385),dict(files_a,count=4),dict(files_a,names=['one.rs','/home/fixture/secret.txt']),dict(files_a,names=['one.rs',r'C:\fixture\secret.txt'])]
                for invalid in invalid_contexts:
                    state(fileContext=invalid)
                    expect(page.locator('#fileContext').is_hidden() and page.locator('#fileNames').text_content()=='','invalid scope, count, bytes or path does not render')
                state(fileContext=files_a,draftContext='Old editable selection',canApply=True,proposalId='old-edit')
                expect(page.locator('#context').is_hidden() and page.locator('#fileContext').is_hidden() and page.locator('#editBar').is_hidden(),'ambiguous simultaneous read-only and editable contexts are not displayed')
                state(fileContext=files_a)
                state(fileContext=files_a,auth={'status':'signedIn','model':'fixture/new-model'})
                expect(page.locator('#fileContext').is_hidden(),'old references do not carry to another model')
                state(); state(fileContext=files_a)
                state(fileContext=files_a,auth={'status':'signedIn','label':'Another account','model':'fixture/model'})
                expect(page.locator('#fileContext').is_hidden(),'old references do not carry to another shown account')
                state(); state(fileContext=files_a)
                page.evaluate("""() => {
                  const f=window.__fixture;
                  Object.defineProperty(document,'hidden',{configurable:true,value:true});
                  try {
                    document.dispatchEvent(new Event('visibilitychange'));
                    f.state({fileContext:{id:'c7e6074b-f723-4c2d-96a8-8064b4081d30',count:1,bytes:2,names:['late.rs']}});
                  } finally {delete document.hidden;}
                }""")
                expect(page.locator('#fileContext').is_hidden() and page.locator('#fileNames').text_content()=='','hide clears file summary and hidden late snapshots cannot restore it')
                proposal_request=dict(files_a,id='c7e6074b-f723-4c2d-96a8-8064b4081d32',intent='proposeEdits')
                proposed={'id':'c7e6074b-f723-4c2d-96a8-8064b4081d33','count':2,'names':['module.rs','<notes>.md']}
                p_bounds=page.locator('#prepareFileEdits').bounding_box()
                expect(p_bounds['x']>=0 and p_bounds['x']+p_bounds['width']<=width and p_bounds['y']+p_bounds['height']<=height,'explicit request edits action discoverable in narrow sidebar')
                page.locator('#prepareFileEdits').focus(); page.keyboard.press('Enter')
                expect(sent()[-1]=={'type':'prepareFileEdits','threadId':0} and page.locator('#fileEditBar').is_hidden(),'keyboard-ready native request, no edit or proposal created optimistically')
                state(fileContext=proposal_request)
                expect(page.locator('#fileKind').inner_text()=='Propose edits' and 'No changes are applied' in page.locator('#fileContext').get_attribute('title') and 'Manage the files for this edit request' in page.locator('#attachFiles').get_attribute('aria-label'),'proposal request is staged distinctly from a read-only reference and not applied')
                expect(page.locator('#fileEditBar').is_hidden() and page.locator('#editBar').is_hidden(),'selecting files for proposals creates no review before model output')
                page.locator('#attachFiles').click()
                expect(sent()[-1]=={'type':'attachFiles','threadId':0},'existing Files control opens management without escalating read permissions')
                page.locator('#prompt').fill('Suggest a documentation wording update'); page.locator('#send').click()
                expect(sent()[-1]=={'type':'send','threadId':0,'text':'Suggest a documentation wording update','fileId':proposal_request['id']} and page.locator('#prepareFileEdits').is_disabled(),'proposal-intent Send uses the exact approved ID and disables competing action')
                proposal_rows=[{'role':'user','text':'Suggest a documentation wording update'}]
                state(busy=True,entries=proposal_rows,fileProposal=proposed,fileContext=None)
                expect(page.locator('#fileEditBar').is_hidden(),'no edit review during an in-flight request')
                proposal_rows.append({'role':'assistant','text':'Proposed two changes. Review the diffs in VS Code.'})
                state(entries=proposal_rows,fileProposal=dict(proposed,replacement='synthetic replacement content never belongs in the panel'))
                expect(page.locator('#reviewFileEdits').inner_text()=='Review proposed edits (2)' and 'module.rs' in page.locator('#reviewFileEdits').get_attribute('title'),'one native CTA shows exact number of files left to review')
                expect(page.locator('#editBar').is_hidden() and page.get_by_text('Apply All',exact=True).count()==0 and 'synthetic replacement content' not in page.locator('body').text_content(),'no bulk apply or raw replacement content')
                fits('file proposal results'); image('proposed-edits-'+str(width)+'-'+theme)
                page.locator('#reviewFileEdits').click()
                expect(sent()[-1]=={'type':'reviewFileEdits','threadId':0,'id':proposed['id']} and page.locator('#reviewFileEdits').is_disabled(),'review dispatch tied to exact scope and proposal ID')
                state(entries=proposal_rows,fileProposal=dict(proposed,count=1,names=['module.rs']))
                expect(page.locator('#reviewFileEdits').inner_text()=='Review proposed edits (1)' and not page.locator('#reviewFileEdits').is_disabled(),'remaining review count updates without bulk approval')
                state(entries=proposal_rows,fileProposal=dict(proposed,id='not-a-proposal-id'))
                expect(page.locator('#fileEditBar').is_hidden() and page.locator('#reviewFileEdits').is_disabled(),'invalid proposal UUID cannot enable the review')
                state(entries=proposal_rows,fileProposal=dict(proposed,names=['module.rs','/fixture/private.txt']))
                expect(page.locator('#fileEditBar').is_hidden(),'proposal paths cannot leak through metadata')
                state(entries=proposal_rows,fileContext=dict(files_a,intent='unknownIntent'),fileProposal=proposed)
                expect(page.locator('#fileEditBar').is_hidden() and page.locator('#fileContext').is_hidden(),'unknown intent cannot unlock file or proposal controls')
                state(entries=proposal_rows,fileContext=dict(files_a,intent='read'),fileProposal=proposed)
                expect(page.locator('#fileKind').inner_text()=='Read-only' and page.locator('#fileEditBar').is_hidden(),'ordinary read-only sends offer no file review')
                state(entries=proposal_rows,fileProposal=proposed,canApply=True,proposalId='different-single-selection-edit')
                expect(page.locator('#fileEditBar').is_hidden() and page.locator('#editBar').is_hidden(),'simultaneous file and selection proposals are both rejected')
                state(entries=proposal_rows)
                expect(page.locator('#fileEditBar').is_hidden(),'ordinary reply without fileProposal offers no edit review')
                state(entries=proposal_rows,fileProposal=proposed)
                state(entries=proposal_rows,fileProposal=proposed,auth={'status':'signedIn','model':'fixture/changed-model'})
                expect(page.locator('#fileEditBar').is_hidden(),'stale edits disappear on model change')
                state(); state(entries=proposal_rows,fileProposal=proposed)
                state(entries=proposal_rows,fileProposal=proposed,auth={'status':'signedIn','label':'Different account','model':'fixture/model'})
                expect(page.locator('#fileEditBar').is_hidden(),'stale edits disappear on account change')
                state(); state(entries=proposal_rows,fileProposal=proposed)
                state(threadId=11,threadName='Different local thread',fileProposal=proposed)
                expect(page.locator('#fileEditBar').is_hidden(),'stale edits disappear on thread change')
                page.locator('#prepareFileEdits').click(); expect(sent()[-1]=={'type':'prepareFileEdits','threadId':11},'new request belongs to the current named thread')
                state(threadId=11,threadName='Different local thread',fileProposal=proposed)
                page.locator('#reviewFileEdits').click(); expect(sent()[-1]=={'type':'reviewFileEdits','threadId':11,'id':proposed['id']},'review is scoped to the current named thread')
                state(auth={'status':'signedOut'},threadId=11,threadName='Different local thread',fileProposal=proposed)
                expect(page.locator('#fileEditBar').is_hidden() and page.locator('#prepareFileEdits').is_disabled(),'sign-out removes file review and preparation actions')
                state(); state(draftCleared=True)
                page.locator('#attach').click(); expect(sent()[-1]=={'type':'attachSelection','threadId':0},'explicit selection attachment scoped to workspace chat')
                state(draftContext='selection · sample.rs:14'); expect(page.locator('#contextLabel').inner_text()=='selection · sample.rs:14' and 'Edit selection' in page.locator('#context').inner_text() and page.locator('#fileContext').is_hidden(),'editable selection is explicitly distinct')
                page.locator('#prompt').fill('alpha')
                page.locator('#prompt').press('Shift+Enter'); expect(page.locator('#prompt').input_value()=='alpha\n','multiline composer')
                before=len(sent()); page.locator('#prompt').dispatch_event('compositionstart'); page.locator('#prompt').press('Enter'); page.locator('#prompt').dispatch_event('compositionend')
                expect(len(sent())==before,'composing Enter not submitted')
                page.locator('#prompt').fill('অ'*6000); expect(page.locator('#send').is_disabled() and 'Too long' in page.locator('#count').inner_text(),'UTF-8 input cap')
                page.locator('#prompt').fill('Explain the loop'); page.locator('#prompt').press('Enter')
                expect(sent()[-1]=={'type':'send','text':'Explain the loop','threadId':0},'Enter sends one thread-scoped request')
                page.locator('#prompt').press('Enter'); expect(len(sent())==before+1,'pending latch')
                state(busy=True); expect(page.locator('#prompt').input_value()=='Explain the loop','busy alone is not acceptance')
                state(error='Synthetic rejected request'); expect(page.locator('#prompt').input_value()=='Explain the loop' and page.locator('#error').is_visible(),'preflight rejection preserves draft')
                page.locator('#send').click(); rows=[{'role':'user','text':'Explain the loop'}]
                state(busy=True,entries=rows,streamId='test-turn-a'); expect(page.locator('#prompt').input_value()=='' and page.locator('#cancel').is_visible() and not page.locator('#send').is_visible(),'ack and stop state')
                partial(partial='No stream ID'); partial(streamId='',partial='Empty ID')
                partial(streamId='not-current',partial='Wrong stream ID'); partial(streamId='test-turn-a',partial={'not':'a string'}); paint()
                expect(page.locator('#partial').is_hidden() and page.locator('#waiting').is_visible(),'no partial without exact busy stream ID and text')
                partial(streamId='test-turn-a',partial='Grading'); page.locator('#partial').wait_for(state='visible')
                expect(page.locator('#waiting').is_hidden(),'first lightweight partial replaces waiting indicator')
                expect(page.locator('#partialText').inner_text()=='Grading' and page.locator('#messages li').count()==1,'partial row lives outside history')
                page.evaluate('window.__fixture.streamingNode=document.querySelector("#partialText").firstChild')
                partial(streamId='test-turn-a',partial='Grading looks fine.');until('document.querySelector("#partialText").textContent==="Grading looks fine."')
                expect(page.evaluate('window.__fixture.streamingNode===document.querySelector("#partialText").firstChild') and page.locator('#partialText').get_attribute('aria-live')=='off','bounded streaming updates the same non-announcing node')
                page.evaluate("""() => {
                  const f=window.__fixture; f.row=document.querySelector('#messages li'); f.writes=0;
                  f.observer=new MutationObserver(records=>{f.writes+=records.length});
                  f.observer.observe(document.querySelector('#partialText'),{subtree:true,childList:true,characterData:true});
                  for(let i=0;i<240;i++) f.partial({streamId:'test-turn-a',partial:'Grading burst '+i});
                }""")
                until('document.getElementById("partialText").textContent==="Grading burst 239"')
                expect(page.evaluate('window.__fixture.writes<=2 && window.__fixture.row===document.querySelector("#messages li")'),'240 lightweight updates coalesce without rebuilding history')
                page.locator('#cancel').click(); expect(sent()[-1]=={'type':'cancel','threadId':0} and page.locator('#cancel').is_disabled(),'stop dispatch')
                page.evaluate("""() => {
                  const f=window.__fixture;
                  f.partial({streamId:'test-turn-a',partial:'Queued before cancel'});
                  f.state({entries:[{role:'user',text:'Explain the loop'}],notice:'Request stopped.'});
                  f.partial({streamId:'test-turn-a',partial:'Late after cancel'});
                }""")
                paint(); expect(page.locator('#notice').inner_text()=='Request stopped.' and page.locator('#partial').is_hidden() and not page.locator('#partialText').text_content(),'queued and late partials discarded on cancel')
                rows.append({'role':'assistant','text':'Keep the bound outside the loop:\n```rust\nfor count in 0..8 { visit(count); }\n```\nThe iterator stops at seven.'})
                state(entries=rows,canApply=True,proposalId='example-1')
                expect(page.locator('#messages li').count()==2 and page.locator('#messages pre code').inner_text()=='for count in 0..8 { visit(count); }','safe fenced code')
                fits('response'); image('conversation-'+str(width)+'-'+theme)
                page.locator('#apply').click(); expect(sent()[-1]=={'type':'apply','id':'example-1','threadId':0},'proposal bound to current thread and edit ID')
                state(entries=rows,canApply=False,proposalId='old'); expect(not page.locator('#apply').is_visible(),'old edit unavailable')
                state(entries=[{'role':'assistant','text':'<b>literal</b>'}])
                expect(page.locator('#messages .message-body').inner_text()=='<b>literal</b>' and page.locator('.message-body b').count()==0,'text never HTML')
                page.evaluate('window.__fixture.saved = document.querySelector(".message-body").firstChild')
                state(entries=[{'role':'assistant','text':'<b>literal</b> appended'}])
                expect(page.evaluate('window.__fixture.saved===document.querySelector(".message-body").firstChild'),'plain append preserves existing text node')
                state(entries=[{'role':'user','text':'Entry '+str(i)} for i in range(96)],omitted=4)
                expect(page.locator('#messages li').count()==32 and page.locator('#omitted').inner_text().startswith('68 '),'32 rows + accurate hidden count')
                page.locator('#thread').evaluate('t=>t.scrollTop=5')
                state(entries=[{'role':'user','text':'Entry '+str(i)} for i in range(96)],omitted=4)
                expect(page.locator('#thread').evaluate('t=>t.scrollTop')<10,'stable viewport while reading')
                many=[{'role':'assistant','text':('ক🙂'*8000)+str(i)} for i in range(35)]; state(entries=many)
                total=page.locator('.message-body').evaluate_all('els=>els.reduce((n,el)=>n+new TextEncoder().encode(el.textContent).length,0)')
                expect(0<total<=65536 and page.locator('#messages li').count()<=32,'64 KiB render budget')
                expect(not page.locator('.message-body').first.inner_text().endswith('\ufffd'),'UTF-8 boundary')
                fits('long text')
                state(busy=True,entries=many,streamId='test-turn-b')
                partial(streamId='test-turn-a',partial='Stale previous turn'); paint()
                expect(page.locator('#partial').is_hidden() and page.locator('#waiting').is_visible(),'old stream ignored while a new turn is busy')
                partial(streamId='test-turn-b',partial='🙂'*24000); page.locator('#partial').wait_for(state='visible')
                rendering=page.locator('.message-body').evaluate_all('els=>els.reduce((n,el)=>n+new TextEncoder().encode(el.textContent).length,0)')
                expect(rendering<=65536 and len(page.locator('#partialText').inner_text().encode())==24576,'lightweight active partial included in total 64 KiB')
                page.reload(wait_until='load'); state(busy=True,streamId='test-turn-b',entries=many,partial='Recovered from snapshot'); page.locator('#partial').wait_for(state='visible')
                expect(page.locator('#partialText').inner_text()=='Recovered from snapshot','recreated view restores partial from full state')
                partial(streamId='test-turn-b',partial='Recovered from snapshot and continued'); until('document.getElementById("partialText").textContent.endsWith("and continued")')
                state(entries=[{'role':'assistant','text':'Final'}]); partial(streamId='test-turn-b',partial='Late after finish'); paint()
                expect(page.locator('#partial').is_hidden() and page.locator('#messages li').count()==1,'atomic final replaces provisional text; late update ignored')
                page.locator('#prompt').fill('Keep my draft')
                page.locator('#clear').click(); expect(sent()[-1]=={'type':'clear','threadId':0} and page.locator('#prompt').input_value()=='Keep my draft','native Clear asks host, no optimistic draft loss')
                state(draftCleared=True); expect(page.locator('#welcome').is_visible() and page.locator('#messages li').count()==0 and page.locator('#prompt').input_value()=='','confirmed reset clears draft')
                page.locator('#prompt').fill('Continue my unsent question'); until('window.__fixture.sent.some(x=>x.type==="draft" && x.text==="Continue my unsent question")')
                carried=page.evaluate('window.__fixture.sent.filter(x=>x.type==="draft").at(-1).text')
                page.reload(wait_until='load'); state(draft=carried); expect(page.locator('#prompt').input_value()==carried,'new webview restores volatile host draft')
                page.locator('#send').click(); page.locator('#prompt').fill('Newer unsent question')
                state(busy=True,entries=[{'role':'user','text':carried}]); expect(page.locator('#prompt').input_value()=='Newer unsent question','send acknowledgment cannot erase newer draft')
                expect(page.evaluate('window.__fixture.sent.filter(x=>x.type==="draft").at(-1).text')=='Newer unsent question','newer draft retained in host memory on acceptance')
                state(entries=[{'role':'user','text':carried},{'role':'assistant','text':'Done'}]); page.locator('#prompt').fill(carried);page.locator('#send').click()
                state(busy=True,entries=[{'role':'user','text':carried},{'role':'assistant','text':'Done'}])
                expect(page.locator('#prompt').input_value()==carried,'duplicate old prompt not a new acceptance')
                state(error='Simulated failure',entries=[{'role':'user','text':carried},{'role':'assistant','text':'Done'}])
                page.locator('#prompt').fill('ক'*6000); until('window.__fixture.sent.filter(x=>x.type==="draft").at(-1)?.text===""')
                expect(page.locator('#count').inner_text().startswith('Too long; draft not retained'),'oversize draft not sent or persisted')
                # A new thread is a different context even if the transcript happens to match.
                switch_rows=[{'role':'assistant','text':'Same first line'}]
                state(entries=switch_rows,draftContext='Old file.rs',canApply=True,proposalId='old-edit')
                page.locator('#prompt').fill('Workspace-only message'); page.locator('#send').click()
                expect(sent()[-1]['threadId']==0 and page.locator('#threads').is_disabled(),'pending ordinary request scoped to old conversation')
                page.evaluate('window.__fixture.priorRow=document.querySelector("#messages li")')
                state(threadId=17,threadName='Sidebar notes',entries=switch_rows,draft='Old hidden draft',draftContext='Old file.rs',fileContext=files_a,canApply=True,proposalId='old-edit')
                expect(page.locator('#prompt').input_value()=='' and page.locator('#context').is_hidden() and page.locator('#fileContext').is_hidden() and page.locator('#editBar').is_hidden(),'identity switch discards draft, both attachment types and edit')
                page.locator('#attachFiles').click(); expect(sent()[-1]=={'type':'attachFiles','threadId':17},'native Files control belongs only to the current named thread')
                expect(page.evaluate('window.__fixture.priorRow!==document.querySelector("#messages li")'),'same text in another conversation gets distinct DOM')
                expect(page.get_by_role('button',name='Local thread: Sidebar notes. Manage chats and threads').count()==1 and page.locator('#threadKind').inner_text()=='LOCAL THREAD','named local thread has accessible current name')
                expect(page.locator('#threadHistory').is_visible() and page.locator('#threadHistory').get_attribute('aria-label')=='Thread history: Sidebar notes','named chat offers discoverable native history beside its title')
                hbox=page.locator('#threadHistory').bounding_box(); tbox=page.locator('#threads').bounding_box()
                expect(tbox['x']+tbox['width']<=hbox['x'] and hbox['x']+hbox['width']<=width and abs(tbox['y']-hbox['y'])<=1,'history and conversation label fit the same row')
                expect(page.locator('#threadHistory').inner_text()==('History…' if width<=360 else 'Thread history…'),'compact caption preserves the adjacent thread name')
                if width==310: expect(page.locator('#threadName').evaluate('element=>element.scrollWidth<=element.clientWidth'),'ordinary-length thread name remains readable in common sidebar width')
                image('named-thread-history-'+str(width)+'-'+theme)
                state(threadId=17,threadName='Sidebar notes',entries=switch_rows,auth={'status':'signedIn'})
                page.locator('#threadHistory').click()
                expect(sent()[-1]=={'type':'threadHistory','threadId':17} and page.locator('#send').is_disabled(),'local history does not need a selected provider model')
                state(threadId=17,threadName='Sidebar notes',entries=switch_rows,historyBusy=True)
                page.locator('#prompt').fill('Other local draft')
                expect(page.locator('#threadHistory').is_disabled() and not page.locator('#send').is_disabled() and not page.locator('#waiting').is_visible(),'history activity disables only its own action')
                page.locator('#prompt').fill('')
                state(threadId=17,threadName='Sidebar notes',entries=switch_rows,busy=True)
                expect(page.locator('#threadHistory').is_disabled(),'active model request disables thread history')
                state(threadId=17,threadName='Sidebar notes')
                expect(page.locator('#welcome').is_visible() and page.locator('#threadHistory').is_hidden(),'fresh named welcome without messages has no history button')
                state(threadId=17,threadName='Sidebar notes',entries=switch_rows)
                snapshots=page.evaluate(r"""() => {
                  const f=window.__fixture, box=document.getElementById('prompt');
                  const nonce='c7e6074b-f723-4c2d-96a8-8064b4081d03', start=f.sent.length, replies=()=>f.sent.slice(start);
                  box.value='শুধু খসড়া\nLiteral draft   '; box.dispatchEvent(new Event('input'));
                  f.capture({threadId:0,nonce});
                  f.capture({threadId:'17',nonce}); f.capture({nonce});
                  f.capture({threadId:17}); f.capture({threadId:17,nonce:'not-a-uuid'}); f.capture({threadId:17,nonce:nonce+'x'});
                  const invalid=replies();
                  Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
                  try { f.capture({threadId:17,nonce}); } finally {delete document.visibilityState;}
                  const hidden=replies();
                  f.capture({threadId:17,nonce}); const bounded=replies();
                  box.value='ক'.repeat(6000);
                  f.capture({threadId:17,nonce:'c7e6074b-f723-4c2d-96a8-8064b4081d04'});
                  const overflow=replies().at(-1), unmodified=box.value.length;
                  box.value='';box.dispatchEvent(new Event('input'));
                  f.capture({threadId:17,nonce:'c7e6074b-f723-4c2d-96a8-8064b4081d05'});
                  return {invalid,hidden,bounded,overflow,unmodified,empty:replies().at(-1)};
                }""")
                expect(snapshots['invalid']==[],'challenge requires exact current numeric ID and canonical UUID')
                expect(snapshots['hidden']==[],'hidden document does not answer draft challenges')
                capture_present=scope()
                expect(all(all(r[k]==v for k,v in capture_present.items()) for r in snapshots['bounded']+[snapshots['overflow'],snapshots['empty']]),'draft snapshots carry exact active presentation and epoch')
                snapshots['bounded']=[strip_scope(m) for m in snapshots['bounded']]
                snapshots['overflow']=strip_scope(snapshots['overflow'])
                snapshots['empty']=strip_scope(snapshots['empty'])
                expect(snapshots['bounded']==[{'type':'draftSnapshot','threadId':17,'nonce':'c7e6074b-f723-4c2d-96a8-8064b4081d03','text':'শুধু খসড়া\nLiteral draft   '}],'draft capture is immediate, exact and does not send a regular draft or request')
                expect(snapshots['overflow']=={'type':'draftSnapshot','threadId':17,'nonce':'c7e6074b-f723-4c2d-96a8-8064b4081d04','hasUnsent':True} and snapshots['unmodified']==6000,'oversize UTF-8 draft stays in view and returns only unsent flag')
                expect(snapshots['empty']=={'type':'draftSnapshot','threadId':17,'nonce':'c7e6074b-f723-4c2d-96a8-8064b4081d05','text':''},'empty visible draft explicitly acknowledged')
                page.locator('#threads').click(); expect(sent()[-1]=={'type':'threads','threadId':17},'named picker opens the scoped native switcher')
                page.locator('#attach').click(); expect(sent()[-1]=={'type':'attachSelection','threadId':17},'attachment belongs to active local thread')
                state(threadId=17,threadName='Sidebar notes',entries=switch_rows,draftContext='New file.rs',canApply=True,proposalId='new-edit')
                page.locator('#apply').click(); expect(sent()[-1]=={'type':'apply','id':'new-edit','threadId':17},'review is scoped to active thread')
                name='<b>Review</b> বাংলা '+('a long title '*13).strip()
                page.locator('#prompt').fill('Keep when renamed')
                state(threadId=17,threadName=name,entries=switch_rows,draftContext='New file.rs')
                expect(page.locator('#prompt').input_value()=='Keep when renamed' and page.locator('#contextLabel').inner_text()=='New file.rs','same-ID rename preserves draft and selection')
                expect(page.locator('#threadName').inner_text()==name and page.locator('#threadName b').count()==0 and name in page.locator('#threads').get_attribute('title'),'long title and tooltip remain literal')
                fits('long named thread'); image('named-thread-'+str(width)+'-'+theme)
                until('window.__fixture.sent.some(x=>x.type==="draft"&&x.threadId===17&&x.text==="Keep when renamed")')
                page.reload(wait_until='load'); state(threadId=17,threadName=name,draft='Keep when renamed',entries=switch_rows)
                expect(page.locator('#prompt').input_value()=='Keep when renamed','same named thread restores volatile draft after reload')
                page.locator('#clear').click(); expect(sent()[-1]=={'type':'clear','threadId':17},'clear only targets current local thread')
                page.locator('#send').click(); expect(sent()[-1]=={'type':'send','threadId':17,'text':'Keep when renamed'},'named request includes stable thread ID')
                state(threadId=17,threadName=name,busy=True,streamId='named17-stream',partial='Old thread writing',entries=switch_rows+[{'role':'user','text':'Keep when renamed'}])
                page.locator('#partial').wait_for(state='visible')
                expect(page.locator('#threads').is_disabled(),'native thread chooser disabled during an active reply')
                page.locator('#cancel').click(); expect(sent()[-1]=={'type':'cancel','threadId':17},'named reply cancellation scoped to old thread')
                requests=len(sent()); state(threadId=17,threadName=name,entries=switch_rows,recoverDraft='Keep when renamed',notice='Stopped.')
                expect(page.locator('#prompt').input_value()=='Keep when renamed' and len(sent())==requests,'canceled named prompt restored without resending')
                expect(page.evaluate('window.__fixture.sent.at(-1).type==="draft"&&window.__fixture.sent.at(-1).threadId===17'),'recovered text re-synced only to active named thread slot')
                page.locator('#prompt').fill('A newer draft')
                state(threadId=17,threadName=name,entries=switch_rows,recoverDraft='Keep when renamed')
                expect(page.locator('#prompt').input_value()=='A newer draft','recovery never overwrites newer typed text')
                page.locator('#prompt').fill('')
                state(threadId=17,threadName=name,entries=switch_rows,recoverDraft='অ'*6000)
                expect(page.locator('#prompt').input_value()=='','oversize recovered text is rejected')
                state(threadId=17,threadName=name,busy=True,streamId='named17-second',partial='Pending before switch')
                page.locator('#partial').wait_for(state='visible')
                page.evaluate("""() => {
                  const f=window.__fixture, box=document.getElementById('prompt');
                  box.value='Draft queued in thread 17';box.dispatchEvent(new Event('input'));
                  f.partial({streamId:'named17-second',partial:'Queued from old thread'});
                  f.state({threadId:19,threadName:'New thread',draftCleared:true,recoverDraft:'Draft recovery from old thread'});
                  f.partial({streamId:'named17-second',partial:'Late from old thread'});
                }""")
                paint()
                expect(page.locator('#partial').is_hidden() and page.locator('#partialText').text_content()=='' and page.locator('#prompt').input_value()=='','queued partial and local draft dropped on thread switch')
                page.wait_for_timeout(235)
                expect(page.evaluate('!window.__fixture.sent.some(m=>m.type==="draft"&&m.text==="Draft queued in thread 17")'),'old debounced draft cannot write into new thread')
                page.locator('#prompt').fill('Only for thread 19'); page.locator('#send').click()
                expect(sent()[-1]=={'type':'send','threadId':19,'text':'Only for thread 19'},'new thread can immediately send without prior pending state')
                state(threadId=0,threadName='Ignored name',draftCleared=True)
                state(recoverDraft='Never restore a named draft into workspace chat')
                expect(page.locator('#threadName').inner_text()=='Workspace chat' and page.locator('#prompt').input_value()=='','return to workspace chat restores normal label without bleeding state')
                state(entries=local_rows)
                current_count=len(sent()); page.evaluate('document.getElementById("threadHistory").dispatchEvent(new MouseEvent("click"))')
                expect(page.locator('#threadHistory').is_hidden() and len(sent())==current_count,'workspace switch cannot retain or dispatch prior named-thread history action')
                page.locator('#prompt').fill('Previous sign-in draft')
                state(auth={'status':'checking'})
                state(auth={'status':'signedOut','label':'should not appear'},draft='Old hidden draft',draftContext='Old account selection',fileContext=files_a,entries=[{'role':'assistant','text':'Saved conversation is retained locally'}])
                expect(page.locator('#prompt').input_value()=='' and page.locator('#context').is_hidden() and page.locator('#fileContext').is_hidden() and page.locator('#attachFiles').is_disabled() and page.locator('#accountLabel').text_content()=='' and page.locator('#authGate').is_visible(),'signed-out transition clears old UI-only account, draft and both attachment types')
                expect(page.locator('#openLocal').count()==0 and page.locator('#messages li').count()==0,'existing local history is not offered or rendered after logout')
                page.reload(wait_until='load'); state(fileContext=files_a)
                expect(page.locator('#fileContext').is_visible() and 'module.rs' in page.locator('#attachFiles').get_attribute('aria-label'),'first ready snapshot can show references approved before opening the view')
                # Same displayed user, same selected model and same named number.
                # Distinct presentation IDs are the only authoritative boundary.
                same_auth={'status':'signedIn','label':'Same Display Name','model':'fixture/model'}
                headline={'threadId':17,'threadName':'Same visible thread', 'auth':same_auth}
                a_rows=[{'role':'assistant','text':'SCOPE_A transcript'}]
                b_rows=[{'role':'assistant','text':'SCOPE_B transcript'}]
                state(rotateScope=True,entries=a_rows,**headline)
                old_scope=scope()
                state(entries=a_rows,fileContext=dict(files_a,names=['SCOPE_A one.rs','SCOPE_A two.rs']),**headline)
                page.locator('#prompt').fill('SCOPE_A sent prompt'); page.locator('#send').click()
                expect(page.evaluate('window.__fixture.sent.at(-1)')==dict(old_scope,type='send',threadId=17,text='SCOPE_A sent prompt',fileId=files_a['id']),'request and approval share exact current presentation')
                state(entries=a_rows+[{'role':'user','text':'SCOPE_A sent prompt'}],busy=True,streamId='reusable-stream',partial='SCOPE_A streaming',**headline)
                page.locator('#partial').wait_for(state='visible')
                new_frame=baggage('SCOPE_A')
                new_frame.update(headline);new_frame.update(entries=b_rows,rotateScope=True,streamId='reusable-stream')
                page.evaluate("""frame => {
                  const f=window.__fixture;
                  f.oldBox=document.querySelector('#prompt');
                  f.oldRow=document.querySelector('#messages li');
                  f.oldBox.value='SCOPE_A queued draft';f.oldBox.dispatchEvent(new Event('input'));
                  f.partial({streamId:'reusable-stream',partial:'SCOPE_A queued paint'});
                  f.state(frame);
                  // An IME/input event can arrive after the replacement.
                  f.oldBox.value='SCOPE_A detached input';f.oldBox.dispatchEvent(new Event('input'));
                }""",new_frame)
                paint()
                current=scope()
                expect(current['historyEpoch']>old_scope['historyEpoch'] and current['historyViewId']!=old_scope['historyViewId'],'same display identity has a fresh presentation')
                expect(page.evaluate('window.__fixture.oldBox!==document.querySelector("#prompt") && window.__fixture.oldRow!==document.querySelector("#messages li")'),'account switch replaces old composer, undo/IME state and transcript nodes')
                expect(page.locator('#messages li').count()==1 and page.locator('#messages').inner_text().endswith('SCOPE_B transcript') and not has_marker('SCOPE_A'),'old DOM, attachments, drafts, notices and partials cannot bleed into another account')
                page.wait_for_timeout(235)
                expect(page.evaluate('!window.__fixture.sent.some(r=>r.type==="draft" && /queued draft|detached input/.test(r.text))'),'queued old edit and detached composer cannot emit a draft after the switch')
                old_frame=baggage('SCOPE_A')
                old_frame.update(headline)
                raw(type='state',historyMode='private',**old_scope,**old_frame)
                raw(type='state',historyMode='private',historyEpoch=current['historyEpoch'],historyViewId=old_scope['historyViewId'],**old_frame)
                raw(type='state',historyMode='private',historyEpoch=current['historyEpoch']+2,historyViewId=current['historyViewId'],**old_frame)
                raw(type='state',historyMode='private',historyEpoch=current['historyEpoch'],**old_frame)
                expect(page.locator('#messages').inner_text().endswith('SCOPE_B transcript') and not has_marker('SCOPE_A'),'lower epoch, wrong UUID, reused UUID at future epoch and missing UUID frames are ignored')
                state(entries=b_rows,busy=True,streamId='reusable-stream',**headline)
                raw(type='partial',streamId='reusable-stream',partial='SCOPE_A old stream',**old_scope)
                raw(type='partial',streamId='reusable-stream',partial='SCOPE_A missing scope')
                raw(type='partial',streamId='reusable-stream',partial='SCOPE_A wrong epoch',historyViewId=current['historyViewId'],historyEpoch=old_scope['historyEpoch'])
                paint()
                expect(page.locator('#partial').is_hidden() and not has_marker('SCOPE_A'),'same stream ID is insufficient across account presentations')
                partial(streamId='reusable-stream',partial='SCOPE_B live stream')
                page.locator('#partial').wait_for(state='visible')
                expect(page.locator('#partialText').inner_text()=='SCOPE_B live stream','matching scoped provisional reply still works')
                page.locator('#prompt').fill('SCOPE_B visible draft')
                nonce='c7e6074b-f723-4c2d-96a8-8064b4081d65'
                before_challenge=len(sent())
                raw(type='captureDraft',threadId=17,nonce=nonce,**old_scope)
                raw(type='captureDraft',threadId=17,nonce=nonce)
                raw(type='captureDraft',threadId=17,nonce=nonce,historyViewId=current['historyViewId'],historyEpoch=old_scope['historyEpoch'])
                expect(len(sent())==before_challenge,'old, missing and mismatched scoped draft challenges receive no text')
                raw(type='captureDraft',threadId=17,nonce=nonce,**current)
                expect(page.evaluate('window.__fixture.sent.at(-1)')==dict(current,type='draftSnapshot',nonce=nonce,threadId=17,text='SCOPE_B visible draft'),'current challenge receives only the active account draft')
                state(entries=b_rows,**headline)
                prompt=page.locator('#prompt')
                prompt.fill('beforeafter');prompt.focus()
                prompt.evaluate('el=>el.setSelectionRange(6,6)')
                def shortcut(action,identity,number=17,**options):
                    raw(type='chatShortcut',action=action,threadId=number,**identity,**options)
                before_shortcut=len(sent())
                shortcut('newLine',old_scope)
                shortcut('newLine',current,number=18)
                expect(prompt.input_value()=='beforeafter','stale account/thread shortcuts cannot change the live draft')
                prompt.evaluate('el=>el.dispatchEvent(new CompositionEvent("compositionstart"))')
                shortcut('newLine',current)
                expect(prompt.input_value()=='beforeafter','shortcut must not interrupt IME composition')
                prompt.evaluate('el=>el.dispatchEvent(new CompositionEvent("compositionend"))')
                shortcut('newLine',current)
                expect(prompt.input_value()=='before\nafter' and len(sent())==before_shortcut,'new line preserves the cursor and never sends')
                shortcut('copyLast',current,nonce=nonce)
                expect(sent()[-1]==dict(type='chatShortcutAck',nonce=nonce,threadId=17),'copy gesture returns only the scoped receipt, not reply text')
                shortcut('clearComposer',current,nonce=nonce)
                expect(prompt.input_value()=='' and 'SCOPE_B transcript' in page.locator('#messages').inner_text(),'shortcut clears only the draft; existing conversation remains')
                expect(sent()[-1]==dict(type='chatShortcutAck',nonce=nonce,threadId=17) and
                    page.evaluate('window.__fixture.sent.at(-2).type==="draft" && window.__fixture.sent.at(-2).text===""'),
                    'clear composer reports an empty draft and a bounded receipt, not a conversation clear')
                page.locator('#threadHistory').click()
                expect(page.evaluate('window.__fixture.sent.at(-1)')==dict(current,type='threadHistory',threadId=17),'native history request is pinned to the current presentation')
                state(entries=b_rows,sendOnEnter=False,**headline)
                prompt=page.locator('#prompt')
                expect(page.locator('#sendKey').text_content()=='Ctrl/Cmd+Enter to send','live preference updates keyboard hint')
                prompt.fill('Practical note'); manual=len(sent()); prompt.press('Enter')
                expect(prompt.input_value()=='Practical note\n' and len(sent())==manual,'with Enter-to-send off, Enter inserts a new line')
                prompt.dispatch_event('compositionstart'); prompt.press('Control+Enter'); prompt.dispatch_event('compositionend')
                expect(len(sent())==manual,'Ctrl+Enter never sends while IME is composing')
                prompt.fill('Explicit keyboard send'); prompt.press('Control+Enter')
                expect(sent()[-1]==dict(type='send',text='Explicit keyboard send',threadId=17),'Ctrl+Enter sends in multiline mode')
                prompt.press('Meta+Enter')
                expect(len(sent())==manual+1,'second explicit send cannot duplicate a pending request')
                state(entries=b_rows,sendOnEnter=False,draftCleared=True,**headline)
                prompt.fill('Mac keyboard send'); prompt.press('Meta+Enter')
                expect(sent()[-1]==dict(type='send',text='Mac keyboard send',threadId=17),'Cmd+Enter sends in multiline mode')
                state(entries=b_rows,sendOnEnter=True,draftCleared=True,**headline)
                prompt.fill('Default keyboard send'); prompt.press('Enter')
                expect(sent()[-1]==dict(type='send',text='Default keyboard send',threadId=17) and page.locator('#sendKey').text_content()=='Enter to send','toggle on restores Enter now, without a reload')
                locked_frame=baggage('SCOPE_B'); locked_frame['auth']={'status':'signedOut'}
                state(**locked_frame)
                neutral('SCOPE_B','sign-out removes current messages, draft and metadata from actual DOM')
                raw(type='state',historyMode='private',entries=b_rows,**current,**headline)
                neutral('SCOPE_B','late authenticated snapshot cannot re-open after sign-out')
                # Even a malformed host life cycle that forgot to rotate cannot
                # unlock a presentation once this panel saw it close.
                state(rotateScope=True,entries=b_rows,**headline)
                retired=scope()
                raw(type='state',historyMode='locked',auth={'status':'signedOut'},**retired)
                raw(type='state',historyMode='private',entries=b_rows,**retired,**headline)
                neutral('SCOPE_B','retired same-epoch view cannot re-open with an old signed-in frame')
                expect(page.locator('#account').get_attribute('title')=='SleepyAI account','retired scope cannot resurrect previous identity metadata')
                state(rotateScope=True,historyMode='sessionOnly',auth=same_auth)
                temp_scope=scope()
                expect(page.locator('#historyModeNote').is_visible() and 'temporary' in page.locator('#historyModeNote').inner_text() and page.locator('#threads').is_hidden() and page.locator('#threadHistory').is_hidden() and page.locator('#welcome').is_visible(),'session-only mode explains temporary chat without saved-thread controls')
                expect(page.locator('#thread').evaluate('t=>t.scrollTop')==0,'temporary empty welcome starts at the top even in narrow view')
                expect(not has_marker(temp_scope['historyViewId']),'presentation UUID never enters visible or accessible DOM')
                image('temporary-chat-'+str(width)+'-'+theme)
                page.locator('#prompt').fill('Temporary example'); page.locator('#send').click()
                expect(page.evaluate('window.__fixture.sent.at(-1)')==dict(temp_scope,type='send',threadId=0,text='Temporary example'),'temporary ordinary chat still dispatches a scoped request')
                state(historyMode='sessionOnly',threadId=17,auth=same_auth,entries=b_rows)
                neutral('SCOPE_B','session-only state may not render a named transcript')
                expect(page.locator('#authTitle').inner_text()=='Private chat is locked','mixed named/temporary scope fails closed')
                expect(page.evaluate('window.__fixture.scopeErrors')==[],'all conversation actions were scoped and account/ready actions were unscoped')
                expect(not remote and not errors,'no external resource or JS error: '+str(remote)+str(errors))
                context.close()
            browser.close()
    finally:
        server.shutdown(); server.server_close()
    print(f'PASS: {count} webview checks; 780x650 light, 310x620 dark, 200x330 forced colors; local mock only.')
if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__); parser.add_argument('--screenshots',type=Path); args=parser.parse_args(); run_browser(UI,args)
