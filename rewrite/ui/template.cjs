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
    <div class="header-actions">
      <button id="configure" class="icon-button" type="button" title="Configure model and API key" aria-label="Configure model and API key"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M3 6h4m4 0h6M3 14h8m4 0h2"/><circle cx="9" cy="6" r="2"/><circle cx="13" cy="14" r="2"/></svg></button>
      <button id="clear" class="icon-button" type="button" title="Clear conversation" aria-label="Clear conversation" disabled><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M4.5 5.5h11M8 5.5V4h4v1.5m-6 0 .7 10.1a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9L14 5.5M8.6 8.4v5.3m2.8-5.3v5.3"/></svg></button>
    </div>
  </header>
  <div class="thread-tools">
    <button id="threads" class="thread-picker" type="button" aria-label="Chat context loading" disabled>
      <span id="threadKind" class="thread-kind" aria-hidden="true">CHAT</span>
      <span id="threadName" class="thread-name" dir="auto">Loading chat…</span>
      <svg aria-hidden="true" viewBox="0 0 20 20"><path d="m6 8 4 4 4-4"/></svg>
    </button>
  </div>
  <main id="thread" tabindex="0" aria-label="Conversation">
    <section id="welcome" aria-labelledby="welcomeTitle">
      <p class="eyebrow"><span></span> CODE ASSISTANT</p>
      <h2 id="welcomeTitle">What are you<br>working on?</h2>
      <p class="welcome-copy">Ask about your code, or attach a selection from the editor.</p>
      <div class="starters" aria-label="Suggested prompts">
        <button type="button" id="explain"><span aria-hidden="true">↳</span> Explain a function</button>
        <button type="button" id="review"><span aria-hidden="true">↳</span> Review a change</button>
      </div>
    </section>
    <p id="omitted" class="view-note" hidden></p>
    <ol id="messages" aria-label="Messages"></ol>
    <div id="partial" class="message assistant" hidden><div class="byline">SleepyCode · writing</div><div id="partialText" class="message-body" aria-live="off"></div></div>
    <div id="waiting" class="waiting" hidden><span aria-hidden="true"></span> Waiting for a reply…</div>
  </main>
  <footer class="dock">
    <div id="notice" class="feedback info" hidden></div>
    <div id="error" class="feedback problem" role="alert" hidden></div>
    <div id="editBar" class="edit-bar" hidden><span>Edit available</span><button id="apply" type="button">Review edit</button></div>
    <form id="composer" autocomplete="off">
      <div id="context" class="context" hidden><span aria-hidden="true" class="context-glyph">⌖</span><span id="contextLabel"></span></div>
      <label class="sr-only" for="prompt">Message SleepyCode</label>
      <textarea id="prompt" rows="3" maxlength="16384" placeholder="Message SleepyCode…" aria-describedby="inputHint" spellcheck="false" disabled></textarea>
      <div class="compose-actions">
        <button id="attach" type="button" class="attach" title="Attach selected editor text"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="m6.4 11.2 5.5-5.5a2.1 2.1 0 0 1 3 3l-7 7a3.5 3.5 0 0 1-5-5l7.1-7.1"/></svg><span>Selection</span></button>
        <span class="spacer"></span>
        <button id="send" class="send" type="submit" title="Send message" disabled>Send <span aria-hidden="true">↑</span></button>
        <button id="cancel" class="cancel" type="button" hidden>Stop <span aria-hidden="true">■</span></button>
      </div>
    </form>
    <div class="hint-row"><span id="inputHint">Enter to send · Shift+Enter for a new line</span><span id="count" hidden></span></div>
  </footer>
</div>
<div id="announcement" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
<script nonce="` + esc(nonce) + `" src="` + esc(scriptUri) + `"></script>
</body></html>`;
}
exports.render = render;
