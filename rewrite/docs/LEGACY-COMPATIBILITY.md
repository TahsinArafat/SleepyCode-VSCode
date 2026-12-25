# Moving from SleepyCode 0.11.1 to the Rust preview

**Use the Rust preview alongside stable, not instead of it yet.** Open its own sidebar, choose **Sign in with SleepyAI**, and select an authorized chat model. To keep existing work, leave the old extension and its storage alone. In particular, *New Chat* in stable is **not** *Clear This Conversation* in Rust: the first creates a new conversation and preserves the previous one; the second removes messages from the current conversation after confirmation. Use **Conversations → Create**, or the dedicated **New Conversation** command, in Rust when you want another thread.

**Evidence.** Stable `TahsinArafat.sleepycode-agent` 0.11.1: manifest and host at `80f2563`. Preview baseline for this comparison: `TahsinArafat.sleepycode-rust-preview` 0.17.1 at `40da9ed`; also checked the frozen 0.18.0 Mac Agent candidate `2fa2752`: its 18 command contributions, one setting, one shortcut and activation events are identical to 0.17.1. The candidate has bounded file read/list tools; it should not be confused with the 0.17.1 installation or with newer profile work. This checkout adds the dedicated **New Conversation** command and the five remaining shortcut bindings described below, so its preview manifest contributes 19 commands and the same six keyboard rows as stable. This is a source and command-contract audit, not a live keyboard test or a claim that every 0.11.1 feature worked.

## Stable settings

The names below start with `sleepycode.` in stable. **None** of those 16 setting IDs is read as a Rust preview setting. There are three preview-specific settings: `sleepycoderust.archiveHistory` (off by default), an opt-in paged archive, *not* a setting import or an index; `sleepycoderust.systemNotifications` (on by default), which gates the preview's native OS notifications; and `sleepycoderust.memoryContext` (off by default), which gates injecting `.sleepycode/memory.md` on send. Old settings and their defaults do not transfer.

| Stable setting | Old default | Conversion | Current path or action |
| --- | --- | --- | --- |
| `model` | `""` | Choose again | Use **Choose an Account Model** after signing in. Never translate an arbitrary model ID into a new entitlement. |
| `maxSteps` | `200` | Fixed ceiling | 0.17.1 chat is not a legacy tool loop. The separate Agent source limits one turn to three approved tool rounds plus a text answer. Never interpret old zero (unlimited) as permission for more. |
| `maxPersistedReasoning` | `32000` | Not supported | No setting to replay old model reasoning. Named-thread transcripts preserve completed user/assistant messages, not internal reasoning state. |
| `systemPrompt` | `""` | Not imported | Put relevant instructions in a new user message; it is not equivalent to a global system prompt. Do not load prompt text from an old profile or workspace. |
| `approvalMode` | `"ask"` | Narrower | Individual review is required for supported actions. Old `edits` or `autonomous` must never switch off approval, write files, or authorize shell use. |
| `searxngUrl` | `"http://localhost:8888"` | Not supported | No SearXNG bridge. Never probe the old URL or send a query to it at startup. |
| `mcpServers` | `"{}"` | Not supported | Remote and stdio connectors are not migrated. Do not load their arguments, environment, credentials or start their processes. |
| `extraFreeModels` | `""` | Not supported | Having an old model ID is not permission to call it. The account model picker is authoritative. |
| `systemNotifications` | `true` | Re-choose under the preview ID | The preview reads its own `sleepycoderust.systemNotifications` (default on) for its native reply-ready notices and the Test System Notification command; the stable ID and value are never read. |
| `worktrees` | `true` | Not supported | No legacy worktree dashboard or Git worktree management. Never create/switch/clean worktrees just because the old default was on. |
| `repoIndex` | `false` | Not supported | No background symbol/index build. Selected-file review or bounded literal search is not a persistent repository index. |
| `hooks` | `true` | Not supported | No lifecycle rule import. A previous allow rule must not grant authority; a previous block rule is not enforced by Rust either. |
| `tasksHooks` | `true` | Not supported | No scheduler or hook replay. Keep these workflows in stable until an explicitly configured equivalent exists. |
| `browserTesting` | `true` | Not supported | No headless browser tool. An account sign-in page opened by the user is not browser automation. |
| `customAgents` | `true` | Not supported | No legacy custom definitions, prompts, model-routing or delegation tree; fixed reviewed profiles in development do not replace them. |
| `useCli` | `false` | Not supported | The bundled Rust worker is not the optional SleepyCode CLI. Do not discover or start an installed CLI as a migration side effect. |

## Command palette

Left IDs are under `sleepycode.`; targets, wherever present, are under `sleepycoderust.`. **Equivalent action** means you can invoke that *new* command yourself; it does not mean the old command identifier has been registered as an alias. Partial replacements cannot be silently substituted.

| Stable command | Coverage | Rust command | What happens |
| --- | --- | --- | --- |
| `openChat` | Equivalent action | `openChat` | Reveals the Rust sidebar rather than the stable sidebar. |
| `focus` | Equivalent action | `focus` | Focuses the Rust chat. |
| `settings` | Partial | `settings` | Account/model menu only; it does not reproduce the stable settings pages. |
| `usage` | Partial | `usage` | Shows a read-only picker of the preview's own SleepyAI figures: balance, monthly spend/allowance, 5h/24h/7d/30d window costs and limits, free tokens and rpm limit. The Rust core projects only bounded numbers (no email, tier text or upstream detail), and the local 90-day token log is not ported. A signed-in identity alone is not a usage report; figures come from the live `usage` account operation. |
| `memory` | Partial | `memory` | Opens (seeding if absent) the shared workspace `.sleepycode/memory.md` in the editor. With the preview-only `sleepycoderust.memoryContext` setting on, the first 8 KiB is read fresh on each send and framed by the Rust core as data; it is never persisted into transcript state and never injected in remote or untrusted workspaces. The stable memory tools and review flow are not ported. |
| `marketplace` | Not supported | — | No skill discovery or installation UI. |
| `clear` | Different: never alias | `threads` | Choose **Create** to start a new thread; do **not** map to Rust `clear`. Preserve the old thread. |
| `testSystemNotification` | Equivalent action | `testSystemNotification` | Shows a preview native toast (macOS `osascript`, Windows PowerShell helper, Linux D-Bus/`notify-send` helper) and reports whether it was queued. The stable command ID and setting are never reused. |
| `worktrees` | Partial | `worktrees` | Lists worktrees read-only (`git worktree list --porcelain`, fixed argv, sanitized environment, 10s timeout, 256 KiB output cap) in a trusted local workspace: name, branch, short commit and bare/locked/prunable flags, never full paths. Creating, removing, locking or merging worktrees is not available in the preview. |
| `index` | Partial | `index` | Runs a bounded on-demand scan (at most 1,000 files / 8 MiB, one trusted local folder) and shows file/symbol counts, per-language totals and up to 19 import edges. Unlike stable's retained in-memory index, file contents are streamed once for counting and never kept; there is no symbol/semantic search tool and no background indexing. |
| `agents` | Partial | `agents` | Shows a read-only roster: the plain default chat plus the preview's fixed built-in Plan / Explore / Review supervised profiles with their capability ceilings. There are no custom agents, no composer agent pill and no `@agent` routing; choosing a profile explains that the supervised flow runs from the chat sidebar and starts nothing by itself. |
| `tasks` | Partial | `tasks` | Shows a read-only roster stating that hook rules and scheduled tasks are not enforced or available in the preview, with every stable hook event named. Stable rules are never read or imported, nothing is scheduled, and choosing a row starts nothing. |
| `checkpoints` | Partial | `checkpoints` | Captures and lists preview git checkpoints (`refs/sleepycoderust/checkpoints/*`, temporary-index tree capture) and restores a picked ref tree only after modal confirmation. No per-turn capture, no transcript file snapshots, and no automatic pruning: preview refs are kept indefinitely, unlike stable's 30-day policy. Editor Undo on a reviewed change is separate and unchanged. |
| `signIn` | Equivalent action | `signIn` | Starts SleepyAI browser consent for the preview itself. Never copies the stable sign-in or credentials. |
| `settingsWindow` | Partial | `settingsWindow` | Opens the same account/model menu as Rust Settings, not a new full settings window. |
| `openLogs` | Equivalent action | `openLogs` | Shows the preview's own `SleepyCode Rust` output channel. It is not the stable log channel and does not read stable's persisted log ring. |
| `copyLogs` | Partial | `copyLogs` | Copies the preview lifecycle ring (bounded to 400 entries) with a version header. Fixed labels only: message text, credentials, account identity and path-shaped details are dropped before writing. Falls back to the output panel when the clipboard is unavailable. |
| `copyMemoryReport` | Partial | `copyMemoryReport` | Copies a preview extension-host report: process totals, heap spaces, forced-GC reclaimed figure, activation baseline attribution and the preview's own bounded retainer counts. It is not a whole-editor or stable-process report. Falls back to the output panel when the clipboard is unavailable. |
| `saveHeapSnapshot` | Equivalent action | `saveHeapSnapshot` | Asks before writing, then writes a V8 heap snapshot of the extension host to the file the user chooses. The snapshot holds full object contents, so the choice of destination stays explicit. |

## Keyboard shortcuts

Stable contributes six rows for five host command IDs, separate from its 19 palette entries. Stable confines them to `view == sleepycode.chat` and additionally requires `!suggestWidgetVisible` for Clear Composer. The Rust preview contributes all six rows under `view == sleepycoderust.chat` (with the same extra condition for Clear Composer), as its own `sleepycoderust.chat.*` commands; the keys match the stable manifest exactly. The table spells key names exactly as the manifests do.

| Stable action | Windows/Linux | Mac | Current Rust behavior |
| --- | --- | --- | --- |
| `chat.stop` | `ctrl+alt+period` | `cmd+alt+period` | Equivalent: `sleepycoderust.chat.stop`, restricted to the Rust chat view. |
| `chat.stop` | `ctrl+.` | `cmd+.` | Equivalent: the same `sleepycoderust.chat.stop` command, also bound under `view == sleepycoderust.chat`. |
| `chat.clearComposer` | `ctrl+k` | `cmd+k` | Equivalent: `sleepycoderust.chat.clearComposer` under the Rust view with `!suggestWidgetVisible`. Clears the unsent draft text and staged attachments (selection and reviewed files); it never clears the conversation. |
| `chat.newLine` | `ctrl+shift+enter` | `cmd+shift+enter` | Equivalent: `sleepycoderust.chat.newLine` under the Rust view. Inserts a newline at the composer caret; **Shift+Enter** still inserts a line and Enter sends. |
| `chat.copyLast` | `ctrl+shift+c` | `cmd+shift+c` | Equivalent: `sleepycoderust.chat.copyLast` under the Rust view. Copies only the current visible completed reply on the user gesture; hidden history does not enter the clipboard. |
| `chat.shortcuts` | `ctrl+/` | `cmd+/` | Equivalent: `sleepycoderust.chat.shortcuts` under the Rust view. Opens a local shortcut-help dialog describing the view's keys instead of the stable General settings page. |

All six bindings are contributed by the preview itself; no personal remap is required. None is global: every row requires `view == sleepycoderust.chat`, so an active editor or the stable sidebar cannot trigger it. `sleepycoderust.newConversation` is the separate, nondestructive command that creates a new named conversation and leaves the prior one intact.

## Identity, data, and rollout

- Side-by-side extension IDs mean separate commands, views, settings, account secrets, workspace storage and history. Do not register stable basic command IDs from the preview: another extension, a user's custom shortcut, or an older workspace could target the wrong extension. For your own shortcuts, **Open Chat**, **Focus**, **Sign In** and **Stop** are the only same-intent direct remaps in this inventory. The editor-title Open Chat button is not contributed by Rust; use its Activity Bar or Command Palette entry. Stable's URI handler is not a Rust callback; the Rust sign-in flow uses its own user-approved device flow.
- From stable, export a chosen conversation as Markdown and open **Preview Legacy Conversation** in the Rust preview. One local UTF‑8 Markdown export up to 128 KiB can be read without sending it to a model. This is a viewer, not a way to recreate sessions, edits, attachments, checkpoints or undo. No automatic credential, transcript, hook or settings import.
- Rust history stays with the same saved sign-in, workspace and editor profile. Restart or credential renewal keeps the scope; sign-out followed by sign-in starts a new scope, even for the same account. **Export wanted named threads to new local JSONL files before signing out.** Exports are plaintext copies, not restorable sessions; sign-out is not a disk erase. See [history scope](HISTORY-SCOPE.md) and [legacy viewer](../legacy-import/README.md).
- **Keyboard parity is now contributed under the Rust view:** the secondary Stop chord, Clear Composer (text and staged attachments, never the conversation), Insert New Line, Copy Last Reply, and shortcut help. Clear Composer keeps its `!suggestWidgetVisible` condition. Remaining verification is a live test of the active editor, preview sidebar and both extensions together, plus IME composition, suggestion popups, stale threads and pending edits. No global chord capture or accidental loss of a transcript.
- **Command parity has a dedicated New Conversation command:** it asks for a name, creates a named conversation beside the prior one, and never calls Clear. Keep account/model settings clearly labelled; add broader settings and opt-in diagnostics separately. Worktrees, external providers/CLI/MCP, background tasks, custom agents and checkpoints need their own implementations, opt-ins and tests; a matching setting title is not delivery.
- Only a separately approved release using the stable extension identity and tested migration/rollback could safely claim old command-ID compatibility. Do not publish or replace either installation based on this matrix. This document and its regression test do not register commands, run a model, or read user profiles.

**Recheck:** run `node --test rewrite/qa/compatibility-matrix.test.cjs` in a checkout. It compares this inventory to a pinned stable manifest surface and to the checkout’s preview manifest; it deliberately fails on drift. Stable implementation anchors: `src/extension.ts`, `src/agent.ts` (newConversation and clear), `webview-ui/sidebar/App.tsx` (shortcut handler). Preview anchors: `rewrite/host/extension.cjs` (activate, newConversation and clear), `rewrite/host/account.cjs`, `rewrite/ui/panel.js` (shortcut actions), `rewrite/ui/template.cjs`, and `rewrite/legacy-import/README.md`.
