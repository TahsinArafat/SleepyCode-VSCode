/* No client framework, timers at rest, persisted conversation or provider connection. */
(() => {
  'use strict';
  const host = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const thread = $('thread'), messages = $('messages'), prompt = $('prompt');
  const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', {ignoreBOM:true});
  const LIMIT = {turns:32, input:16384, reply:24576, history:65536};
  const fence = String.fromCharCode(96).repeat(3);
  let records = [], ready = false, busy = false, sendPending = null, acknowledgementTimer = 0;
  let proposal = '', attached = false, inputBytes = 0, composition = false;
  let hostError = '', localError = '', forceBottom = false, lastAssistant = '';
  let logicalCount=0, wireLength=0, wireOmitted=0, sentAtCount=0, draftTimer=0, syncedDraft='', locallyEdited=false;
  let partialFrame=0, nextPartial='', paintedPartial='';
  const partialBox=$('partial'), partialNode=document.createTextNode(''); $('partialText').append(partialNode);
  const closeToBottom=()=>thread.scrollHeight-thread.scrollTop-thread.clientHeight<=32;
  function tell(type, params = {}) { host.postMessage(Object.assign({type}, params)); }
  function setText(el, value) { if (el.textContent !== value) el.textContent = value; }
  function status(value) { setText($('announcement'), value); }
  function setShownText(el, value) { el.hidden = !value; setText(el, value); }
  function updateError() { setShownText($('error'), localError || hostError); }
  function safeText(value, units = 700) { return typeof value === 'string' ? value.slice(0,units) : ''; }

  // Prefix work is bounded even if a host sends an unexpectedly large string.
  function clip(value, limit) {
    const prefix = value.slice(0, limit);
    const bytes = encoder.encode(prefix);
    if (prefix.length === value.length && bytes.length <= limit) return {text:value, bytes:bytes.length, cut:false};
    let end = Math.min(limit, bytes.length);
    while (end < bytes.length && end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    return {text:decoder.decode(bytes.subarray(0, end)), bytes:end, cut:true};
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
      if(paintedPartial)partialNode.data='';paintedPartial='';partialBox.hidden=true;return;
    }
    if(partialFrame || nextPartial===paintedPartial)return;
    partialFrame=requestAnimationFrame(()=>{
      partialFrame=0;const stick=closeToBottom();
      const next=clip(nextPartial,LIMIT.reply).text;
      if(next.startsWith(paintedPartial)) partialNode.appendData(next.slice(paintedPartial.length));
      else partialNode.data=next;
      paintedPartial=next;partialBox.hidden=!next;if(stick)thread.scrollTop=thread.scrollHeight;
    });
  }
  // An unsent draft survives a hidden/recreated view only while its extension host
  // lives. Never call VS Code setState: pasted code must not be silently persisted.
  function flushDraft(force=false) {
    clearTimeout(draftTimer);draftTimer=0;
    if(!ready || !locallyEdited)return;
    const value=prompt.value, valid=clip(value,LIMIT.input);
    const text=valid.cut ? '' : value;
    if(force || text!==syncedDraft){syncedDraft=text;tell('draft',{text});}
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
    $('send').disabled = !ready || busy || sendPending !== null || over || !prompt.value.trim();
    $('clear').disabled = !ready || busy || (!records.length&&!attached&&!prompt.value);
  }
  function controls() {
    $('send').hidden=busy; $('cancel').hidden=!busy;
    $('attach').disabled=!ready||busy;
    $('apply').disabled=busy||!proposal; $('editBar').hidden=!proposal;
    $('waiting').hidden=!busy||!!nextPartial; checkInput();
  }
  function endPending() {
    clearTimeout(acknowledgementTimer); acknowledgementTimer=0; sendPending=null;
  }
  function sameStreamingWindow(data) {
    // Native providers may emit several chunks per paint. Avoid re-encoding a
    // stable transcript and avoid a forced layout on each one. Visible strings
    // are compared, not just counts, so edits never get mistaken for progress.
    const entries=data.entries;
    if(!busy||!nextPartial||data.busy!==true||!data.partial||typeof data.partial!=='string'||
       sendPending!==null||data.draftCleared===true||!Array.isArray(entries)||entries.length!==wireLength||
       (Number.isSafeInteger(data.omitted)?data.omitted:0)!==wireOmitted||
       safeText(data.error)!==hostError||safeText(data.notice)!==$('notice').textContent||
       safeText(data.draftContext,350)!==$('contextLabel').textContent||
       (data.canApply===true?safeText(data.proposalId,160):'')!==proposal)return false;
    const offset=entries.length-records.length;
    if(offset<0)return false;
    for(let i=0;i<records.length;i++){
      const a=records[i], b=entries[offset+i];
      if(!b||a.cut||a.role!==b.role||a.text!==b.text)return false;
    }
    return true;
  }
  function onState(data) {
    if(sameStreamingWindow(data)){stream(data.partial);return;}
    const stick = forceBottom || closeToBottom();
    const nextBusy = data.busy === true, wasBusy=busy;
    // Reserve a partial turn only when streaming; the total visible text, not
    // just the completed history, remains within 32 turns and 64 KiB.
    const hasPartial=nextBusy&&typeof data.partial==='string'&&data.partial.length>0;
    const window = windowOf(data.entries, hasPartial ? LIMIT.reply : 0);
    const latest = window.items.at(-1);
    const assistant = latest && latest.role==='assistant' ? latest.text : '';
    const original = sendPending;
    const lastUser = window.items.findLast ? window.items.findLast(x=>x.role==='user') : window.items.slice().reverse().find(x=>x.role==='user');
    const omitted=Math.max(0,Number.isSafeInteger(data.omitted)?data.omitted:0);
    wireOmitted=omitted;wireLength=Array.isArray(data.entries)?data.entries.length:0;logicalCount=omitted+wireLength;
    const error = safeText(data.error);
    if (!ready && !locallyEdited && typeof data.draft==='string') {
      const saved=clip(data.draft,LIMIT.input);
      if(!saved.cut){prompt.value=saved.text;syncedDraft=saved.text;}
    }
    if (data.draftCleared===true) {
      clearTimeout(draftTimer);syncedDraft='';locallyEdited=false;prompt.value='';endPending();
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
    const label=safeText(data.draftContext,350);
    attached=!!label; setShownText($('contextLabel'),label); $('context').hidden=!attached;
    $('attach').title=attached?'Change or remove attached selection':'Attach selected editor text';
    $('attach').setAttribute('aria-label',$('attach').title);
    proposal=data.canApply===true ? safeText(data.proposalId,160) : '';
    busy=nextBusy; ready=true; hostError=error; localError=''; updateError();
    setShownText($('notice'),safeText(data.notice));
    $('cancel').disabled=false;
    stream(hasPartial ? data.partial : ''); controls();
    if (stick) thread.scrollTop=thread.scrollHeight;
    forceBottom=false;
    if (error) status('');
    else if (busy && !wasBusy) status('Request in progress.');
    else if (assistant && (assistant!==lastAssistant || wasBusy)) status('SleepyCode reply available.');
    else if (wasBusy&&!busy) status('Request finished.');
    else if (data.notice) status(safeText(data.notice));
    lastAssistant=assistant;
  }
  window.addEventListener('message',e=>{if(e.data && e.data.type==='state') onState(e.data);});
  $('composer').addEventListener('submit',event=>{
    event.preventDefault(); checkInput(); if ($('send').disabled) return;
    flushDraft(); sentAtCount=logicalCount;sendPending=prompt.value; forceBottom=true; localError=''; updateError(); checkInput();
    acknowledgementTimer=setTimeout(()=>{
      if(sendPending===null)return;
      endPending(); localError='The extension has not confirmed your message. Your draft was kept.'; updateError(); checkInput();
    },10000);
    tell('send',{text:prompt.value.trim()});
  });
  prompt.addEventListener('input',edited);
  prompt.addEventListener('compositionstart',()=>{composition=true;});
  prompt.addEventListener('compositionend',()=>{composition=false;});
  prompt.addEventListener('keydown',e=>{
    if (e.key==='Enter'&&!e.shiftKey&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.isComposing&&!composition&&e.keyCode!==229) {
      e.preventDefault(); if(!e.repeat&&!busy) $('composer').requestSubmit();
    }
  });
  $('cancel').addEventListener('click',()=>{if(busy){$('cancel').disabled=true;tell('cancel');}});
  $('configure').addEventListener('click',()=>tell('configure'));
  $('attach').addEventListener('click',()=>{if(ready&&!busy)tell('attachSelection');});
  $('apply').addEventListener('click',()=>{if(proposal&&!busy){$('apply').disabled=true;tell('apply',{id:proposal});}});
  // Controller shows VS Code's native confirmation; it publishes draftCleared
  // only after confirmation. Do not discard a draft for a canceled dialog.
  $('clear').addEventListener('click',()=>{if(!busy&&!$('clear').disabled)tell('clear');});
  function starter(question) {if(!prompt.value){prompt.value=question;edited();}prompt.focus();prompt.setSelectionRange(prompt.value.length,prompt.value.length);}
  $('explain').addEventListener('click',()=>starter('Explain how this function works:\n'));
  $('review').addEventListener('click',()=>starter('Review this change and suggest an improvement:\n'));
  document.addEventListener('visibilitychange',()=>{if(document.hidden)flushDraft();});
  window.addEventListener('pagehide',()=>{flushDraft();clearTimeout(acknowledgementTimer);if(partialFrame)cancelAnimationFrame(partialFrame);},{once:true});
  tell('ready');
})();
