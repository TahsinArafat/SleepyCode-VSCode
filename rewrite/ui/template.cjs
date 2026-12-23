'use strict';

// This template only interpolates extension-generated resource URIs and a nonce.
// Host messages, user prompts and provider replies are rendered as text by panel.js.
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
function render({scriptUri, styleUri, cspSource, nonce}) {
  if (!/^[A-Za-z0-9+/_=-]{8,128}$/.test(String(nonce))) throw new Error('Invalid webview nonce');
  const sources = String(cspSource).trim().split(/\s+/);
  if (!sources.length || !sources.every(s => s === "'self'" || /^(?:(?:http|https|vscode[a-z0-9-]*):\/\/[a-z0-9*.\[\]:-]+\/?|vscode[a-z0-9-]*:)$/i.test(s))) throw new Error('Invalid webview resource origin');
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none'; style-src " + sources.join(' ') + "; script-src 'nonce-" + nonce + "'";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="` + esc(policy) + `">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="` + esc(styleUri) + `"><title>SleepyCode chat</title></head>
<body>
<div class="app">
  <header class="masthead">
    <div class="wordmark"><span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="M7.6 5.5 3.2 10l4.4 4.5M12.4 5.5l4.4 4.5-4.4 4.5"/></svg></span><h1>SleepyCode</h1></div>
    <div id="headerActions" class="header-actions" hidden>
      <button id="account" class="icon-button" type="button" title="SleepyAI account" aria-label="SleepyAI account"><svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="10" cy="6.7" r="3"/><path d="M4.2 16.3v-1a5.8 5.8 0 0 1 11.6 0v1"/></svg></button>
      <button id="clear" class="icon-button" type="button" title="Clear conversation" aria-label="Clear conversation" disabled><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M4.5 5.5h11M8 5.5V4h4v1.5m-6 0 .7 10.1a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9L14 5.5M8.6 8.4v5.3m2.8-5.3v5.3"/></svg></button>
    </div>
  </header>
  <main id="authGate" class="auth-gate" aria-labelledby="authTitle" tabindex="-1">
    <div class="auth-content">
      <p class="eyebrow"><span></span> SLEEPYAI ACCOUNT</p>
      <h2 id="authTitle">Sign in to SleepyCode</h2>
      <p id="authSummary" class="auth-summary">Ask about your code, review a change, or get help with an edit.</p>
      <div id="challenge" class="challenge" hidden>
        <span>Verification code</span>
        <code id="userCode"></code>
        <p>Use this code only on the official SleepyAI page.</p>
      </div>
      <div id="authActions" class="auth-actions">
        <button id="signIn" class="primary" type="button" aria-describedby="authBrowser" disabled>Sign in with SleepyAI <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M8 5H4v11h11v-4M11 4h5v5M16 4l-7 7"/></svg></button>
        <button id="cancelSignIn" class="secondary" type="button" hidden>Cancel sign-in</button>
        <button id="reopenSignIn" class="secondary" type="button" hidden>Open SleepyAI again</button>
      </div>
      <p id="authBrowser" class="auth-browser">Your browser opens so you can sign in securely on SleepyAI.</p>
      <p id="authDetail" class="feedback info" role="status" hidden></p>
    </div>
  </main>
  <div id="sessionTools" class="session-tools" hidden>
    <div class="identity"><span class="identity-dot" aria-hidden="true"></span><span id="accountLabel" class="account-label" dir="auto"></span><span id="plan" class="plan" hidden></span></div>
    <button id="selectModel" class="model-button" type="button"><span id="modelLabel" dir="auto">Choose model</span><svg aria-hidden="true" viewBox="0 0 20 20"><path d="m6 8 4 4 4-4"/></svg></button>
  </div>
  <p id="historyModeNote" class="history-mode-note" hidden>This chat is temporary. For private saved threads, sign out then sign in again.</p>
  <div id="threadTools" class="thread-tools" hidden>
    <button id="threads" class="thread-picker" type="button" aria-label="Chat context loading" disabled>
      <span id="threadKind" class="thread-kind" aria-hidden="true">CHAT</span>
      <span id="threadName" class="thread-name" dir="auto">Loading chat…</span>
      <svg aria-hidden="true" viewBox="0 0 20 20"><path d="m6 8 4 4 4-4"/></svg>
    </button>
    <button id="threadHistory" class="thread-history secondary" type="button" aria-label="Thread history" disabled hidden>
      <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M4 8a6 6 0 1 1 0 4m0-7v3h3m3-2v4l2 1.5"/></svg>
      <span class="history-wide">Thread history…</span><span class="history-narrow">History…</span>
    </button>
  </div>
  <main id="thread" tabindex="0" aria-label="Conversation" hidden>
    <section id="welcome" aria-labelledby="welcomeTitle">
      <p class="eyebrow"><span></span> CODE ASSISTANT</p>
      <h2 id="welcomeTitle">What are you<br>working on?</h2>
      <p id="welcomeCopy" class="welcome-copy">Ask about your code, or attach an editor selection or workspace files.</p>
      <div class="starters" aria-label="Suggested prompts">
        <button type="button" id="explain"><span aria-hidden="true">↳</span><span id="explainLabel">Explain a function</span></button>
        <button type="button" id="review"><span aria-hidden="true">↳</span><span id="reviewLabel">Review a change</span></button>
      </div>
    </section>
    <p id="omitted" class="view-note" hidden></p>
    <ol id="messages" aria-label="Messages"></ol>
    <div id="partial" class="message assistant" hidden><div class="byline">SleepyCode · writing</div><div id="partialText" class="message-body" aria-live="off"></div></div>
    <div id="waiting" class="waiting" hidden><span aria-hidden="true"></span> Waiting for a reply…</div>
    <section id="workflowRun" class="workflow-run" aria-label="Workflow activity" hidden>
      <p class="workflow-heading" role="status" aria-atomic="true"><strong id="workflowRole"></strong><span id="workflowPhase"></span></p>
      <details id="workflowTrace" hidden><summary id="traceSummary">Steps</summary><ol id="workflowSteps"></ol></details>
    </section>
  </main>
  <footer id="dock" class="dock" hidden>
    <div id="notice" class="feedback info" hidden></div>
    <div id="error" class="feedback problem" role="alert" hidden></div>
    <div id="editBar" class="edit-bar" hidden><span>Edit available</span><button id="apply" type="button">Review edit</button></div>
    <div id="fileEditBar" class="edit-bar file-edit-bar" hidden><button id="reviewFileEdits" type="button" disabled>Review proposed edits</button></div>
    <div id="agentBar" class="agent-bar" hidden>
      <div class="mode-picker" role="group" aria-label="Conversation mode">
        <button id="chatMode" type="button" aria-pressed="true" aria-describedby="modeHint" title="Chat without agent tools" disabled>Chat</button>
        <button id="agentMode" type="button" aria-pressed="false" aria-describedby="modeHint" title="Let the model request workspace tools for your review" disabled>Agent</button>
      </div>
      <button id="chooseProfile" class="workflow-choice" type="button" hidden disabled title="Choose Plan, Explore or Review in the editor. You enter the task there; this draft is not sent." aria-label="Choose a Plan, Explore or Review workflow in the editor">Workflow…</button>
      <span id="modeHint" class="mode-hint"></span>
    </div>
    <div id="toolStatus" class="tool-status" role="status" aria-live="polite" aria-atomic="true" hidden><span id="toolPhase"></span><span id="toolLabel"></span></div>
    <form id="composer" autocomplete="off">
      <div id="context" class="context" hidden><span class="context-kind">Edit selection</span><span id="contextLabel"></span></div>
      <div id="fileContext" class="context" hidden><span id="fileKind" class="context-kind">Read-only</span><span id="fileMeta"></span><span id="fileNames" dir="auto"></span></div>
      <label class="sr-only" for="prompt">Message SleepyCode</label>
      <textarea id="prompt" rows="3" maxlength="16384" placeholder="Message SleepyCode…" aria-describedby="inputHint" spellcheck="false" disabled></textarea>
      <div class="compose-actions">
        <button id="attach" type="button" class="attach" title="Attach editor selection for edit review" aria-label="Attach editor selection for edit review"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M6 4H4v3m10-3h2v3M4 13v3h2m10-3v3h-2M7 9h6m-6 3h4"/></svg><span>Selection</span></button>
        <button id="attachFiles" type="button" class="attach" title="Attach workspace files for read-only reference" aria-label="Attach workspace files for read-only reference" disabled><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M5 3h6l4 4v10H5zM11 3v4h4M8 10h4m-4 3h4"/></svg><span>Files…</span></button>
        <span class="spacer"></span>
        <button id="send" class="send" type="submit" title="Send message" disabled>Send <span aria-hidden="true">↑</span></button>
        <button id="cancel" class="cancel" type="button" hidden>Stop <span aria-hidden="true">■</span></button>
      </div>
    </form>
    <div class="hint-row">
      <span id="inputHint"><span id="keyboardHint"><span id="sendKey">Enter to send</span><span id="newLineKey" class="optional-hint"> · Shift+Enter for a new line</span></span><span id="needsModel" hidden>Choose a model to send messages.</span></span>
      <button id="prepareFileEdits" class="file-edits-action" type="button" title="Choose workspace files for edit proposals. You review each proposed change before applying it." disabled>Request edits to files…</button>
      <span id="count" hidden></span>
    </div>
  </footer>
</div>
<div id="announcement" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
<script nonce="` + esc(nonce) + `" src="` + esc(scriptUri) + `"></script>
</body></html>`;
}
exports.render = render;
