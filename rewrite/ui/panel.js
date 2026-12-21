/* No client framework, timers at rest, persisted conversation or provider connection. */
(() => {
  'use strict';
  const host = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const thread = $('thread'), messages = $('messages'), prompt = $('prompt'), picker = $('threads'), historyButton=$('threadHistory');
  const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', {ignoreBOM:true});
  const LIMIT = {turns:32, input:16384, reply:24576, history:65536};
  const fence = String.fromCharCode(96).repeat(3);
  let records = [], ready = false, busy = false, sendPending = null, acknowledgementTimer = 0;
  let proposal = '', attached = false, inputBytes = 0, composition = false;
  let selectedRangeLabel='', fileAttachment=null, fileProposal=null;
  let threadId=0, threadName='';
  let auth={status:'signedOut'}, seenSession=false, readingLocal=false, hasLocalHistory=false, historyBusy=false;
  const chatOpen=()=>auth.status==='signedIn';
  const localAvailable=()=>hasLocalHistory&&(auth.status==='signedOut'||auth.status==='unavailable');
  const historyVisible=()=>threadId>0&&hasLocalHistory&&(chatOpen()||readingLocal);
  const canOpenHistory=()=>ready&&historyVisible()&&!historyBusy&&!busy&&sendPending===null&&document.visibilityState==='visible';
  let hostError = '', localError = '', forceBottom = false, lastAssistant = '';
  let logicalCount=0, sentAtCount=0, draftTimer=0, syncedDraft='', locallyEdited=false;
  let streamId='', partialFrame=0, nextPartial='', paintedPartial='';
  const partialBox=$('partial'), partialNode=document.createTextNode(''); $('partialText').append(partialNode);
  const closeToBottom=()=>thread.scrollHeight-thread.scrollTop-thread.clientHeight<=32;
  function tell(type, params = {}) { host.postMessage(Object.assign({type}, params)); }
  // Identity is captured at dispatch, so the host can reject operations queued
  // before a thread switch. Opening the native chooser is not a mutation.
  function tellThread(type, params = {}) { if(ready) tell(type,{...params,threadId}); }
  function setText(el, value) { if (el.textContent !== value) el.textContent = value; }
  function status(value) { setText($('announcement'), value); }
  function setShownText(el, value) { el.hidden = !value; setText(el, value); }
  function updateError() { setShownText($('error'), localError || hostError); }
  function safeText(value, units = 700) { return typeof value === 'string' ? value.slice(0,units) : ''; }
  const validUuid=value=>typeof value==='string'&&value.length===36&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

  // Pass through only display fields. URLs, auth tokens and provider secrets
  // have no webview representation; OAuth actions go to the host by type only.
  function authState(raw) {
    const status=['signedOut','checking','signingIn','signedIn','unavailable'].includes(raw?.status) ? raw.status : 'signedOut';
    const clean=(v,n)=>safeText(v,n).replace(/\s+/gu,' ').trim();
    const userCode=raw?.userCode;
    const challenge=status==='signingIn'&&typeof userCode==='string'&&userCode.length>=4&&userCode.length<=24&&userCode===userCode.trim()&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(userCode) ? userCode : '';
    return {status, challenge, canReopen:status==='signingIn'&&raw?.canReopen===true,
      detail:clean(raw?.detail,420),label:status==='signedIn'?clean(raw?.label,128):'',
      plan:status==='signedIn'?clean(raw?.plan,64):'',model:status==='signedIn'?clean(raw?.model,128):''};
  }
  function threadHistoryControls() {
    const hidden=!historyVisible(), disabled=!canOpenHistory(), waiting=busy||sendPending!==null;
    const label=hidden?'Thread history':'Thread history: '+threadName;
    const title=hidden?'':historyBusy?'A thread history action is already open.':waiting?'Wait for the reply before opening thread history.':'Search or export this local thread: '+threadName;
    if(historyButton.hidden!==hidden)historyButton.hidden=hidden;
    if(historyButton.disabled!==disabled)historyButton.disabled=disabled;
    if(historyButton.getAttribute('aria-label')!==label)historyButton.setAttribute('aria-label',label);
    if(historyButton.title!==title)historyButton.title=title;
  }
  function renderAuth() {
    const connected=chatOpen(), pending=auth.status==='signingIn', checking=auth.status==='checking';
    const unavailable=auth.status==='unavailable';
    const title=checking?'Checking your SleepyAI session':pending?'Finish signing in':unavailable?'Sign-in unavailable':'Sign in to SleepyCode';
    const summary=checking?'Checking whether this editor is signed in.':pending?'Approve the request in your browser, then return here.':unavailable?'SleepyCode can’t connect to account sign-in right now.':'Ask about your code, review a change, or get help with an edit.';
    if(!localAvailable()) readingLocal=false;
    $('authGate').hidden=connected||readingLocal;
    $('headerActions').hidden=$('sessionTools').hidden=$('dock').hidden=picker.hidden=!connected;
    $('threadTools').hidden=thread.hidden=!connected&&!readingLocal;
    $('localBar').hidden=!readingLocal; threadHistoryControls();
    $('openLocal').hidden=!localAvailable();
    setText($('localName'),threadName);
    if($('localName').title!==threadName)$('localName').title=threadName;
    setText($('authTitle'),title); setText($('authSummary'),summary);
    $('authActions').hidden=checking||unavailable;
    $('signIn').hidden=pending||checking||unavailable; $('signIn').disabled=!ready||auth.status!=='signedOut';
    $('authBrowser').hidden=pending||checking||unavailable;
    $('cancelSignIn').hidden=!pending; $('reopenSignIn').hidden=!auth.canReopen;
    $('challenge').hidden=!auth.challenge; setText($('userCode'),auth.challenge||'');
    setShownText($('authDetail'),connected?'':auth.detail||'');
    const name=connected?(auth.label||'SleepyAI account'):'', plan=connected?auth.plan:'';
    const identity=name+(plan?' · '+plan:'');
    setText($('accountLabel'),name); setShownText($('plan'),plan);
    $('accountLabel').title=identity;
    $('account').title=identity||'SleepyAI account';
    $('account').setAttribute('aria-label',identity ? 'SleepyAI account: '+identity+'. Manage account or sign out' : 'SleepyAI account');
    const model=connected&&auth.model ? auth.model : 'Choose model';
    setText($('modelLabel'),model); $('selectModel').title=model;
    $('selectModel').setAttribute('aria-label',auth.model?'Model: '+model+'. Change model':'Choose a model');
    $('keyboardHint').hidden=!auth.model;$('needsModel').hidden=!!auth.model;
    return title;
  }

  // Prefix work is bounded even if a host sends an unexpectedly large string.
  function clip(value, limit) {
    const prefix = value.slice(0, limit);
    const bytes = encoder.encode(prefix);
    if (prefix.length === value.length && bytes.length <= limit) return {text:value, bytes:bytes.length, cut:false};
    let end = Math.min(limit, bytes.length);
    while (end < bytes.length && end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    return {text:decoder.decode(bytes.subarray(0, end)), bytes:end, cut:true};
  }
  // The webview never receives or reads file contents. Accept only bounded
  // basenames and summary metadata from an active, confirmed host snapshot.
  function displayFileNames(list,count) {
    if(!Number.isSafeInteger(count)||count<1||count>3||!Array.isArray(list)||list.length!==count)return null;
    const names=[];
    for(const name of list) {
      if(typeof name!=='string'||name.length>255||!name.trim()||name==='.'||name==='..'||
         /^[a-z]:/i.test(name)||/[\/\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name))return null;
      const short=clip(name,200);names.push(short.text+(short.cut?'…':''));
    }
    return names;
  }
  function reviewedFiles(raw) {
    if(!validUuid(raw?.id)||!Number.isSafeInteger(raw.bytes)||raw.bytes<0||raw.bytes>LIMIT.input)return null;
    const intent=raw.intent===undefined?'read':raw.intent;
    if(intent!=='read'&&intent!=='proposeEdits')return null;
    const names=displayFileNames(raw.names,raw.count);
    return names?{id:raw.id, count:raw.count, bytes:raw.bytes, names, intent}:null;
  }
  function reviewedProposal(raw) {
    if(!validUuid(raw?.id))return null;
    const names=displayFileNames(raw.names,raw.count);
    return names?{id:raw.id,count:raw.count,names}:null;
  }
  function showFileProposal(next) {
    fileProposal=next;
    const btn=$('reviewFileEdits'), text=next?'Review proposed edits ('+next.count+')':'Review proposed edits';
    const detail=next?'Open a native diff to review changes to: '+next.names.join(', ')+'. Nothing is applied automatically.':'';
    $('fileEditBar').hidden=!next;
    setText(btn,text);btn.title=detail;
    btn.setAttribute('aria-label',detail?text+'. '+detail:text);
  }
  function showAttachments(selection,files) {
    // An editable selection and read-only references must never share a turn.
    if(selection&&files){selection='';files=null;}
    selectedRangeLabel=selection;fileAttachment=files;attached=!!selection||!!files;
    setShownText($('contextLabel'),selection);$('context').hidden=!selection;
    $('context').title=selection?'Editor selection for edit review: '+selection:'';
    const selectionAction=selection?'Change or remove editor selection for edit review':'Attach editor selection for edit review';
    $('attach').title=selectionAction;$('attach').setAttribute('aria-label',selectionAction);
    const wantsEdits=files?.intent==='proposeEdits';
    const names=files?files.names.join(', '):'', n=files?.count||0;
    const count=n===1?'1 file':n+' files';
    const bytes=files?(files.bytes<1024 ? files.bytes+' B' : (files.bytes/1024).toLocaleString('en-US',{maximumFractionDigits:1})+' KiB'):'';
    const detail=files?(wantsEdits?'Files for edit proposals: ':'Read-only reference: ')+count+', '+files.bytes.toLocaleString('en-US')+' bytes. '+names+(wantsEdits?'. No changes are applied until you review and approve.':''):'';
    setText($('fileKind'),wantsEdits?'Propose edits':'Read-only');
    $('fileContext').hidden=!files;
    $('fileContext').title=detail;setText($('fileMeta'),files?count+' · '+bytes:'');setText($('fileNames'),names);
    const fileAction=files?(wantsEdits?'Manage the files for this edit request. ':'Manage read-only file references. ')+detail:'Choose up to 3 workspace files for read-only reference (16 KiB total)';
    const requestAction=wantsEdits?'Choose a new set of files for edit proposals. The current files stay selected unless you confirm a replacement.':'Choose workspace files for edit proposals. You review each proposed change before applying it.';
    $('prepareFileEdits').title=requestAction;
    $('prepareFileEdits').setAttribute('aria-label','Request edits to files. '+requestAction);
    $('attachFiles').title=fileAction;$('attachFiles').setAttribute('aria-label',fileAction);
  }
  function windowOf(source, reserved) {
    if (!Array.isArray(source)) return {items:[],hidden:0};
    const items = [];
    let used = 0, i = source.length - 1;
    // Bound traversal itself; malformed input must not turn into a full-history scan.
    const first = Math.max(0, source.length - LIMIT.turns + (reserved ? 1 : 0));
    for (; i >= first; i--) {
      const x = source[i];
      if (!x || (x.role !== 'user' && x.role !== 'assistant') || typeof x.text !== 'string') continue;
      const value = clip(x.text, x.role === 'user' ? LIMIT.input : LIMIT.reply);
      if (used + value.bytes + reserved > LIMIT.history) break;
      items.push({role:x.role, text:value.text, cut:value.cut}); used += value.bytes;
    }
    return {items:items.reverse(),hidden:i+1};
  }

  // Deliberately limited formatting: bounded literal text and fenced code only.
  // Code is never highlighted by a JS parser or inserted as executable markup.
  function body(el, text) {
    if (!text.includes(fence)) { el.textContent = text; return; }
    const fragment = document.createDocumentFragment();
    const lines = text.split('\n'); let start = 0, inCode = false, blocks = 0;
    const append = (a,b,code) => {
      if (b <= a) return;
      const chunk = lines.slice(a,b).join('\n');
      if (code) {
        const pre = document.createElement('pre'), child = document.createElement('code');
        child.textContent = chunk; pre.append(child); fragment.append(pre);
      } else { fragment.append(document.createTextNode(chunk)); }
    };
    for (let i=0;i<lines.length;i++) {
      const line = lines[i];
      if (line.length > 45 || !line.startsWith(fence) || line.startsWith(fence + fence[0])) continue;
      const lang = line.slice(3).trim();
      if (inCode) {
        if (lang) continue;
        append(start,i,true); inCode = false; start = i+1;
      } else {
        if (blocks >= 12 || !/^[a-z0-9_+.#-]{0,30}$/i.test(lang)) continue;
        append(start,i,false); inCode = true; blocks++; start = i+1;
      }
    }
    append(start,lines.length,inCode); el.replaceChildren(fragment);
  }
  function makeRow(x) {
    const el = document.createElement('li'), label = document.createElement('div'), content = document.createElement('div');
    el.className = 'message '+x.role; label.className = 'byline'; content.className = 'message-body';
    label.textContent = (x.role === 'user' ? 'You' : 'SleepyCode') + (x.cut ? ' · Display shortened' : '');
    body(content,x.text); el.append(label, content);
    return {el, content, ...x};
  }
  const equalRow = (a,b) => a && b && a.role === b.role && a.text === b.text && a.cut === b.cut;
  function reconcile(items) {
    if (items.length && records.length && !equalRow(records[0],items[0])) {
      const offset = records.findIndex(r => equalRow(r,items[0]));
      if (offset>0) records.splice(0,offset).forEach(r=>r.el.remove());
    }
    let i = 0;
    while (i < items.length && i < records.length && equalRow(records[i],items[i])) i++;
    // Appending plain text to the same turn does not recreate the transcript.
    if (i === records.length-1 && i >= 0 && i < items.length) {
      const prev = records[i], next = items[i];
      if (prev.role===next.role && prev.cut===next.cut && next.text.startsWith(prev.text)
          && !next.text.includes(fence) && prev.content.childNodes.length===1 && prev.content.firstChild.nodeType===Node.TEXT_NODE) {
        prev.content.firstChild.appendData(next.text.slice(prev.text.length)); prev.text=next.text; i++;
      }
    }
    if (i === items.length && i === records.length) return false;
    records.splice(i).forEach(r=>r.el.remove());
    const additions = document.createDocumentFragment();
    for (;i<items.length;i++) {const r=makeRow(items[i]); records.push(r); additions.append(r.el);}
    messages.append(additions); return true;
  }
  // Partial replies are paint-coalesced and provisional. Never add them to history,
  // use them as approvals, or announce each token to a screen reader.
  function stream(text) {
    nextPartial = typeof text==='string' ? text.slice(0,LIMIT.reply) : '';
    if (!nextPartial) {
      if(partialFrame) cancelAnimationFrame(partialFrame);partialFrame=0;
      if(paintedPartial)partialNode.data='';paintedPartial='';partialBox.hidden=true;
      $('waiting').hidden=!busy;return;
    }
    if(partialFrame || nextPartial===paintedPartial)return;
    partialFrame=requestAnimationFrame(()=>{
      partialFrame=0;const stick=closeToBottom();
      const next=clip(nextPartial,LIMIT.reply).text;
      if(next.startsWith(paintedPartial)) partialNode.appendData(next.slice(paintedPartial.length));
      else partialNode.data=next;
      paintedPartial=next;partialBox.hidden=!next;$('waiting').hidden=!busy||!!next;
      if(stick)thread.scrollTop=thread.scrollHeight;
    });
  }
  // An unsent draft survives a hidden/recreated view only while its extension host
  // lives. Never call VS Code setState: pasted code must not be silently persisted.
  function flushDraft(force=false) {
    clearTimeout(draftTimer);draftTimer=0;
    if(!ready || !chatOpen() || !locallyEdited)return;
    const value=prompt.value, valid=clip(value,LIMIT.input);
    const text=valid.cut ? '' : value;
    if(force || text!==syncedDraft){syncedDraft=text;tellThread('draft',{text});}
  }
  function edited() {
    locallyEdited=true;checkInput();clearTimeout(draftTimer);draftTimer=setTimeout(flushDraft,180);
  }
  function checkInput() {
    inputBytes = encoder.encode(prompt.value.slice(0,LIMIT.input+1)).length;
    const over = inputBytes>LIMIT.input || prompt.value.length>LIMIT.input;
    prompt.setAttribute('aria-invalid', String(over));
    const show = over || inputBytes >= LIMIT.input*0.8;
    $('count').hidden=!show; $('count').classList.toggle('invalid',over);
    setText($('count'),show ? (over?'Too long; draft not retained: ':'') + inputBytes.toLocaleString('en-US')+' / 16,384 bytes':'');
    if (over) prompt.setAttribute('aria-describedby','inputHint count'); else prompt.setAttribute('aria-describedby','inputHint');
    $('send').disabled = !ready || !chatOpen() || !auth.model || busy || sendPending !== null || over || !prompt.value.trim();
    $('clear').disabled = !ready || !chatOpen() || busy || (!records.length&&!attached&&!prompt.value);
    picker.disabled=!ready||!chatOpen()||busy||sendPending!==null;
    $('attachFiles').disabled=$('prepareFileEdits').disabled=picker.disabled||!auth.model;
    $('reviewFileEdits').disabled=picker.disabled||!auth.model||!fileProposal;
    $('selectModel').disabled=picker.disabled; $('account').disabled=!ready||!chatOpen()||busy;
    if(ready) picker.title=threadName+' · '+(picker.disabled?'Wait for the request or press Stop before switching.':'Manage chats and threads');
    threadHistoryControls();
  }
  function controls() {
    $('send').hidden=busy; $('cancel').hidden=!busy; prompt.disabled=!ready||!chatOpen();
    $('attach').disabled=!ready||!chatOpen()||busy;
    $('apply').disabled=!chatOpen()||busy||!proposal; $('editBar').hidden=!proposal;
    $('waiting').hidden=!busy||!!paintedPartial; checkInput();
  }
  function endPending() {
    clearTimeout(acknowledgementTimer); acknowledgementTimer=0; sendPending=null;
  }
  function onState(data) {
    if(!Number.isSafeInteger(data.threadId)||data.threadId<0) return;
    const previousAuth=auth, before=auth.status, focused=document.activeElement, focusWasInAuth=$('authGate').contains(focused);
    const focusWasInChat=[$('headerActions'),$('sessionTools'),$('threadTools'),$('dock'),thread].some(region=>region.contains(focused));
    auth=authState(data.auth);
    const connected=chatOpen(), sessionEnded=seenSession&&auth.status==='signedOut';
    // The first signed-in snapshot may contain a reference explicitly approved
    // in the editor's native chooser before this webview was opened.
    const sameFileScope=connected&&(!ready||(before===auth.status&&previousAuth.label===auth.label&&previousAuth.model===auth.model));
    if(sessionEnded){seenSession=false;readingLocal=false;}
    if(connected)seenSession=true;
    const threadChanged=ready&&data.threadId!==threadId, reset=threadChanged||sessionEnded||data.draftCleared===true;
    const previousName=threadName;
    const promptWasFocused=threadChanged&&document.activeElement===prompt;
    if(threadChanged) {
      // Even identical text in two threads must not share the previous DOM,
      // selection or pending request; never flush the previous draft here.
      if(promptWasFocused) prompt.blur();
      messages.replaceChildren();records=[];lastAssistant='';composition=false;
    }
    threadId=data.threadId;
    threadName=threadId ? (clip(safeText(data.threadName,320),256).text.replace(/\s+/gu,' ').trim()||'Untitled thread') : 'Workspace chat';
    const labelText=(threadId?'Local thread: ':'')+threadName;
    setText($('threadKind'),threadId?'LOCAL THREAD':'CHAT');
    setText($('threadName'),threadName);
    picker.setAttribute('aria-label',labelText+'. Manage chats and threads');
    thread.setAttribute('aria-label','Conversation: '+labelText);
    const stick = threadChanged || forceBottom || closeToBottom();
    const nextBusy = connected&&!reset&&data.busy === true, wasBusy=busy;
    const nextId = nextBusy && typeof data.streamId==='string' && data.streamId.length<=128 ? data.streamId : '';
    const streamChanged = streamId!==nextId;
    if (streamChanged||reset) stream(''); // discard queued/painted text from the previous turn
    streamId=nextId;
    const hasPartial=nextBusy&&typeof data.partial==='string'&&data.partial.length>0;
    // Reserve capacity on the opening snapshot, before the first lightweight
    // partial arrives, so token updates never have to rebuild or trim history.
    const window = windowOf(data.entries, streamId || hasPartial ? LIMIT.reply : 0);
    const latest = window.items.at(-1);
    const assistant = latest && latest.role==='assistant' ? latest.text : '';
    const original = sendPending;
    const lastUser = window.items.findLast ? window.items.findLast(x=>x.role==='user') : window.items.slice().reverse().find(x=>x.role==='user');
    const omitted=Math.max(0,Number.isSafeInteger(data.omitted)?data.omitted:0);
    logicalCount=omitted+(Array.isArray(data.entries)?data.entries.length:0);
    const error = safeText(data.error);
    if (connected && !reset && !ready && !locallyEdited && typeof data.draft==='string') {
      const saved=clip(data.draft,LIMIT.input);
      if(!saved.cut){prompt.value=saved.text;syncedDraft=saved.text;}
    }
    if (reset) {
      clearTimeout(draftTimer);draftTimer=0;syncedDraft='';locallyEdited=false;prompt.value='';endPending();
    } else if (original!==null && logicalCount>sentAtCount && lastUser && lastUser.text===original.trim()) {
      // Busy can be sent before the key, model or selection is validated. Only a
      // new matching user turn counts. A newer draft always wins the race.
      endPending();
      if(prompt.value===original) {prompt.value='';locallyEdited=true;}
      flushDraft(true);
    } else if(original!==null && (error || (wasBusy&&!nextBusy))) {
      endPending(); // rejected/stopped before acceptance: keep text for retry
    } else if(original!==null && nextBusy && acknowledgementTimer) {
      clearTimeout(acknowledgementTimer);acknowledgementTimer=0;
    }
    const hidden=omitted+window.hidden;
    setShownText($('omitted'),hidden ? hidden+' earlier '+(hidden===1?'message is':'messages are')+' outside this window.' : '');
    reconcile(window.items);
    $('welcome').hidden=!!records.length||nextBusy;
    const label=reset||!connected?'':safeText(data.draftContext,350);
    const files=sameFileScope&&!reset&&auth.model&&!document.hidden ? reviewedFiles(data.fileContext) : null;
    showAttachments(label,files);
    const selectionEdit=connected&&!reset&&!files&&data.canApply===true ? safeText(data.proposalId,160) : '';
    const edits=sameFileScope&&!reset&&!nextBusy&&auth.model&&!document.hidden&&data.fileContext==null&&!label ? reviewedProposal(data.fileProposal) : null;
    // Conflicting edit types are not acted on from the webview.
    proposal=edits?'':selectionEdit;
    showFileProposal(selectionEdit?null:edits);
    busy=nextBusy; ready=true; hostError=error; localError=''; updateError();
    // A named request is provisional until the pair is saved. Restore the
    // failed/canceled prompt only in the same idle conversation and only into
    // an empty composer; it remains volatile and is never automatically sent.
    if (connected && !reset && threadId>0 && !busy && prompt.value==='' && typeof data.recoverDraft==='string' && data.recoverDraft) {
      const recovered=clip(data.recoverDraft,LIMIT.input);
      if(!recovered.cut&&recovered.text.trim()){
        prompt.value=recovered.text;locallyEdited=true;flushDraft(true);
      }
    }
    setShownText($('notice'),safeText(data.notice));
    $('cancel').disabled=false;
    hasLocalHistory=window.items.length>0; historyBusy=data.historyBusy===true;
    const authTitle=renderAuth();
    stream(hasPartial ? data.partial : ''); controls();
    if(before!==auth.status && (focusWasInAuth||(!connected&&before==='signedIn'&&focusWasInChat))) {
      if(connected) (auth.model?prompt:$('selectModel')).focus();
      else if(auth.status==='signingIn') $('cancelSignIn').focus();
      else if(auth.status==='signedOut') $('signIn').focus();
      else $('authGate').focus();
    } else if(promptWasFocused&&!picker.disabled) picker.focus();
    if (stick) thread.scrollTop=thread.scrollHeight;
    forceBottom=false;
    if (before!==auth.status) status(connected?'Signed in to SleepyAI.':authTitle+'.');
    else if (!connected || error) status('');
    else if (threadChanged) status('Opened '+labelText+'.');
    else if (previousName && previousName!==threadName) status('Renamed local thread to '+threadName+'.');
    else if (busy && (!wasBusy||streamChanged)) status('Request in progress.');
    else if (assistant && (assistant!==lastAssistant || wasBusy)) status('SleepyCode reply available.');
    else if (wasBusy&&!busy) status('Request finished.');
    else if (data.notice) status(safeText(data.notice));
    lastAssistant=assistant;
  }
  function captureDraft(data) {
    const nonce=data.nonce;
    if(!ready||!chatOpen()||document.visibilityState!=='visible'||data.threadId!==threadId||
       !validUuid(nonce))return;
    // A native palette switch can arrive before the edit debounce. Answer only
    // this host challenge; never flush, truncate, persist or send the user's input.
    const snapshot=clip(prompt.value,LIMIT.input);
    tellThread('draftSnapshot',snapshot.cut?{nonce,hasUnsent:true}:{nonce,text:snapshot.text});
  }
  window.addEventListener('message',e=>{
    const data=e.data;
    if(data?.type==='state') onState(data);
    else if(data?.type==='captureDraft') captureDraft(data);
    else if(data?.type==='partial' && busy && streamId && data.streamId===streamId && typeof data.partial==='string') stream(data.partial);
  });
  $('composer').addEventListener('submit',event=>{
    event.preventDefault(); checkInput(); if ($('send').disabled) return;
    flushDraft(); sentAtCount=logicalCount;sendPending=prompt.value; forceBottom=true; localError=''; updateError(); checkInput();
    acknowledgementTimer=setTimeout(()=>{
      if(sendPending===null)return;
      endPending(); localError='The extension has not confirmed your message. Your draft was kept.'; updateError(); checkInput();
    },10000);
    // The host compares the actual current approval to this exact opaque ID.
    // A stale click must fail there rather than silently using changed files.
    const send={text:prompt.value.trim()};
    if(fileAttachment)send.fileId=fileAttachment.id;
    tellThread('send',send);
  });
  prompt.addEventListener('input',edited);
  prompt.addEventListener('compositionstart',()=>{composition=true;});
  prompt.addEventListener('compositionend',()=>{composition=false;});
  prompt.addEventListener('keydown',e=>{
    if (e.key==='Enter'&&!e.shiftKey&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.isComposing&&!composition&&e.keyCode!==229) {
      e.preventDefault(); if(!e.repeat&&!busy) $('composer').requestSubmit();
    }
  });
  $('cancel').addEventListener('click',()=>{if(busy){$('cancel').disabled=true;tellThread('cancel');}});
  $('signIn').addEventListener('click',()=>{if(ready&&auth.status==='signedOut')tell('signIn');});
  $('cancelSignIn').addEventListener('click',()=>{if(auth.status==='signingIn')tell('cancelSignIn');});
  $('reopenSignIn').addEventListener('click',()=>{if(auth.canReopen)tell('reopenSignIn');});
  $('selectModel').addEventListener('click',()=>{if(!$('selectModel').disabled)tell('selectModel');});
  $('account').addEventListener('click',()=>{if(!$('account').disabled)tell('account');});
  $('openLocal').addEventListener('click',()=>{
    if(!localAvailable())return;
    readingLocal=true;renderAuth();$('localBack').focus();
  });
  $('localBack').addEventListener('click',()=>{
    readingLocal=false;renderAuth();
    if(!$('openLocal').hidden)$('openLocal').focus();
  });
  picker.addEventListener('click',()=>{if(!picker.disabled){flushDraft();tell('threads');}});
  historyButton.addEventListener('click',()=>{
    // The native chooser owns searches, results, export and destination approval.
    // Only the current visible local thread ID crosses this view boundary.
    if(canOpenHistory()&&!historyButton.disabled)tellThread('threadHistory');
  });
  $('attach').addEventListener('click',()=>{if(ready&&chatOpen()&&!busy)tellThread('attachSelection');});
  $('attachFiles').addEventListener('click',()=>{
    if(ready&&chatOpen()&&auth.model&&!busy&&sendPending===null&&!$('attachFiles').disabled)tellThread('attachFiles');
  });
  $('prepareFileEdits').addEventListener('click',()=>{
    if(ready&&chatOpen()&&auth.model&&!busy&&sendPending===null&&!$('prepareFileEdits').disabled)tellThread('prepareFileEdits');
  });
  $('reviewFileEdits').addEventListener('click',()=>{
    if(ready&&chatOpen()&&auth.model&&!busy&&sendPending===null&&fileProposal&&!$('reviewFileEdits').disabled){
      $('reviewFileEdits').disabled=true;tellThread('reviewFileEdits',{id:fileProposal.id});
    }
  });
  $('apply').addEventListener('click',()=>{if(proposal&&!busy){$('apply').disabled=true;tellThread('apply',{id:proposal});}});
  // Controller shows VS Code's native confirmation; it publishes draftCleared
  // only after confirmation. Do not discard a draft for a canceled dialog.
  $('clear').addEventListener('click',()=>{if(!busy&&!$('clear').disabled)tellThread('clear');});
  function starter(question) {if(!chatOpen())return;if(!prompt.value){prompt.value=question;edited();}prompt.focus();prompt.setSelectionRange(prompt.value.length,prompt.value.length);}
  $('explain').addEventListener('click',()=>starter('Explain how this function works:\n'));
  $('review').addEventListener('click',()=>starter('Review this change and suggest an improvement:\n'));
  function hideView() {
    flushDraft();
    if(fileAttachment||fileProposal){showAttachments(selectedRangeLabel,null);showFileProposal(null);checkInput();}
  }
  document.addEventListener('visibilitychange',()=>{if(document.hidden)hideView();threadHistoryControls();});
  window.addEventListener('pagehide',()=>{hideView();clearTimeout(acknowledgementTimer);if(partialFrame)cancelAnimationFrame(partialFrame);},{once:true});
  tell('ready');
})();
