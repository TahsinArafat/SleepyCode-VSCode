# SleepyCode: parity and acceptance checklist

**Baseline:** `sleepycode-agent` 0.11.1, source revision `80f2563`. This is a reading of the tracked source and its public manifest, not a claim that every old feature works or that the new preview has full parity. The user observed a frozen editor, occasional crashes and a 10–20 GB macOS memory spike. That is the report to fix, not a measurement from this audit.

## Keyboard and command parity (local source)

The preview contributes the same six keyboard shortcut rows as stable under
`view == sleepycoderust.chat` — secondary Stop, Clear Composer (with
`!suggestWidgetVisible`), Insert New Line, Copy Last Reply, and shortcut help —
plus a dedicated `sleepycoderust.newConversation` command that asks for a name
and creates a new named thread beside the prior conversation without clearing
it. Clear Composer empties only the unsent draft text and staged attachments
(editor selection, reviewed files); it never clears the conversation. Copy Last
Reply copies only the current visible completed reply on the user gesture, and
shortcut help opens a local dialog rather than the stable settings page. These
are source and mocked-editor checks; a live VS Code keyboard test, IME
composition, suggestion popups, both extensions enabled together and the active
editor case still need [real-editor verification](REAL-EDITOR-GATES.md). See the
[compatibility matrix](LEGACY-COMPATIBILITY.md).

## 0.17: the replacement decision

| Area | Implemented here | Still needs evidence or is not part of this candidate |
| --- | --- | --- |
| Sign in and reconnect | First-party browser device consent; VS Code SecretStorage; authorized chat models only. No API-key onboarding. | Real editor + owner-controlled test account, official consent, OS keychain notification timing, renewal and sign-out. No production login or paid request was used to claim parity. |
| Fast opening and chat | Bounded restore and streaming, lazy Rust process, cancel, drafts and independent account presentations. | Owner's real extension-host/renderer/native RAM profile; the original 10–20 GB report was not reproduced. |
| History | Named threads, local search/export, optional bounded archive. Secure default is visible only to this saved sign-in and local workspace; same sign-in survives restart and token renewal, fresh browser consent starts empty. Older files are untouched, never imported. | No account-wide recovery, cloud sync, legacy tab/checkpoint import or encrypted chat storage. [Read the scope and export-first policy](HISTORY-SCOPE.md). |
| Editing | Reviewed selections, up to three individually picked files, native per-file diff, explicit approval; no Apply All, implicit scanning or extension-initiated save. | Real OS/editor diff, discard, stale focus and Undo in a disposable workspace. |
| Stable 0.11.1 extras | The new commands and workspace data are independently namespaced. | No claim to all 19 legacy commands / 16 settings. Alternate providers, local models, MCP and autonomous tooling/terminal/browser execution, subagents/worktrees, old checkpoints, tabs and full indexing are not implemented. |
| Platforms | 0.17 native Mac ARM64 checks and actual Chromium render with simulated VS Code; prior 0.12 native Debian 13 x86_64 fixture. | No 0.17 Windows, Linux or Intel-Mac runtime certification; no arm64/musl Linux, Windows x64/arm64 or GUI sign-in certification. No generated or published 0.17 VSIX. |

The [real editor checklist](REAL-EDITOR-GATES.md) describes the next meaningful test: a separate VS Code user-data and extensions directory, synthetic workspace, and an owner-controlled sign-in. A green mocked editor test is not a successful extension installation or a verified live login.

## 0.16 current named-thread search and export (local source)

Search, opening one result and exporting are manual actions inside the user's explicitly chosen local workspace and named thread. There is no background index, semantic/vector search, automatic context retrieval, cross-thread search, credential read or model call. Revisions are pinned; reads and exports stop rather than mixing different revisions. Search scans bounded chunks, returns a few literal-match excerpts, and reads an entire message only after the user selects it. Export pages chronologically into a new, explicitly chosen local plaintext JSONL file. This is not legacy import, encryption, cloud sync, team sharing, an autonomous memory tool, or automatic archiving. See the [acceptance journey](../qa/HISTORY-JOURNEY.md).

**Manual release gates still open:** verify actual first-party SleepyAI browser consent with a test account; test native prompts and Undo in a real isolated editor; measure a representative long-history VS Code session end-to-end, including Electron; build and test on Windows (x64/ARM64 are separate), then recheck Linux and Mac for this revision. Earlier authorized source, Linux-side worker checks and browser/SDK fixtures do not close these gates. A native package for this revision has not been published. The [real-editor checklist](REAL-EDITOR-GATES.md) gives the exact Windows build/isolated launch and four user journeys to verify.

## 0.15 individually reviewed edits (local source)

Start separately with **Request edits to files…**. A fresh native picker and exact outbound review authorize one request to propose edits, not a write. The core accepts only a strict numbered response for the already selected 1–3 files, with at most 16 KiB of replacement text total. The sidebar receives names/count and an expiring opaque identifier rather than paths to execute or replacement source. No per-file change is made until that exact native diff is reviewed and confirmed. Edits are individual (never all-or-nothing across files), undoable editor operations, not automatic saves, new paths, deletions, shell commands or autonomous workspace changes. Regular **Files…** stays read-only even if the model replies with the same proposal JSON. The [edit journey](../qa/FILE-EDITS-JOURNEY.md) documents synthetic and real boundaries.

## 0.14 reviewed-file milestone

A user can explicitly choose a bounded group of saved local workspace files. The consent UI shows their exact text and the destination account/model before the user chooses whether to stage them; Send is a separate action. File-only context cannot authorize a write or a replacement suggestion. There is no repository-wide discovery, automatic inclusion, broad read tool, patch application, or migration of old attachments. The previous selected-range diff/review/confirmation path is separate. Tests use only generated local files and mock accounts/providers, not a user's project sources.

## 0.13 first-party account and named-thread milestone

This branch leaves the frozen 0.12 preview intact. New workspace-local named threads can be created, switched, renamed, restored and paged. A name is not an identity: stable numeric IDs separate two threads with the same label. The default bounded workspace chat and optional pre-existing preview archive remain separate. A named thread saves a completed user/assistant pair atomically, not partial output, selected-source snapshots or inferred system roles. Conflicting writers do not replay a model request. The preview can show older messages explicitly without putting them in the model context or browser bootstrap. This is **not** legacy-tab migration, global cross-workspace search, forking/pinning, or feature equivalence with the full original agent.

The account gate is the existing official **SleepyAI device authorization grant**, not an API-key dialog or an imitation login screen. The browser handles sign-in/consent; the editor reconnects through its own secret storage and lists only allowed chat models. Empty entitlements mean no model requests. No external OAuth callback, production changes, public catalog fallback or old-profile imports are needed. This does not establish live production-account compatibility: document the editor fixture, mocked gateway, and any supervised real login separately. It also does not implement the old usage dashboard, every provider or local model.

## What a user could reach in 0.11.1

| Journey | Old evidence (paths at the baseline) | What must not be inferred from the new preview |
|---|---|---|
| Open the sidebar | Activity Bar `sleepycode` → `sleepycode.chat`; title and palette entry points; lazy activation in `package.json`; `src/extension.ts:25–61` | Rendering a web page does not prove activation of a packaged VS Code view. Keeping a distinct preview extension ID can intentionally prevent accidental replacement. |
| Configure AI access | SleepyAI device sign-in/URI callback, filtered chat model catalog including Auto, usage/accounts/limits, credentials, optional endpoints and local models. See `webview-ui/settings/panels/` and `src/providers*.ts`. | A manual endpoint/API-key/model workflow is not device sign-in, an account catalog, quota UI or local-model autodetection. Do not read old credentials or silently transfer a key to a new endpoint. |
| Compose and cancel | Typed prompts, attachments and selected code, drafts, model/approval controls, streamed assistant output, stop actions; `webview-ui/sidebar/components/Composer*`, `src/shared/chatSession.ts`. | A final network reply, a progress label and a live token stream are three different capabilities. Test cancel mid-reply, bounded updates, no response after cancel, and a new send after cancel. Enter during Bangla or another IME composition must not submit. |
| Browse history | Per-workspace chat tabs and draft restore; history search, pin, rename, fork, archive/restore and delete (`webview-ui/sidebar/components/History.tsx:116–180`); old More → Export Conversation. | One bounded current thread is not multi-thread history. A read-only preview of an exported Markdown file is not migration. No old thread, snapshot, real attachment, credentials or settings should be silently read, appended or replaced. |
| Review a change | Ask by default; native diff before apply/reject, actual edits go through VS Code Undo; changed-file review, restore/checkpoint, worktree and Git actions. See `src/review-actions.ts`, `src/agent.ts` and the baseline README. | A selected-range replacement is a useful, narrower feature, not whole-repository editing, checkpoint restoration or command execution. Re-check workspace trust, target document/version/range after the diff. Reject if the document changed; no edits after Cancel. |
| Read work and recover | Task/plan status, tool results/retries, queued prompts, actionable model errors, diagnostics/memory reports. Existing transcript already windows long threads (`webview-ui/sidebar/windowing.ts:16–31`) and does not retain a hidden webview (`src/extension.ts:25`). | A rewrite must demonstrate improvement relative to these existing optimizations. Do not say that merely switching to Rust or adding windowing addresses the observed peak. |
| Advanced workflows | Dedicated Settings window; memory, index, assistants, tasks, checkpoints, worktrees, marketplace, hooks, usage, optional tools, browser and CLI paths. | Inventory as retained, deferred or deliberately unavailable. A command name, screenshot, or disabled button is not a working feature. Never run arbitrary actions to demonstrate parity. |

**Inventory cross-check:** the baseline contributes 19 visible commands: Open Chat, Focus, Settings, Usage, Memory, Marketplace, Clear, Test System Notification, Worktrees, Index, Agents, Tasks, Checkpoints, Sign In, Settings Window, Open Logs, Copy Logs, Copy Memory Report, Save Heap Snapshot. The host additionally registers keyboard actions `stop`, `clearComposer`, `newLine`, `copyLast`, and `shortcuts`. The manifest has 16 settings; retaining a few similarly named controls is not settings parity.

## Preview identity and in-progress gates

The integration target is the distinct **TahsinArafat.sleepycode-rust-preview** extension, with messages/commands under `sleepycoderust.*`. The original **TahsinArafat.sleepycode-agent** owns the `sleepycode.*` command and setting IDs. A visible preview in the same VS Code profile must not replace, migrate, or silently invoke the old extension. Check the packaged manifest and use an isolated profile for measurements; two enabled extensions in the same window would contaminate a comparison.

Three features need specific integration evidence before claiming parity:

- **Live partial text:** the HTTP transport, native IPC, Node host and panel all need to deliver a partial answer before the server finishes. Prove this independently of a spinner, testing cancellation and rejection of late output.
- **Draft continuity:** keep the unsent user-authored draft through hiding/recreating the sidebar, with a byte limit and no replay. In-memory continuity is not persistence across a VS Code restart.
- **New local archive:** user-created snapshots of the new conversation are separate from the old read-only Markdown viewer. Verify bounded listing/restoration independently; do not imply old multi-tab histories were automatically migrated.

Evidence belongs next to the actual packaged revision in the preview README; the items above are acceptance gates, not a test result.

## A small interface can still look deliberate

Design for the narrow sidebar first. A short header with clearly named controls leaves the reading column free. One labeled composer is the persistent target; model/context state, Send/Stop and the one currently available next action stay together. Conversation text should not jump or lose the reader's selection when a token arrives. Show approvals in a distinct change-review step with **Review**, **Apply** and **Keep original**; never treat assistant text that resembles a button or command as consent.

Accessibility acceptance: visible keyboard focus, keyboard-only completion and dismissal, distinct status/error states not conveyed by color alone, sensible tab order, focus restored after dialogs, reduced motion, meaningful accessible names in light/dark/high-contrast, and no repeated screen-reader announcements of every token. Test a narrow sidebar and high zoom before calling the design polished. Use the scoped VS Code webview theme/font variables and screen-reader/reduced-motion classes, not a hard-coded IDE color scheme. [Microsoft: Webview guide, including accessibility](https://code.visualstudio.com/api/extension-guides/webview#accessibility).

## Package and benchmark gates

1. **Ship the right native code.** A VS Code desktop/remote extension's `main` runs in Node; a Rust executable cannot replace this API entry file. Keep that adapter small; select the bundled Rust program by the **extension host** OS/architecture. A Mac UI connected to Linux over SSH, WSL or a container does not imply a Mac native program at the workspace. A pure web host has a different `browser` entry/runtime and cannot launch this native process. [Microsoft: Extension Host](https://code.visualstudio.com/api/advanced-topics/extension-host).
2. **Decouple “can target” from “verified.”** Check actual VSIX contents, executable bits/PE/ELF/Mach-O format, bundled licenses, packaging path, and bring-up on each supported runtime. Test macOS Apple Silicon and Intel separately; Linux x64/arm64 glibc is not Alpine musl; Windows x64 and arm64 are distinct. Explicitly fail with the correct target name when no sidecar is present. Do not ship a “universal” fallback wrapping one host binary. Microsoft documents separate packages via `vsce package --target`. [Microsoft: Platform-specific extensions](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#platformspecific-extensions).
3. **Measure comparable runs, not just a unit test.** Use the same VS Code version, one disposable workspace, isolated profile/extensions directories and the same synthetic workload. Include no-extension baseline. Separately report editor/renderer, extension host, Rust children and total process-tree RSS (with clear aggregation caveats); measure time to usable UI and first token independently of provider latency. Repeat cold opens, idle, send/cancel, reopen and post-settle; report medians/high water, sample count and OS/arch. Use a hard safety stop, not an attempt to drive the user's live app to tens of GB. Do not imply that binary size, JS heap or a Rust-only microbenchmark is total VS Code memory.
4. **Stress the state transitions.** No indexing, provider/network request, terminal or browser launch merely from opening the sidebar. Test 100 hide/show and send/cancel intervals with bounded synthetic input; ensure deltas do not cross thread/turn boundaries; preserve scroll and draft intentionally. The existing baseline already avoids hidden-webview retention; Microsoft cautions it has a high memory cost. Test oversized/rejected inputs and late/disconnected provider results; guards must not clear a draft, silently accept truncation, claim an edit succeeded, or leave a child alive.
5. **Safe opt-in local legacy preview.** In the old sidebar export one **synthetic** Markdown conversation, choose it in the new preview, cancel or confirm, close, reopen. No profile reads, no file mutation, no actions or hidden prompt context. The isolated module's synthetic Node checks do not verify its registration or accessibility inside VS Code. [Viewer guide](../legacy-import/README.md).
6. **Surface release blockers, don't average them into a percentage.** A packaged Apple Silicon pass is not Linux/Windows parity. A mocked network response does not establish an authenticated live provider request or account sign-in. A static accessibility check is not VoiceOver/NVDA testing. List what ran, what was mocked, and what's still absent in the preview README; don't publish as a drop-in 0.11.1 upgrade without the required journeys.
