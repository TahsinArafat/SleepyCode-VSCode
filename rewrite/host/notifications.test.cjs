'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {systemNotify, testNotification, enabled, focused, clean, APP_NAME, SETTING, SETTING_KEY} = require('./notifications.cjs');

function fakeV({focused: isFocused = false, enabledValue = true, appName = 'Visual Studio Code'} = {}) {
  const reads = [];
  return {
    reads,
    env:{appName},
    window:{state:{focused:isFocused}},
    workspace:{
      workspaceFolders:[{uri:{fsPath:'/fixture/workspace'}}],
      getConfiguration(section){ reads.push(section); return {get(key, fallback){ return key === SETTING_KEY ? enabledValue : fallback; }}; },
    },
  };
}
function recorder() {
  const calls = [];
  return {calls, spawn(command, args, opts){ calls.push({command, args, opts}); }};
}

test('automatic notices are gated on setting and editor focus; the test command bypasses focus only', () => {
  const ctx = {extensionPath:'/fixture/ext'};
  const on = recorder(), off = recorder(), foc = recorder(), tst = recorder();
  assert.deepEqual(systemNotify(ctx, fakeV({enabledValue:true}), {subtitle:'Reply ready', message:'done'}, {spawn:on.spawn}), {sent:true, reason:'queued'});
  assert.deepEqual(systemNotify(ctx, fakeV({enabledValue:false}), {message:'done'}, {spawn:off.spawn}), {sent:false, reason:'disabled'});
  assert.deepEqual(systemNotify(ctx, fakeV({focused:true}), {message:'done'}, {spawn:foc.spawn}), {sent:false, reason:'focused'});
  assert.equal(off.calls.length, 0); assert.equal(foc.calls.length, 0);
  // Explicit test still honors the setting but ignores focus.
  assert.equal(testNotification(ctx, fakeV({focused:true}), {spawn:tst.spawn}).sent, true);
  assert.equal(testNotification(ctx, fakeV({enabledValue:false}), {spawn:recorder().spawn}).reason, 'disabled');
  assert.equal(tst.calls.length, 1);
  assert.equal(on.calls.length, 1);
});

test('macOS dispatch keeps title and message as separate argv entries, never interpolated', () => {
  const {calls, spawn} = recorder();
  const old = process.platform;
  Object.defineProperty(process, 'platform', {value:'darwin'});
  try {
    const r = testNotification({extensionPath:'/fixture/ext'}, fakeV(), {spawn});
    assert.equal(r.sent, true);
    assert.equal(calls[0].command, 'osascript');
    const joined = calls[0].args.join('\n');
    assert.ok(joined.includes('display notification (item 2 of argv)'));
    assert.ok(!joined.includes('SleepyCode Rust test notification'));
    assert.equal(calls[0].args.at(-2), APP_NAME);
    assert.match(calls[0].args.at(-1), /native notifications are working/);
  } finally { Object.defineProperty(process, 'platform', {value:old}); }
});

test('windows and linux helpers receive preview-scoped payloads and bundled paths', () => {
  const ctx = {extensionPath:'/fixture/ext'};
  const win = recorder(), lin = recorder();
  const old = process.platform;
  try {
    Object.defineProperty(process, 'platform', {value:'win32'});
    assert.equal(systemNotify(ctx, fakeV(), {message:'hello'}, {spawn:win.spawn}).sent, true);
    assert.equal(win.calls[0].command, 'powershell.exe');
    assert.ok(win.calls[0].args.includes('-File'));
    const script = win.calls[0].args.at(-2);
    assert.equal(script, path.join('/fixture/ext', 'native', 'windows', 'notify.ps1'));
    const payload = JSON.parse(Buffer.from(win.calls[0].args.at(-1), 'base64').toString('utf8'));
    assert.equal(payload.title, APP_NAME); assert.equal(payload.body, 'hello');
    assert.ok(payload.icon.endsWith(path.join('media', 'sleepycode-notification.png')));
    assert.equal(payload.uri, 'vscode://');

    Object.defineProperty(process, 'platform', {value:'linux'});
    assert.equal(systemNotify(ctx, fakeV({appName:'Code - Insiders'}), {message:'hello'}, {spawn:lin.spawn}).sent, true);
    assert.equal(lin.calls[0].command, 'bash');
    assert.equal(lin.calls[0].args[0], path.join('/fixture/ext', 'native', 'linux', 'notify.sh'));
    assert.equal(lin.calls[0].args[1], APP_NAME);
    assert.ok(lin.calls[0].args.includes('vscode-insiders://'));
  } finally { Object.defineProperty(process, 'platform', {value:old}); }
});

test('cleaning, defaults and unsupported platforms fail closed without spawning', () => {
  assert.equal(clean('  a\n b\t c  '), 'a b c');
  assert.equal(clean('x'.repeat(300)).length, 240);
  assert.equal(clean(42), '');
  assert.equal(enabled(fakeV({enabledValue:false})), false);
  assert.equal(enabled({workspace:{getConfiguration(){ throw Error('boom'); }}}), true);
  assert.equal(focused(fakeV({focused:true})), true);
  const rec = recorder();
  assert.deepEqual(systemNotify({extensionPath:'/x'}, fakeV(), {message:'   '}, {spawn:rec.spawn}), {sent:false, reason:'empty'});
  assert.equal(rec.calls.length, 0);
  const old = process.platform;
  try {
    Object.defineProperty(process, 'platform', {value:'freebsd'});
    assert.equal(systemNotify({extensionPath:'/x'}, fakeV(), {message:'hi'}, {spawn:rec.spawn}).reason, 'unsupported');
    assert.equal(rec.calls.length, 0);
  } finally { Object.defineProperty(process, 'platform', {value:old}); }
});
