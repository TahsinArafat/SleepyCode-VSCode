'use strict';
// Preview-scoped native OS notifications, ported from stable's design:
//   - macOS: osascript with argv-separate text (never interpolated)
//   - Windows: bundled PowerShell toast helper with a base64 JSON payload
//   - Linux: bundled bash helper (gdbus D-Bus Notify, notify-send fallback)
// Every notifier is gated on the preview setting and, for automatic notices,
// on VS Code not being focused. The explicit test command bypasses the focus
// gate so the user can see the result in the same session.
const path = require('node:path');

const APP_NAME = 'SleepyCode Rust';
const SETTING = 'sleepycoderust';
const SETTING_KEY = 'systemNotifications';
const TIMEOUT_MS = 20000;
const WINDOWS_TIMEOUT_MS = 30000;

function enabled(v) {
  try { return v?.workspace?.getConfiguration?.(SETTING)?.get?.(SETTING_KEY, true) !== false; }
  catch { return true; }
}

function focused(v) {
  try { return v?.window?.state?.focused === true; }
  catch { return false; }
}

function clean(value, limit = 240) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function spawnDefault(command, args, opts) {
  const {execFile} = require('node:child_process');
  return execFile(command, args, {timeout:opts.timeoutMs, windowsHide:true}, error => {
    if (!error) return;
    if (error.code === 'ENOENT') { opts.onMissing?.(); return; }
    try { opts.onError?.(String(error.message || error).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200)); } catch { /* best effort */ }
  });
}

function vscodeUriScheme(v) {
  const appName = typeof v?.env?.appName === 'string' ? v.env.appName : '';
  return appName.includes('Insiders') ? 'vscode-insiders://' : 'vscode://';
}

function extensionPath(context) {
  return typeof context?.extensionPath === 'string' && context.extensionPath ? context.extensionPath : '';
}

function abs(context, rel) {
  const root = extensionPath(context);
  if (!root) return '';
  return path.join(root, rel);
}

function notifyMacOS(deps, title, message) {
  deps.spawn('osascript', [
    '-e', 'on run argv',
    '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
    '-e', 'end run',
    title,
    message,
  ], {timeoutMs:TIMEOUT_MS, onMissing:deps.onMissing, onError:deps.onError});
}

function notifyWindows(context, v, deps, title, message) {
  const script = abs(context, path.join('native', 'windows', 'notify.ps1'));
  const icon = abs(context, path.join('media', 'sleepycode-notification.png'));
  if (!script || !icon) { deps.onError?.('notification helper missing'); return; }
  const payload = Buffer.from(JSON.stringify({title, body:message, icon, uri:vscodeUriScheme(v)})).toString('base64');
  deps.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script, payload],
    {timeoutMs:WINDOWS_TIMEOUT_MS, onMissing:deps.onMissing, onError:deps.onError});
}

function notifyLinux(context, v, deps, title, message) {
  const script = abs(context, path.join('native', 'linux', 'notify.sh'));
  const icon = abs(context, path.join('media', 'sleepycode-notification.png'));
  if (!script || !icon) { deps.onError?.('notification helper missing'); return; }
  let folder = '';
  try { folder = v?.workspace?.workspaceFolders?.[0]?.uri?.fsPath || ''; } catch { folder = ''; }
  deps.spawn('bash', [script, title, message, icon, vscodeUriScheme(v), folder],
    {timeoutMs:TIMEOUT_MS, onMissing:deps.onMissing, onError:deps.onError});
}

function dispatch(context, v, deps, title, message) {
  switch (process.platform) {
    case 'darwin': notifyMacOS(deps, title, message); return true;
    case 'win32': notifyWindows(context, v, deps, title, message); return true;
    case 'linux': notifyLinux(context, v, deps, title, message); return true;
    default: return false;
  }
}

function systemNotify(context, v, options = {}, deps = {}) {
  const title = clean(options.subtitle, 80) || APP_NAME;
  const message = clean(options.message, 240);
  if (!message) return {sent:false, reason:'empty'};
  if (!enabled(v)) return {sent:false, reason:'disabled'};
  if (focused(v)) return {sent:false, reason:'focused'};
  const spawn = deps.spawn || spawnDefault;
  const safeDeps = {spawn, onMissing:deps.onMissing, onError:deps.onError};
  const ok = dispatch(context, v, safeDeps, title, message);
  return {sent:ok, reason:ok ? 'queued' : 'unsupported'};
}

function testNotification(context, v, deps = {}) {
  const spawn = deps.spawn || spawnDefault;
  const safeDeps = {spawn, onMissing:deps.onMissing, onError:deps.onError};
  const title = APP_NAME;
  const message = 'This is a test system notification from SleepyCode Rust. If you can read this, native notifications are working.';
  if (!enabled(v)) return {sent:false, reason:'disabled'};
  const ok = dispatch(context, v, safeDeps, title, message);
  return {sent:ok, reason:ok ? 'queued' : 'unsupported'};
}

module.exports = {APP_NAME, SETTING, SETTING_KEY, enabled, focused, clean, systemNotify, testNotification, vscodeUriScheme};
