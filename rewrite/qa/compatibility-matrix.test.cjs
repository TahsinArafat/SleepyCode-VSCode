'use strict';
// Read-only source check. Never load VS Code, spawn a process, or inspect user
// data. The stable fixture is a projection of the pinned package.json, not a
// settings export. Run even from a source archive with no .git directory.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..','..');
const doc=fs.readFileSync(path.join(root,'rewrite/docs/LEGACY-COMPATIBILITY.md'),'utf8');
const legacy=require('./compatibility-0.11.1.json');
const preview=require(path.join(root,'package.json'));
const current='sleepycoderust.';
function rows(heading,count){
  const label='## '+heading+'\n',i=doc.indexOf(label);
  assert.notEqual(i,-1,'missing heading: '+heading);
  const section=doc.slice(i+label.length).split(/\n## /,1)[0];
  return section.split('\n').filter(x=>/^\| \x60/.test(x)).map(line=>{
    const row=line.slice(1,-1).split('|').map(x=>x.trim());
    assert.equal(row.length,count,'invalid table: '+line);
    return row;
  });
}
function code(s){
  const match=/^\x60([^\x60]+)\x60$/.exec(s);
  assert.ok(match,'not a literal: '+s); return match[1];
}
const commands = rows('Command palette',4);
const settings = rows('Stable settings',4);
const shortcuts = rows('Keyboard shortcuts',4);
test('pinned source inventory is exact and presentation is exhaustive',()=>{
  assert.equal(legacy.revision,'80f2563c5d50a63dbb25d678e92b187f8df5f7be');
  assert.equal(legacy.packageSha256,'46387cf8b210f0d66b75a6f4cfb8b2ada7b05f76d0ab069520c68c4a60e9aee7');
  assert.equal(legacy.extension,'TahsinArafat.sleepycode-agent');
  assert.equal(legacy.version,'0.11.1');
  assert.deepEqual([Object.keys(legacy.settings).length,legacy.commands.length,legacy.bindings.length,
                    new Set(legacy.bindings.map(b=>b[0])).size],[16,19,6,5]);
  assert.deepEqual(settings.map(r=>code(r[0])),Object.keys(legacy.settings));
  assert.deepEqual(commands.map(r=>code(r[0])),legacy.commands);
  assert.deepEqual(shortcuts.map(r=>r.slice(0,3).map(code)),legacy.bindings.map(b=>b.slice(0,3)));
});
test('every displayed stable setting default matches, including strings, numbers and zero behavior',()=>{
  for(const [setting,def] of settings)assert.deepEqual(JSON.parse(code(def)),legacy.settings[code(setting)]);
  const cases=Object.fromEntries(settings.map(([id,def,policy,notes])=>[code(id),{def,policy,notes}]));
  assert.equal(cases.model.policy,'Choose again');assert.equal(cases.maxSteps.policy,'Fixed ceiling');
  assert.match(cases.maxSteps.notes,/zero \(unlimited\)/);
  assert.match(cases.approvalMode.notes,/must never switch off approval/);
  assert.match(cases.hooks.notes,/block rule is not enforced/);
});
test('new command targets exist, current gaps have no unreviewed successor and unsafe aliases are distinguished',()=>{
  const ids=new Set(preview.contributes.commands.map(row=>row.command));
  assert.equal(ids.size,preview.contributes.commands.length,'duplicate proposed command');
  const sameIntent=[];
  for(const [prev,scope,next] of commands){
    const old=code(prev);
    if(scope==='Not supported'){
      assert.equal(next,'—');
      assert.ok(!ids.has(current+old),'review new potential counterpart: '+old);
    } else{
      assert.ok(['Equivalent action','Partial','Different: never alias'].includes(scope));
      const direct=code(next);
      assert.ok(ids.has(current+direct),'unavailable substitute: '+direct);
      if(scope==='Equivalent action'){assert.equal(old,direct);sameIntent.push(old);}
    }
  }
  assert.deepEqual(sameIntent,['openChat','focus','testSystemNotification','signIn','openLogs','saveHeapSnapshot']);
  const clear=commands.find(r=>code(r[0])==='clear');
  assert.deepEqual(clear.slice(1,3),['Different: never alias','\x60threads\x60']);
  assert.match(clear[3],/do \*\*not\*\* map to Rust/);
  for(const k of ['settings','settingsWindow'])assert.equal(commands.find(r=>code(r[0])===k)[1],'Partial');
  const setRow=commands.find(r=>code(r[0])==='settings');
  const swRow=commands.find(r=>code(r[0])==='settingsWindow');
  assert.match(setRow[3],/native Settings editor filtered to/);assert.match(setRow[3],/all five preview settings/);
  assert.match(setRow[3],/never opens or edits stable settings/);
  assert.match(swRow[3],/Open preview settings/);assert.match(swRow[3],/not a new full settings window/);
  const acct=fs.readFileSync(path.join(root,'rewrite/host/account.cjs'),'utf8');
  assert.ok(acct.includes("'workbench.action.openSettings', 'sleepycoderust'"),'native settings filtered to preview');
  assert.ok(acct.includes('Open preview settings…'),'menu entry');
});
test('every stable shortcut has an equivalent view-scoped Rust binding and per-action semantics',()=>{
  for(const [action,,,when] of legacy.bindings){
    assert.equal(when,'view == sleepycode.chat'+(action==='chat.clearComposer'?' && !suggestWidgetVisible':''));
  }
  const expected=legacy.bindings.map(([action,key,mac,when])=>({
    command:current+action,key,mac,when:when.replace('sleepycode.chat','sleepycoderust.chat'),
  }));
  assert.deepEqual(preview.contributes.keybindings,expected);
  assert.equal(shortcuts.length,legacy.bindings.length);
  for(const row of shortcuts){
    assert.match(row[3],/^Equivalent:/,'documented behavior: '+row[0]);
    assert.ok(row[3].includes(current+code(row[0])),'names the preview command: '+row[0]);
  }
  assert.match(shortcuts[2][3],/staged attachments/);assert.match(shortcuts[2][3],/never clears the conversation/);
  assert.match(shortcuts[4][3],/visible completed reply/);
  assert.match(shortcuts[5][3],/shortcut-help dialog/);
});
test('a dedicated nondestructive New Conversation command is contributed beside stable clear',()=>{
  const rows=preview.contributes.commands.filter(r=>r.command===current+'newConversation');
  assert.equal(rows.length,1);
  assert.match(rows[0].title,/New Conversation$/);
  assert.ok(!legacy.commands.includes('newConversation'),'new command is not an alias of a stable command');
  const clear=commands.find(r=>code(r[0])==='clear');
  assert.deepEqual(clear.slice(1,3),['Different: never alias','\x60threads\x60']);
  assert.match(clear[3],/do \*\*not\*\* map to Rust/);
});
test('diagnostics commands exist with preview-scoped semantics and never reuse the stable log ring',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  for(const id of ['openLogs','copyLogs','copyMemoryReport','saveHeapSnapshot'])
    assert.ok(ids.has(current+id),'contributed: '+id);
  const row=id=>commands.find(r=>code(r[0])===id);
  assert.equal(row('openLogs')[1],'Equivalent action');assert.equal(row('saveHeapSnapshot')[1],'Equivalent action');
  assert.equal(row('copyLogs')[1],'Partial');assert.equal(row('copyMemoryReport')[1],'Partial');
  assert.match(row('openLogs')[3],/not the stable log channel/);
  assert.match(row('copyLogs')[3],/message text, credentials/);
  assert.match(row('copyMemoryReport')[3],/not a whole-editor/);
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const d=fs.readFileSync(path.join(root,'rewrite/host/diagnostics.cjs'),'utf8');
  assert.ok(h.includes('sleepycoderust.openLogs'),'registered: openLogs');
  assert.ok(h.includes('sleepycoderust.copyLogs'),'registered: copyLogs');
  assert.ok(h.includes('sleepycoderust.copyMemoryReport'),'registered: copyMemoryReport');
  assert.ok(h.includes('sleepycoderust.saveHeapSnapshot'),'registered: saveHeapSnapshot');
  assert.ok(d.includes("'sleepycoderust.extensionLogs'"),'preview ring key');
  assert.ok(!d.includes('sleepycode.extensionLogs'),'must not reuse the stable ring key');
});
test('native notification test is preview-scoped and the setting never reuses the stable key',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'testSystemNotification'),'contributed: testSystemNotification');
  const row=commands.find(r=>code(r[0])==='testSystemNotification');
  assert.equal(row[1],'Equivalent action');assert.equal(code(row[2]),'testSystemNotification');
  const c=preview.contributes;
  assert.deepEqual(Object.keys(c.configuration.properties).sort(),[current+'archiveHistory',current+'memoryContext',current+'skillContext',current+'systemNotifications',current+'trackUsage']);
  const opt=c.configuration.properties[current+'systemNotifications'];
  assert.equal(opt.type,'boolean');assert.equal(opt.default,true);assert.equal(opt.scope,'application');
  assert.ok(!Object.hasOwn(c.configuration.properties,'sleepycode.systemNotifications'),'must not reuse the stable setting key');
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const n=fs.readFileSync(path.join(root,'rewrite/host/notifications.cjs'),'utf8');
  assert.ok(h.includes('sleepycoderust.testSystemNotification'),'registered: testSystemNotification');
  assert.ok(n.includes("const SETTING = 'sleepycoderust';"),'preview notification namespace');
  assert.ok(!n.includes("getConfiguration('sleepycode')"),'must not read the stable configuration');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  for(const f of ['rewrite/host/notifications.cjs','rewrite/host/diagnostics.cjs','native/linux/notify.sh','native/windows/notify.ps1','media/sleepycode-notification.png'])
    assert.ok(pkg.includes(f),'packaged: '+f);
});
test('usage is a partial preview command backed by a bounded numeric account operation',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'usage'),'contributed: usage');
  const row=commands.find(r=>code(r[0])==='usage');
  assert.equal(row[1],'Partial');assert.equal(code(row[2]),'usage');
  assert.match(row[3],/preview-owned local 90-day log/);assert.match(row[3],/char-length estimates are stored/);
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const u=fs.readFileSync(path.join(root,'rewrite/host/usage.cjs'),'utf8');
  const br=fs.readFileSync(path.join(root,'rewrite/host/bridge.cjs'),'utf8');
  const rs=fs.readFileSync(path.join(root,'rewrite/core/src/account.rs'),'utf8');
  const wire=fs.readFileSync(path.join(root,'rewrite/core/src/account/wire.rs'),'utf8');
  assert.ok(h.includes('sleepycoderust.usage'),'registered: usage');
  assert.ok(u.includes("require('./threads.cjs')"),'viewer shares the scoped picker');
  assert.ok(br.includes("usage:['accessToken']"),'bridge usage op');
  assert.ok(rs.includes('Intent::Usage'),'rust usage dispatch');
  assert.ok(rs.includes('https://www.sleepyai.org/api/usage?days=30'),'official usage route');
  assert.ok(wire.includes('MAX_USAGE_NUMBER'),'bounded numeric projection');
  assert.ok(wire.includes('alias = "balanceUSD"'),'dashboard field alias');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  assert.ok(pkg.includes("'rewrite/host/usage.cjs'"),'packaged: usage.cjs');
  assert.ok(pkg.includes("'rewrite/host/usage-log.cjs'"),'packaged: usage-log.cjs');
});
test('local usage log is preview-scoped, bounded, and never touches stable storage',()=>{
  const settingsKeys=Object.keys(preview.contributes.configuration.properties).sort();
  assert.deepEqual(settingsKeys,[current+'archiveHistory',current+'memoryContext',current+'skillContext',current+'systemNotifications',current+'trackUsage']);
  const opt=preview.contributes.configuration.properties[current+'trackUsage'];
  assert.equal(opt.type,'boolean');assert.equal(opt.default,true);assert.equal(opt.scope,'application');
  const log=fs.readFileSync(path.join(root,'rewrite/host/usage-log.cjs'),'utf8');
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const br=fs.readFileSync(path.join(root,'rewrite/host/bridge.cjs'),'utf8');
  assert.ok(log.includes("USAGE_KEY = 'sleepycoderust.usage'"),'preview usage key');
  assert.ok(!log.includes("'sleepycode.usage'"),'must not reuse the stable usage key');
  assert.ok(log.includes('RETENTION_MS = 90 * DAY_MS'),'90-day retention');
  assert.ok(log.includes('MAX_RECORDS = 5000'),'5000-record cap');
  assert.ok(h.includes('recordTurnUsage'),'send records finished turns');
  assert.ok(h.includes("historyMode!=='private'"),'session-only chat writes nothing');
  assert.ok(br.includes('boundedUsage'),'bridge bounds infer usage counts');
  const iw=fs.readFileSync(path.join(root,'rewrite/core/src/infer_wire.rs'),'utf8');
  assert.ok(iw.includes('struct Usage'),'rust bounded usage projection');
  assert.ok(iw.includes('MAX_TOKENS'),'rust token bound');
});
test('project memory is partial, opt-in, and shares the workspace file without importing stable settings',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'memory'),'contributed: memory');
  const row=commands.find(r=>code(r[0])==='memory');
  assert.equal(row[1],'Partial');assert.equal(code(row[2]),'memory');
  assert.match(row[3],/memoryContext/);assert.match(row[3],/never persisted into transcript state/);assert.match(row[3],/diff-reviewed/);
  const c=preview.contributes;
  assert.deepEqual(Object.keys(c.configuration.properties).sort(),[current+'archiveHistory',current+'memoryContext',current+'skillContext',current+'systemNotifications',current+'trackUsage']);
  const opt=c.configuration.properties[current+'memoryContext'];
  assert.equal(opt.type,'boolean');assert.equal(opt.default,false);assert.equal(opt.scope,'application');
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const m=fs.readFileSync(path.join(root,'rewrite/host/memory.cjs'),'utf8');
  const rs=fs.readFileSync(path.join(root,'rewrite/core/src/session.rs'),'utf8');
  assert.ok(h.includes('sleepycoderust.memory'),'registered: memory');
  assert.ok(h.includes('sleepycoderust.updateMemory'),'registered: updateMemory');
  assert.ok(h.includes('memory_context'),'send passes memory_context');
  assert.ok(m.includes("'.sleepycode/memory.md'")||m.includes('path.join(root,'),'shared workspace path');
  assert.ok(m.includes('memoryContext'),'preview setting key');
  assert.ok(m.includes('updateProjectMemory')&&m.includes('Apply update'),'diff-reviewed update flow');
  assert.ok(m.includes('sleepycoderust-memory-preview'),'preview diff scheme');
  assert.ok(rs.includes('memory_context'),'rust memory field');
  assert.ok(rs.includes('MEMORY_BYTES'),'rust memory bound');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  assert.ok(pkg.includes("'rewrite/host/memory.cjs'"),'packaged: memory.cjs');
});
test('repository index is a bounded session-retained index, never a persistent cache',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'index'),'contributed: index');
  const row=commands.find(r=>code(r[0])==='index');
  assert.equal(row[1],'Partial');assert.equal(code(row[2]),'index');
  assert.match(row[3],/retained in memory for the session/);assert.match(row[3],/never persisted to disk/);
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const idx=fs.readFileSync(path.join(root,'rewrite/host/repo-index.cjs'),'utf8');
  assert.ok(h.includes('sleepycoderust.index'),'registered: index');
  assert.ok(idx.includes('MAX_FILES = 1000'),'bounded file cap');
  assert.ok(idx.includes('MAX_TOTAL_BYTES'),'bounded byte cap');
  assert.ok(idx.includes('trustedRoot'),'trusted local folder only');
  assert.ok(!idx.includes('globalState'),'no persisted index');
  assert.ok(idx.includes('searchSymbols')&&idx.includes('searchText'),'picker search over retained entries');
  assert.ok(idx.includes('refreshEntry'),'per-file save refresh');
  assert.ok(idx.includes('MAX_SEARCH_RESULTS'),'bounded text results');
  assert.ok(h.includes('retainIndex')&&h.includes('dropIndex'),'controller retains and drops the index');
  assert.ok(h.includes('onDidSaveTextDocument'),'save refresh watcher');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  assert.ok(pkg.includes("'rewrite/host/repo-index.cjs'"),'packaged: repo-index.cjs');
});
test('agents roster covers built-ins and preview-owned customs without importing stable agents',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'agents'),'contributed: agents');
  const row=commands.find(r=>code(r[0])==='agents');
  assert.equal(row[1],'Partial');assert.equal(code(row[2]),'agents');
  assert.match(row[3],/custom agents/);assert.match(row[3],/starts nothing by itself/);assert.match(row[3],/never read/);
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const a=fs.readFileSync(path.join(root,'rewrite/host/agents.cjs'),'utf8');
  const prof=fs.readFileSync(path.join(root,'rewrite/host/agent-profiles.cjs'),'utf8');
  const cust=fs.readFileSync(path.join(root,'rewrite/host/custom-agents.cjs'),'utf8');
  assert.ok(h.includes('sleepycoderust.agents'),'registered: agents');
  assert.ok(a.includes("require('./agent-profiles.cjs')"),'roster reads the fixed profiles');
  assert.ok(a.includes("'default'"),'default chat row');
  assert.ok(prof.includes("plan: profile(")&&prof.includes("explore: profile(")&&prof.includes("review: profile("),'fixed built-in profiles');
  assert.ok(cust.includes("AGENTS_KEY = 'sleepycoderust.customAgents'"),'preview custom-agent key');
  assert.ok(!cust.includes("'sleepycode.customAgents'"),'must not read the stable custom-agent key');
  assert.ok(cust.includes('parseMention'),'leading @agent routing');
  assert.ok(h.includes('agent_context'),'send passes agent_context');
  const rs=fs.readFileSync(path.join(root,'rewrite/core/src/session.rs'),'utf8');
  assert.ok(rs.includes('agent_context')&&rs.includes('AGENT_BYTES'),'rust agent field and bound');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  assert.ok(pkg.includes("'rewrite/host/agents.cjs'"),'packaged: agents.cjs');
  assert.ok(pkg.includes("'rewrite/host/agent-profiles.cjs'"),'packaged: agent-profiles.cjs');
  assert.ok(pkg.includes("'rewrite/host/custom-agents.cjs'"),'packaged: custom-agents.cjs');
});
test('worktrees list/create/remove uses fixed git argv, sanitized environment and containment',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'worktrees'),'contributed: worktrees');
  const row=commands.find(r=>code(r[0])==='worktrees');
  assert.equal(row[1],'Partial');assert.equal(code(row[2]),'worktrees');
  assert.match(row[3],/modal confirmation/);assert.match(row[3],/never removed/);assert.match(row[3],/merging/);
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const w=fs.readFileSync(path.join(root,'rewrite/host/worktrees.cjs'),'utf8');
  assert.ok(h.includes('sleepycoderust.worktrees'),'registered: worktrees');
  assert.ok(w.includes("'worktree', 'list', '--porcelain'"),'fixed list argv');
  assert.ok(w.includes("'worktree', 'add', '-b'"),'fixed create argv');
  assert.ok(w.includes("'worktree', 'remove', tree.path"),'fixed remove argv');
  assert.ok(!w.includes("'merge'")&&!w.includes("'--force'"),'no merge and no force removal');
  assert.ok(w.includes('GIT_TERMINAL_PROMPT'),'sanitized git environment');
  assert.ok(w.includes('isRemovable'),'removability containment gate');
  assert.ok(w.includes("'.sleepycode-worktrees-'"),'preview branch namespace');
  assert.ok(w.includes('trustedRoot'),'trusted local workspace only');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  assert.ok(pkg.includes("'rewrite/host/worktrees.cjs'"),'packaged: worktrees.cjs');
});
test('tasks roster manages preview-owned hooks enforced at real preview points',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'tasks'),'contributed: tasks');
  const row=commands.find(r=>code(r[0])==='tasks');
  assert.equal(row[1],'Partial');assert.equal(code(row[2]),'tasks');
  assert.match(row[3],/enforces them honestly/);assert.match(row[3],/never read/);assert.match(row[3],/scheduler/);
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const tk=fs.readFileSync(path.join(root,'rewrite/host/tasks.cjs'),'utf8');
  const hk=fs.readFileSync(path.join(root,'rewrite/host/hooks.cjs'),'utf8');
  const en=fs.readFileSync(path.join(root,'rewrite/host/hook-enforcement.cjs'),'utf8');
  assert.ok(h.includes('sleepycoderust.tasks'),'registered: tasks');
  assert.ok(tk.includes('beforeTool')&&tk.includes('onAgentEnd'),'names stable hook events');
  assert.ok(!tk.includes("'sleepycode.hooks'")&&!hk.includes("'sleepycode.hooks'"),'must not read the stable hook key');
  assert.ok(hk.includes("HOOKS_KEY = 'sleepycoderust.hooks'"),'preview hook key');
  assert.ok(hk.includes('evaluateHooks'),'engine evaluates rules');
  assert.ok(en.includes("GATE_EVENTS")&&en.includes("'onEdit'"),'edit gate is a real gate');
  assert.ok(h.includes("hookGate('onMessage'")&&h.includes("hookGate('onEdit'")&&h.includes("hookGate('onAgentEnd'"),'gates wired');
  assert.ok(h.includes("historyMode==='private'"),'enforcement is private-mode only');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  assert.ok(pkg.includes("'rewrite/host/tasks.cjs'"),'packaged: tasks.cjs');
  assert.ok(pkg.includes("'rewrite/host/hooks.cjs'"),'packaged: hooks.cjs');
  assert.ok(pkg.includes("'rewrite/host/hook-enforcement.cjs'"),'packaged: hook-enforcement.cjs');
  assert.ok(pkg.includes("'rewrite/host/scheduler.cjs'"),'packaged: scheduler.cjs');
  assert.ok(h.includes('sleepycoderust.scheduler'),'registered: scheduler');
  const sc=fs.readFileSync(path.join(root,'rewrite/host/scheduler.cjs'),'utf8');
  assert.ok(sc.includes("TASKS_KEY = 'sleepycoderust.scheduledTasks'"),'preview task key');
  assert.ok(!sc.includes("'sleepycode.scheduledTasks'"),'must not read the stable task key');
  assert.ok(sc.includes("kind:'cron'")===false||sc.includes('deliberately NOT implemented'),'cron honestly not offered');
  assert.ok(sc.includes('sleepycoderust.scheduledTasks'),'preview-owned storage');
});
test('checkpoints capture/list/restore uses preview refs and always confirms restore',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'checkpoints'),'contributed: checkpoints');
  const row=commands.find(r=>code(r[0])==='checkpoints');
  assert.equal(row[1],'Partial');assert.equal(code(row[2]),'checkpoints');
  assert.match(row[3],/modal confirmation/);assert.match(row[3],/30-day prune/);assert.match(row[3],/private mode/);
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const ck=fs.readFileSync(path.join(root,'rewrite/host/checkpoints.cjs'),'utf8');
  assert.ok(h.includes('sleepycoderust.checkpoints'),'registered: checkpoints');
  assert.ok(ck.includes("REF_PREFIX = 'refs/sleepycoderust/checkpoints/'"),'preview ref namespace');
  assert.ok(!ck.includes('refs/sleepycode/checkpoints'),'must not reuse stable checkpoint refs');
  assert.ok(ck.includes("'write-tree'")&&ck.includes("'update-ref'"),'temp-index capture');
  assert.ok(ck.includes("'apply', '--binary'"),'patch restore');
  assert.ok(ck.includes('Restore checkpoint'),'modal restore confirmation');
  assert.ok(ck.includes('trustedRoot'),'trusted local workspace only');
  assert.ok(ck.includes("MANIFEST_KEY = 'sleepycoderust.checkpointManifest.v1.'"),'preview manifest key');
  assert.ok(ck.includes('RETENTION_MS'),'30-day retention');
  assert.ok(ck.includes('pruneExpired'),'manifest-driven prune');
  assert.ok(h.includes('captureTurnCheckpoint'),'per-turn capture wired');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  assert.ok(pkg.includes("'rewrite/host/checkpoints.cjs'"),'packaged: checkpoints.cjs');
});
test('marketplace is a bounded preview installer with confirmation and containment',()=>{
  const ids=new Set(preview.contributes.commands.map(r=>r.command));
  assert.ok(ids.has(current+'marketplace'),'contributed: marketplace');
  const row=commands.find(r=>code(r[0])==='marketplace');
  assert.equal(row[1],'Partial');assert.equal(code(row[2]),'marketplace');
  assert.match(row[3],/modal confirmation/);assert.match(row[3],/skillContext/);assert.match(row[3],/never loaded into model context/);
  const h=fs.readFileSync(path.join(root,'rewrite/host/extension.cjs'),'utf8');
  const m=fs.readFileSync(path.join(root,'rewrite/host/marketplace.cjs'),'utf8');
  assert.ok(h.includes('sleepycoderust.marketplace'),'registered: marketplace');
  assert.ok(m.includes('MAX_DOWNLOAD_FILES = 200'),'bounded file cap');
  assert.ok(m.includes('MAX_DOWNLOAD_BYTES'),'bounded byte cap');
  assert.ok(m.includes('containedPath'),'containment-checked writes');
  assert.ok(m.includes('Install skill'),'modal install confirmation');
  assert.ok(m.includes('Uninstall skill'),'modal uninstall confirmation');
  assert.ok(!m.includes('sleepycode.skillSources'),'must not reuse the stable source table');
  assert.ok(!m.includes('skillsPromptBlock'),'must not inject skill bodies into prompts');
  assert.ok(m.includes('searchAndInstall'),'skillsmp search wired into the command');
  assert.ok(m.includes('buildSkillIndex')&&m.includes('SKILL_INDEX_BYTES'),'bounded skill index');
  assert.ok(m.includes('MAX_SKILL_FILE_BYTES'),'size-capped listing reads');
  assert.ok(h.includes('skill_context'),'send passes skill_context');
  const rs=fs.readFileSync(path.join(root,'rewrite/core/src/session.rs'),'utf8');
  assert.ok(rs.includes('skill_context'),'rust skill field');
  assert.ok(rs.includes('SKILL_BYTES'),'rust skill bound');
  const opt=preview.contributes.configuration.properties[current+'skillContext'];
  assert.equal(opt.type,'boolean');assert.equal(opt.default,false);assert.equal(opt.scope,'application');
  const pkg=fs.readFileSync(path.join(root,'rewrite/scripts/package.py'),'utf8');
  assert.ok(pkg.includes("'rewrite/host/marketplace.cjs'"),'packaged: marketplace.cjs');
});
test('distinct edition does not contribute any stable command, view, setting or keybinding context',()=>{
  assert.equal(preview.publisher+'.'+preview.name,'TahsinArafat.sleepycode-rust-preview');
  const c=preview.contributes;
  assert.deepEqual(Object.keys(c.configuration.properties).sort(),[current+'archiveHistory',current+'memoryContext',current+'skillContext',current+'systemNotifications',current+'trackUsage']);
  const opt=c.configuration.properties[current+'archiveHistory'];
  assert.equal(opt.type,'boolean');assert.equal(opt.default,false);assert.equal(opt.scope,'application');
  for(const {command} of c.commands)assert.ok(command.startsWith(current));
  for(const {command,when} of c.keybindings){assert.ok(command.startsWith(current));assert.doesNotMatch(when,/\bsleepycode\./);}
  assert.deepEqual(Object.values(c.views).flat().map(v=>v.id),[current+'chat']);
  assert.ok(!Object.hasOwn(c.menus||{},'editor/title'),'revisit toolbar guidance');
  assert.ok(!preview.activationEvents.includes('onUri'),'revisit callback guidance');
});
