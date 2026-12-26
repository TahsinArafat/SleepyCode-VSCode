# What the bounded tests actually showed

Test machine: macOS 27.2.1, arm64; Node 26.15.1, 21 December 2026. All data was generated. No normal VS Code session, user histories, models, credentials, workspace contents, installations or uploads were used. These results are a **component baseline**, not a measurement of the user's reported 10–20 GB freeze.

## Where 0.11.1 spends work

* Opening the sidebar calls `loadProjects` once per session. With a v2 manifest the loader eagerly fetches the **one active chat plus its undo record**; other chats are summaries. A legacy v1 project can restore every chat in that project before migration. See `src/agent.ts:1393,3630–3666,3704–3755` and `src/persist-core.ts:457–469`. This is **not** a claim that every v2 project or chat is hydrated.
* `sendReactBootstrap` passes all active items into `itemsToTurns`; the result can include the same assistant text in both `blocks` and `finalText`. The UI windows *mounted DOM*, not the initial retained/transmitted state. `boundConversationItems` warns at 2,000 without enforcing a visible-history byte ceiling. See `src/agent.ts:1491–1517,3903–3913,4318–4325`, `src/webview-adapter.ts:1141–1216`, `webview-ui/sidebar/windowing.ts:15–34`.
* On teardown, the old renderer posts the full turns of every resident session during `pagehide`, `beforeunload` or cleanup; the host normally discards them if it already has them. See `webview-ui/sidebar/App.tsx:2141–2157`, `src/agent.ts:4511–4529`.
* Ordinary first view starts a broad source-file watcher and probes configured MCP servers without waiting for a send, and a first run with setup incomplete can open a second renderer for Settings. In contrast, heavyweight project indexing and the experimental CLI are opt-in; disposed webviews are not retained by default. See `src/agent.ts:1242–1248,1289–1315,1404–1416,3468–3481,3526–3529,8504–8525` and `src/extension.ts:25–27`. The old VSIX had a 1,347,135-byte host bundle, 1,242,998-byte sidebar JS, and 1,033,880-byte settings JS; on-disk size is not process RAM.

## Same synthetic transcript, different retained windows

Alternating user and assistant messages, exactly 4 KiB of ASCII each. Legacy uses the shipped source's bootstrap builder; new uses the real compiled Rust session protocol. Bytes below include the respective message envelopes.

| Logical history | Original plain text | 0.11.1 initial renderer message | New native state reply | Entries in native reply |
|---:|---:|---:|---:|---:|
| 32 | 128 KiB | 199,713 B | 61,944 B | 15 |
| 256 | 1 MiB | 1,590,349 B | 61,946 B | 15 |
| 1,024 | 4 MiB | 6,358,501 B | 61,948 B | 15 |

The old DOM initially mounts only 20 user/assistant groups at both 256 and 1,024 turns. The new window omits 1,009 of 1,024 entries in this fixture. Its 64 KiB / 32-entry caps apply simultaneously. This is the bounded, default recent window, **not full archival paging**. The optional disk archive is a separate feature and is outside this transcript fixture. Do not claim that the native protocol's byte ratio measures all of VS Code. A live process of this preview only received synthetic requests.

## Fresh-entry startup (synthetic VS Code API)

Five fresh Node processes for each implementation using the real entry files (legacy and rewrite initially alternated; new side rerun after the optional archive and lightweight streaming changes). Medians:

| Scope | Legacy 0.11.1 | New host adapter |
|---|---:|---:|
| Import module | 37.273 ms | 1.866 ms |
| Actual `activate` callback, mock API | 0.232 ms | 0.098 ms |
| Process RSS **increase** through import+activation | 36,228 KiB | 1,488 KiB |
| V8 heap used increase through import+activation | 17,586 KiB | 951 KiB |

The host was not VS Code/Electron. Both probes had zero child launches on activation. New host: resolving the empty sidebar and sending `ready` generated one 166-byte state message on all five runs; the shell HTML in the mock was 4,123 bytes. No workspace watcher, secret access, storage write, provider fetch or native process started in that empty-profile test.

## Native worker, separately

A real release-mode `sleepycore serve` process measured alone: 2,080 KiB RSS at idle immediately after the first request, 2,608 KiB at 32 entries entered, 2,640 KiB at 256, 2,672 KiB at 1,024. These are samples, not all-time peak memory or whole-editor totals. Cancel while a synthetic turn was pending was acknowledged; a late finish for that turn was rejected. That verifies the state machine, **not** the live provider, native Windows/Linux builds, or an installed extension. Initial native launch measured 383 ms for the first observed launch under the sandbox and 2.238 ms on a later run; these are different environments/cache states, not a reliable cold-start distribution.

For this test, the old module in the local 0.11.1 VSIX matched the tested file byte-for-byte (SHA-256 `ee8c4027cd78ea53064515d321edebfde1dfad4117cde06e27984896d5879d7c`). Re-run the scripts on the exact build before publishing measurements. Do not present the reported freeze as reproduced or fixed based on these component tests alone.

### Mixed controller integration

The real host/controller, bridge, arm64 Rust worker and temporary disk store were exercised together. Only the VS Code UI/API and upstream provider were fakes. Five close/reopen cycles in one active turn did not spawn five workers. Stream updates contained only the stream ID and provisional text, with no transcript entries. All 48 immediate fixture chunks in one burst reached the final streamed preview in two frames (at most 140 bytes per frame for this fixture). Each reopen restored the provisional text. Stop killed the original worker, a stale response was rejected, an obsolete edit caused zero editor writes, and a fresh controller reloaded the saved window without starting Rust. The second worker exited after 30.025 s of real idle. This test does not assert marketplace install success or real-account behavior.

## Named-thread native smoke (0.13.0 preview)

On Apple Silicon, the release-mode native sidecar completed the separate one-shot \`named-threads.cjs\` fixture with no editor, API key, provider or real workspace. It created 512 completed pairs (1,024 messages, 4 MiB of synthetic source text), launched a fresh process for each operation, and recovered all content in 128 older pages. The initial load returned 57,891 bytes including the protocol envelope, with 14 long messages (the byte budget applies to whole pairs). With short content, the separate 32-entry ceiling held. The largest older-page reply was 33,122 bytes, and the largest metadata-only list reply was 781 bytes across 11 pages and all 128 named slots. Creating a 129th slot and an oversized escaped pair were both rejected.

Duplicate titles stayed independent. Only one of two concurrent writers with the same revision committed; stale rename, append and clear requests left the current history unchanged. Clearing one thread preserved its title and the other thread, hid prior pages and did not reuse old sequence numbers. The fixture made 821 bounded commands and took 22.17 s in this local run; it includes on-disk sync, repeated process launches and assertion time, not user-visible typing or UI latency. This run used a release-mode arm64 build, not a VS Code installation. The matched package should still be rechecked by running the fixture against its actual extracted sidecar.

The final rebuilt local 0.13.0 arm64 binary (SHA-256 6ac73ab7d8bb14e59caad4e15ab1c776eb449657b3b926932d426c6de84cd7af) also passed all 821 fixture operations. With the additive workspace-capacity fields, the exact long-thread load was 57,954 bytes; the other measured caps were unchanged. That run took 22.37 s. It did not build, install or test a VSIX.

### 0.13 account-first startup

The actual host module, with the editor SDK mocked and Node permitted only to read the isolated source, opened the first-time sign-in shell with a single **244-byte** state frame (6,584-byte HTML shell). The account and active thread were absent: **zero** native launches, credential reads, provider requests, writes or file watchers. This replaces the older 0.12 shell figures *for this revision*; it is not an Electron-wide RAM or signed-in latency benchmark. On a previously signed-in profile an intentional restore reads only this preview's saved account and local conversation. Credential rotation and model catalog requests are exercised separately on explicit account use; see [account journey](ACCOUNT-JOURNEY.md).

### 0.14 reviewed attachments

On macOS arm64, the source checkpoint passed the [reviewed-file integration journey](ATTACHMENTS-JOURNEY.md) with a real Rust session process, a fake editor and no external provider. The first-time welcome shell produced **one 263-byte** state message and no workspace scan, native process, credential read, provider call, watcher or write. The source preview is 7,119 bytes of shell HTML. This is a local protocol/startup check, not end-to-end editor memory or latency. The verified 0.13 package has not been replaced.


## 0.15 reviewed edits (Mac ARM64 local source)

The full 0.15 Rust worker suite passed 62 tests and strict Clippy. The actual local
worker used by the independent editor/account/file scenarios has SHA256
`54025ce5a88e571783584708765e382eb063a13ca42e4d3bd3303a8008cefd5a`.
The complete Node suite passed 139 tests; 32 of those exercise account,
read-only attachment and individual-edit journeys, including real Rust named
storage. The actual UI assets passed 468 Chromium checks in light, dark/narrow
and forced-colors layouts. One fresh Node process using the synthetic editor SDK
sent one 283-byte state on open, with zero child starts, workspace watchers,
credential reads, writes or provider calls; its shell measured 7,662 bytes.
This is not a benchmark of VS Code itself. No new 0.15 installer was produced;
no real profile, provider or model account was used.


## 0.16 local named-thread search and export (Mac ARM64 source)

The same offline suite now passes 69 Rust tests (strict Clippy) and 180 host
and integration tests, including 7 independent signed-out history journeys.
All 523 Chromium UI checks passed across the three test appearances/widths.
The real native worker used by the journeys has SHA256
`39d0f65b9441b248b158e6fab2250e14a596ba347599fee7469215b50f5e2635`.
The synthetic empty-sidebar bootstrap stayed at 283 JSON bytes: no outbound
request, watcher, child, credential read, or write. The mocked shell was 8,012
bytes. These are not Electron memory measurements.

A native process reading generated named histories returned a 336-byte
single-hit search response, and preserved a previously valid heavily escaped
message intact in a 65,591-byte single-record export page. Pages target 64 KiB
with a strict 72 KiB ceiling for this case; searches examine at most 64 records
and load at most 256 KiB of local message text per deliberate step. Read-only
search/export did not cause a model request, automatic context injection, or
any modification of original threads. No 0.16 VSIX has been built or published.
See the [integration evidence](HISTORY-JOURNEY.md) and [real-editor
gates](../docs/REAL-EDITOR-GATES.md).

## 0.17 saved sign-in isolation (Apple Silicon, local source only)

The full offline suite passed **69 Rust tests** with strict Clippy, **217 Node
host/integration tests** (including all 46 account, attachment, edit, history
and privacy journeys), and **571 Chromium** interaction checks at three sidebar
sizes/appearances. The Mac ARM64 release worker used by the integration tests
was SHA-256 `2adbd51c934822ddd30cbc3a8db2813c9b706a2c71358317e6dba9eda07641cb`.
These runs used temporary synthetic conversations, fabricated accounts and a
mock VS Code API. The Rust worker and local filesystem were real. No production
credential, real provider, real chat history or ordinary VS Code profile was used.

A cold, signed-out mock opened with one **378-byte** state and a **7,828-byte**
sidebar shell. It checked the Boolean account hint, with **zero** credential reads,
writes, watchers, network calls or child starts. The mixed real-worker and mock
editor smoke grouped a 48-chunk response into 2 provisional frames, at most 212
JSON bytes in that fixture, restored through five sidebar recreations without
starting a new child, rejected stale writes and retired the idle child after
30.007 s. The original 0.11.1 synthetic 1,024-turn bootstrap was 6,358,501 bytes;
that fixture had a long history and is not a same-input comparison to the empty
378-byte frame. Neither number measures total VS Code RAM.

The [scope guide](../docs/HISTORY-SCOPE.md) explains why fresh authorization
starts empty even for the same person, and why a legacy token-only sign-in
offers temporary chat. No 0.17 VSIX was installed, built or published. A real
editor/device sign-in, keychain timing, actual Undo, the reported memory spike
and target-by-target operating-system tests remain [release gates](../docs/REAL-EDITOR-GATES.md).

## Keyboard and command parity (local source)

The offline Rust suite passed **71 tests**. Node host and compatibility checks
passed **193 tests**, and the real-worker journeys (account, attachments, file
edits, history, private history) passed **46 tests**. The Chromium panel suite
passed **592 checks** across the three appearances/widths. The signed-out host
probe still sent one **378-byte** state frame with no child start, storage
write, fetch, watcher or secret read; its shell HTML measured **9,200 bytes**
after adding the shortcut-help dialog.

The preview now contributes the six stable shortcut rows under
`view == sleepycoderust.chat` with the same keys and conditions, and a dedicated
`sleepycoderust.newConversation` command asks for a name and creates a named
thread beside the prior one without clearing it. Clear Composer empties only the
unsent text and staged attachments; Copy Last Reply copies only the current
visible completed reply; shortcut help opens a local dialog. These are mocked
editor/keyboard checks — no live VS Code keyboard test, installer or published
package was made in this run.

## Diagnostics commands (local source)

The offline Rust suite passed **71 tests**. Node host tests passed **200 tests**
and the compatibility matrix **7 tests**; the real-worker journeys (account,
attachments, file edits, history) passed **4 tests** and the private-history
journey **7 tests**. The Chromium panel suite passed **592 checks**. The
signed-out host probe still sent one **378-byte** state frame with no child
start, storage write, fetch, watcher or secret read, and a 9,200-byte shell.

The preview now contributes `openLogs`, `copyLogs`, `copyMemoryReport` and
`saveHeapSnapshot` under `sleepycoderust.*`. Logs use a preview-scoped
400-entry ring (`sleepycoderust.extensionLogs`) whose details drop message
text, credentials, account identity and path-shaped values before writing; the
output channel is `SleepyCode Rust`. The memory report covers the extension
host only (process totals, heap spaces, forced-GC reclaimed figure, activation
baseline) and the preview's bounded retainer counts — not a whole-editor or
stable-process report. Heap snapshots ask before writing and record only the
chosen file name. Ordinary chat and session-only mode do not touch the
persisted ring; it is read or flushed only after an explicit diagnostics
command. No installer or live editor was used in this run.

## Native notification test (local source)

The offline Rust suite passed **71 tests**. Node host tests passed **205 tests**
(including 4 notification unit tests and the Controller wiring test) and the
compatibility matrix **8 tests**; the real-worker journeys passed **4 tests**
and the private-history journey **7 tests**. The Chromium panel suite passed
**592 checks**. The signed-out host probe still sent one **378-byte** state
frame with no child start, storage write, fetch, watcher or secret read, and a
9,200-byte shell. The `host-native` fixture passed with the real release worker.

The preview now contributes `sleepycoderust.testSystemNotification` and its own
`sleepycoderust.systemNotifications` setting (default on, application scope);
the stable `sleepycode.*` command ID and setting key are never read or reused.
Automatic reply-ready notices are gated on that setting and on VS Code not
being focused; the explicit test command bypasses only the focus gate so the
user can see the toast in the same session. Dispatch is macOS `osascript`
with argv-separate text, the bundled Windows PowerShell toast helper with a
base64 JSON payload, and the bundled Linux bash helper. The packaging
allowlist now also ships `diagnostics.cjs`, `notifications.cjs`, both native
helpers and the notification icon — `diagnostics.cjs` was previously absent
from the allowlist and would have been missing from a built VSIX. These are
mocked-spawn checks: no real OS toast, installer, or live editor was used.

## Usage & Limits (local source)

The offline Rust suite passed **72 tests** (including the new bounded usage
projection test). Node host tests passed **211 tests** (including 5 usage
viewer/bridge unit tests and the Controller single-flight test) and the
compatibility matrix **9 tests**; the real-worker journeys passed **4 tests**
and the private-history journey **7 tests**. The Chromium panel suite passed
**592 checks**. The signed-out host probe still sent one **378-byte** state
frame with no child start, storage write, fetch, watcher or secret read, and a
9,200-byte shell. The `host-native` fixture passed with the real release worker.

The preview now contributes `sleepycoderust.usage`: a read-only picker of the
signed-in presentation plus balance, monthly spend/allowance, 5h/24h/7d/30d
window costs and limits, free tokens and the rpm limit. Figures come from a
new bounded numeric `usage` operation in the Rust account wire
(`/api/usage?days=30`, values clamped to finite non-negative numbers with the
dashboard `*USD` aliases); email, tier text and upstream detail never cross
the boundary, and failures map to fixed copy. The stable local 90-day token
log is deliberately not ported. No real account, installer or live editor was
used in this run.

## Project memory (local source)

The offline Rust suite passed **73 tests** (including the new orthogonal
memory-context test). Node host tests passed **217 tests** (including 5 memory
module tests and the Controller send-path test) and the compatibility matrix
**10 tests**; the real-worker journeys passed **4 tests** and the
private-history journey **7 tests**. The Chromium panel suite passed **592
checks**. The signed-out host probe still sent one **378-byte** state frame
with no child start, storage write, fetch, watcher or secret read, and a
9,200-byte shell. The `host-native` fixture passed with the real release worker.

The preview now contributes `sleepycoderust.memory`: it opens (seeding if
absent) the shared workspace `.sleepycode/memory.md` in the editor — the same
relative path stable uses, so one file serves both. Injection is opt-in via
the preview-only `sleepycoderust.memoryContext` setting (default off): the
first 8 KiB is read fresh on each send in a trusted local workspace and framed
by the Rust core as data (`project-memory` tags), composing with selection or
file context instead of conflicting with it. Memory is never persisted into
transcript state, never injected in remote or untrusted workspaces, and the
stable memory tools/review flow are not ported. No real workspace, installer
or live editor was used in this run.

## Repository index summary (local source)

The offline Rust suite passed **73 tests**. Node host tests passed **223 tests**
(including 5 repo-index unit tests and the Controller single-flight test) and
the compatibility matrix **11 tests**; the real-worker journeys passed **4
tests** and the private-history journey **7 tests**. The Chromium panel suite
passed **592 checks**. The signed-out host probe still sent one **378-byte**
state frame with no child start, storage write, fetch, watcher or secret
read, and a 9,200-byte shell. The `host-native` fixture passed with the real
release worker.

The preview now contributes `sleepycoderust.index`: an explicit-command,
bounded on-demand scan (at most 1,000 files / 8 MiB total / 64 KiB per file,
one trusted local folder, depth 12) showing file and symbol counts,
per-language totals and up to 19 import edges in a read-only picker. Unlike
stable's retained in-memory index (4,000 files / 32 MB kept for tool search),
contents are streamed once for counting and never kept, nothing is persisted,
and there is no symbol/semantic search tool or background indexing. Symlinks,
binary and oversize files, and ignored directories are skipped; truncation is
stated in the summary row. No real workspace, installer or live editor was
used in this run.

## Agents roster (local source)

The offline Rust suite passed **73 tests**. Node host tests passed **228 tests**
(including 4 agents unit tests and the Controller single-flight test) and the
compatibility matrix **12 tests**; the real-worker journeys passed **4 tests**
and the private-history journey **7 tests**. The Chromium panel suite passed
**592 checks**. The signed-out host probe still sent one **378-byte** state
frame with no child start, storage write, fetch, watcher or secret read, and a
9,200-byte shell. The `host-native` fixture passed with the real release worker.

The preview now contributes `sleepycoderust.agents`: a read-only roster of the
plain default chat plus the fixed built-in Plan / Explore / Review supervised
profiles with their capability ceilings. Choosing a profile explains that the
supervised flow runs from the chat sidebar and starts nothing by itself; there
are no custom agents, no composer agent pill and no `@agent` routing, and the
stable `customAgents` setting is never read. The packaging allowlist now also
ships the previously unlisted `agent-profiles.cjs` and `profile-child.cjs`. No
real account, installer or live editor was used in this run.

## Worktrees listing (local source)

The offline Rust suite passed **73 tests**. Node host tests passed **234 tests**
(including 5 worktrees unit tests and the Controller single-flight test) and
the compatibility matrix **13 tests**; the real-worker journeys passed **4
tests** and the private-history journey **7 tests**. The Chromium panel suite
passed **592 checks**. The signed-out host probe still sent one **378-byte**
state frame with no child start, storage write, fetch, watcher or secret
read, and a 9,200-byte shell. The `host-native` fixture passed with the real
release worker.

The preview now contributes `sleepycoderust.worktrees`: a read-only listing
(`git worktree list --porcelain`, fixed argv, sanitized environment with
`GIT_TERMINAL_PROMPT=0`, 10s timeout, 256 KiB output cap) in one trusted local
folder, showing name, branch, short commit and bare/locked/prunable flags —
never full paths. Creating, removing, locking or merging worktrees is not
available in the preview, and non-repository workspaces get a fixed
explanation. No real repository, installer or live editor was used in this run.

## Tasks roster (local source)

The offline Rust suite passed **73 tests**. Node host tests passed **239 tests**
(including 4 tasks unit tests and the Controller single-flight test) and the
compatibility matrix **14 tests**; the real-worker journeys passed **4 tests**
and the private-history journey **7 tests**. The Chromium panel suite passed
**592 checks**. The signed-out host probe still sent one **378-byte** state
frame with no child start, storage write, fetch, watcher or secret read, and a
9,200-byte shell. The `host-native` fixture passed with the real release worker.

The preview now contributes `sleepycoderust.tasks`: a read-only roster stating
that hook rules and scheduled tasks are not enforced or available in the
preview, with every stable hook event named (`beforeTool` through
`onAgentEnd`). Stable rules are never read or imported (`sleepycode.hooks` is
untouched), nothing is scheduled, and choosing a row starts nothing. This is
deliberately honest partial parity: stable enforces hooks in-process around
its tool loop, and the preview has no tool surface or scheduler to gate. No
real account, installer or live editor was used in this run.

## Checkpoints (local source)

The offline Rust suite passed **73 tests**. Node host tests passed **245 tests**
(including 5 checkpoints unit tests against real temporary Git repositories
and the Controller single-flight test) and the compatibility matrix **15
tests**; the real-worker journeys passed **4 tests** and the private-history
journey **7 tests**. The Chromium panel suite passed **592 checks**. The
signed-out host probe still sent one **378-byte** state frame with no child
start, storage write, fetch, watcher or secret read, and a 9,200-byte shell.
The `host-native` fixture passed with the real release worker.

The preview now contributes `sleepycoderust.checkpoints`: explicit-command
capture (temporary index, `write-tree`, ref under
`refs/sleepycoderust/checkpoints/*`), bounded listing (25 rows, tree refs
carry no creatordate so rows never invent a timestamp), and restore of a
picked tree only after modal confirmation (current-vs-target diff applied as
a binary patch). Stable's per-turn capture, transcript file snapshots and
30-day prune are not ported — preview refs are kept indefinitely and the
listing says so. All git runs use fixed argv, a sanitized environment, a 30s
timeout and a 4 MiB output cap in one trusted local folder. No real
repository, installer or live editor was used in this run.

## Marketplace (local source)

The offline Rust suite passed **73 tests**. Node host tests passed **254 tests**
(including 8 marketplace unit tests against fake fetches and temp directories,
plus the Controller single-flight test) and the compatibility matrix **16
tests**; the real-worker journeys passed **4 tests** and the private-history
journey **7 tests**. The Chromium panel suite passed **592 checks**. The
signed-out host probe still sent one **378-byte** state frame with no child
start, storage write, fetch, watcher or secret read, and a 9,200-byte shell.
The `host-native` fixture passed with the real release worker.

The preview now contributes `sleepycoderust.marketplace`: list preview-installed
skills, install from a GitHub reference into the preview global skills folder
(`<provider>/<skill>`, vendor-namespaced) after modal confirmation, and
uninstall after modal confirmation. Fetches are bounded (25k tree entries, 200
files, 8 MiB total, 15s timeout); every written path is containment-checked,
`..` segments are rejected before any write, and stable's skill-source table
is never read. skillsmp search is available as a bounded projection helper,
but the command flow is picker-based and installed SKILL.md bodies are never
loaded into model context in the preview. No real network install, account,
installer or live editor was used in this run.

## Local usage log (local source)

The offline Rust suite passed **75 tests** (including bounded
gateway-usage capture for streaming and JSON replies: malformed, negative,
fractional or absurd counts drop field-by-field and never fail a reply).
Node host tests passed **277 tests** (host plus compatibility matrix,
including new usage-log unit tests for the 90-day/5,000-record contract,
bridge projection bounds, and send-path recording in private mode only —
session-only chat writes nothing to any store). The real-worker journeys
(account 4, attachments 14, file-edits 14, history 7, private-history 7)
passed. The Chromium panel suite passed **592 checks**. The signed-out host
probe is unaffected: activation still performs no child start, storage
write, fetch, watcher or secret read.

The preview now keeps its own bounded local usage log
(`sleepycoderust.usage`): numeric model/timestamp/token/duration records
only — no message text, credentials or account identity — pruned to 90 days
and capped at 5,000 on every write, resettable from the Usage picker, and
gated by the opt-in `sleepycoderust.trackUsage` setting. Real gateway counts
are recorded when the provider reports them; otherwise clearly-labelled
char-length estimates are stored. Stable's `sleepycode.usage` key is never
read or written. This closes the usage Partial's local-log gap; the command
remains Partial only because the picker is not the stable settings usage
page. No real account figures, installer or live editor were used.

## Settings window (local source)

The offline Rust suite passed **75 tests**. Node host tests passed **279
tests** (host plus compatibility matrix, including account-menu and
Settings-command unit tests). The real-worker journeys passed (account 4,
attachments 14, file-edits 14, history 7, private-history 7). The Chromium
panel suite passed **592 checks**. The signed-out host probe still sent one
**378-byte** state frame with no child start, storage write, fetch, watcher
or secret read.

`sleepycoderust.settings` and `sleepycoderust.settingsWindow` now open VS
Code's native Settings editor filtered to `sleepycoderust`, where all four
preview settings are genuinely editable; the account menu also carries an
**Open preview settings…** entry. This is honest Partial coverage: the
preview does not reproduce stable's 16-section settings webview (providers,
MCP, personas, subagents, hooks editor and the rest remain unported), and
the command never opens or edits stable settings. No live editor, installer
or settings UI was exercised in this run.

## Worktree create/remove (local source)

The offline Rust suite passed **75 tests**. Node host tests passed **283
tests** (host plus compatibility matrix, including new worktree unit tests
against fake spawns: porcelain parse, name sanitization, containment and
removability gates, confirmed fixed-argv create/remove, cancel/invalid
never spawning). The real-worker journeys passed (account 4, attachments
14, file-edits 14, history 7, private-history 7). The Chromium panel suite
passed **592 checks**.

The preview worktrees command now also creates and removes preview
worktrees after modal confirmation: creation adds
`.sleepycode-worktrees-<name>` from HEAD at
`.sleepycode/worktrees/<name>`; removal only targets an unlocked
preview-root tree and keeps its branch — dirty trees block removal and
nothing is force-removed. The main checkout, locked trees and outside-root
trees are never removed, picker rows still never carry full paths, and
locking/merging/comparing/running remain unavailable. Chat stays bound to
the main checkout. No real repository was created or removed in this run.

## Per-turn checkpoints and prune (local source)

The offline Rust suite passed **75 tests**. Node host tests passed **286
tests** (host plus compatibility matrix, including manifest/prune unit
tests against a real temp git repo and a controller test proving per-turn
capture fires only in private mode). The real-worker journeys passed
(account 4, attachments 14, file-edits 14, history 7, private-history 7).
The Chromium panel suite passed **592 checks**. The signed-out host probe
still sent one **378-byte** state frame with no child start, storage write,
fetch, watcher or secret read.

Finished turns are now captured automatically (private mode only,
single-flight, fire-and-forget like the archive) into preview checkpoint
refs, so every turn has a restorable pre-state; session-only and locked
modes capture nothing. A preview-owned manifest
(`sleepycoderust.checkpointManifest.v1.*`, at most 200 first-seen entries
per workspace) drives a real 30-day prune, at most daily per workspace —
tree refs carry no creatordate, which is why stable's creatordate prune
silently matches nothing; the preview's prune deletes by manifest time and
never touches refs it has not recorded. No transcript file snapshots or
linked undo stacks were added. No real repository was mutated beyond temp
fixtures in this run.

## Retained session index (local source)

The offline Rust suite passed **75 tests**. Node host tests passed **288
tests** (host plus compatibility matrix, including retained-search and
save-refresh unit tests). The real-worker journeys passed (account 4,
attachments 14, file-edits 14, history 7, private-history 7). The Chromium
panel suite passed **592 checks**. The signed-out host probe still sent one
**378-byte** state frame with no child start, storage write, fetch, watcher
or secret read — the save watcher registers only after an explicit scan.

The Index command now retains its bounded scan (1,000 files / 8 MiB /
64 KiB per file) in memory for the session: symbol names, import edges and
a bounded line index, never whole file bodies and never persisted to disk.
A **Search retained index…** step offers bounded symbol (≤50) and literal
text (≤30) search, and saved files refresh their single entry through the
same guards. The index is dropped on privacy-scope change and dispose. It
is still Partial: no background indexing, no semantic search, no
architecture graph, and the index is not exposed to the model as a tool.

## Marketplace search and skill index (local source)

The offline Rust suite passed **76 tests** (including bounded
`skill_context` framing: orthogonal to memory/selection, ephemeral, rejected
on non-begin ops). Node host tests passed **292 tests** (host plus
compatibility matrix, including skill-index bounds, opt-in/trusted gating,
and send-path injection tests proving bodies never enter context). The
real-worker journeys passed (account 4, attachments 14, file-edits 14,
history 7, private-history 7); the `host-native` fixture passed with the
real release worker. The Chromium panel suite passed **592 checks**. The
signed-out host probe still sent one **378-byte** state frame with no child
start, storage write, fetch, watcher or secret read.

The marketplace command now offers a **Search skillsmp.com…** step (bounded
numeric-safe projection; picking a result installs from its GitHub URL after
modal confirmation, reusing the existing bounded installer). With the new
opt-in `sleepycoderust.skillContext` setting (default off), a bounded index
of installed skill names/descriptions — never SKILL.md bodies, ≤4 KiB,
UTF-8-safe — is framed as data by the Rust core on send in trusted local
workspaces, mirroring project-memory injection. Listing reads are now
size-capped at 256 KiB. The command remains Partial because bodies are still
never executed or fully prompt-injected. No real network search/install,
account, installer or live editor was used.

## Diff-reviewed memory update (local source)

The offline Rust suite passed **76 tests**. Node host tests passed **294
tests** (host plus compatibility matrix, including reviewed-update flow
tests: Apply writes, Discard cancels without a second prompt, cancelled
input and races write nothing). The real-worker journeys passed (account
4, attachments 14, file-edits 14, history 7, private-history 7). The
Chromium panel suite passed **592 checks**. The signed-out host probe still
sent one **378-byte** state frame with no child start, storage write,
fetch, watcher or secret read.

The new `sleepycoderust.updateMemory` command runs a diff-reviewed
replacement of `.sleepycode/memory.md`: before/after documents in the
editor under a preview scheme, explicit Apply, and a change re-check
before writing so a concurrent edit is never overwritten (conflict →
nothing written, with a clear message). A modal fallback covers hosts
without a diff surface, and Discard at the diff prompt cancels cleanly.
Stable's model-callable memory tools remain unported (the preview has no
tool loop); the vestigial source-cited facts store is deliberately skipped.
No live editor diff was exercised in this run.

## Custom agents with @routing (local source)

The offline Rust suite passed **77 tests** (including bounded
`agent_context` framing). Node host tests passed **300 tests** (host plus
compatibility matrix, including custom-agent validation/routing unit tests
and a send-path test proving private-mode-only routing with ephemeral
framing). The real-worker journeys passed (account 4, attachments 14,
file-edits 14, history 7, private-history 7); the `host-native` fixture
passed with the real release worker. The Chromium panel suite passed
**592 checks**. The signed-out host probe still sent one **378-byte** state
frame with no child start, storage write, fetch, watcher or secret read.

Preview-owned custom agents (`sleepycoderust.customAgents`, never stable's
key) can now be created/deleted from the Agents roster with stable's
validation rules (built-in ids cannot be shadowed; allow+deny together is
rejected). A leading `@id` in a sent message routes to the agent in
private mode only — session-only chat reads no store, mirroring the usage
log and checkpoint gates the private-history journey enforces — stripping
the token and framing the personality prompt as data (≤2 KiB, ephemeral).
Unmatched and mid-message mentions stay literal. There is no composer pill,
no per-agent model override, and no tool filtering (the preview chat has no
tools). One full-suite run hit a pre-existing environment fault — the
machine's disk at 100% free space failing the threads quota test with
`StorageFull`; after freeing this session's own cargo artifacts the suite
passed cleanly. No live editor was used.

## Preview hook enforcement (local source)

The offline Rust suite passed **77 tests**. Node host tests passed **308
tests** (host plus compatibility matrix, including hook engine/policy unit
tests and a controller test proving private-mode-only gating). The
real-worker journeys passed (account 4, attachments 14, file-edits 14,
history 7, private-history 7). The Chromium panel suite passed **592
checks**. The signed-out host probe still sent one **378-byte** state frame
with no child start, storage write, fetch, watcher or secret read.

Preview-owned hook rules (`sleepycoderust.hooks`, never stable's key) are
now managed from the Tasks roster (create/enable/disable/delete) and
enforced with stable's exact evaluation semantics (first block wins,
otherwise last triggered; malformed rules dropped on load). Gates are
private-mode only, like the usage log and custom-agent routing:
`onMessage`/`onAgentStart` can block or approval-gate a turn before
inference, `onEdit` vetoes applying a reviewed replacement, and
`onAgentEnd` surfaces warn/log notices. `beforeTool`/`afterTool`/`onCommand`
have no preview surface to gate and are notice-only — labelled as such.
`requireApproval` asks modally (stronger than stable, which never blocks
on it). Session-only and locked chat enforce nothing and read no store.
Enforcement remains Partial only in that there is no tool loop to gate.
Two full-suite runs were interrupted by the machine's disk filling to
100% (ENOSPC in pre-existing storage suites); after freeing this session's
own build artifacts, all suites passed cleanly. No live editor was used.

## Preview scheduler (local source)

The offline Rust suite passed **77 tests**. Node host tests passed **315
tests** (host plus compatibility matrix, including scheduler math/store/tick
unit tests and a controller test proving private-mode-only, single-flight
scheduled sends). The real-worker journeys passed (account 4, attachments
14, file-edits 14, history 7, private-history 7); the `host-native` fixture
passed with the real release worker. The Chromium panel suite passed
**592 checks**. The signed-out host probe still sent one **378-byte** state
frame with no child start, storage write, fetch, watcher or secret read —
the 30-second timer arms only when the chat view first resolves and stops
on privacy-scope change and dispose.

Preview-owned scheduled tasks (`sleepycoderust.scheduledTasks`, never
stable's key) now run from the host: interval (≥60s), daily-UTC and once
schedules with stable's persisted shape, managed (create/enable/disable/
delete/run-now) from the new `sleepycoderust.scheduler` picker reachable
from Tasks. Due tasks send through the ordinary single-flight send path
(hook gates, usage log, checkpoints all apply); a busy host skips and logs
the task instead of queueing, and session-only/locked modes never run
prompts. Cron is deliberately not offered (stable's 5-field subset is
labelled unavailable rather than half-parsed), and `agentId` is stored but
not applied — unlike stable, which also never routes scheduled tasks by
agent. This closes the last Partial command surface; remaining gaps are
the deliberately unported stable systems listed in the compatibility
matrix. No live editor or real timer run was used.
