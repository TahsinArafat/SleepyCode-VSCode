# Moving from SleepyCode 0.11.1 to the Rust preview

**Use the Rust preview alongside stable, not instead of it yet.** Open its own sidebar, choose **Sign in with SleepyAI**, and select an authorized chat model. To keep existing work, leave the old extension and its storage alone. In particular, *New Chat* in stable is **not** *Clear This Conversation* in Rust: the first creates a new conversation and preserves the previous one; the second removes messages from the current conversation after confirmation. Use **SleepyCode Rust: New Conversation** in the Command Palette, the **+** in the Rust sidebar title, or **Conversations → New named thread…**. It creates a separate named thread for the signed-in account in a trusted local workspace. If a draft or attachments would be discarded, you can cancel without losing them.

**Evidence.** Stable `TahsinArafat.sleepycode-agent` 0.11.1: manifest and host at `80f2563`. Preview baseline for this comparison: `TahsinArafat.sleepycode-rust-preview` 0.17.1 at `40da9ed`; also checked the frozen 0.18.0 Mac Agent candidate `2fa2752`: at that checkpoint its 18 palette commands, one setting, one keybinding row and activation events match 0.17.1. The new preview checkout below adds a New Conversation command and six scoped shortcut rows in total. The candidate has bounded file read/list tools; it should not be confused with the 0.17.1 installation or with newer profile work. This is a source and command-contract audit, not a live keyboard test or a claim that every 0.11.1 feature worked.

## Stable settings

The names below start with `sleepycode.` in stable. **None** of those 16 setting IDs is read as a Rust preview setting. Open **SleepyCode Rust: Extension Settings** for the preview's own user settings. Set **Send on Enter** to control the composer and **Show Editor Selection Menu** to control the editor's manual attachment action. **Archive History** is off by default and is an opt-in local paged archive, not an import or index. Old settings and their defaults do not transfer.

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
| `systemNotifications` | `true` | Not supported | In-sidebar status is not an OS notification. Retaining this setting would require native opt-in notifications and a background-window test. |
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
| `usage` | Not supported | — | No in-extension Usage & Billing dashboard. A signed-in identity is not a usage report. |
| `memory` | Not supported | — | No legacy project-memory editor. Named-thread search is not project instructions/memory. |
| `marketplace` | Not supported | — | No skill discovery or installation UI. |
| `clear` | Different: never alias | `newConversation` | Starts a separate local thread; do **not** map to Rust `clear`. The old thread is kept. |
| `testSystemNotification` | Not supported | — | No native notification test action. |
| `worktrees` | Not supported | — | No Git worktree dashboard. |
| `index` | Not supported | — | No persistent repository index, symbol browser or semantic search dashboard. |
| `agents` | Not supported | — | No legacy custom-agent dashboard or agent-definition import. Fixed profile work is separate. |
| `tasks` | Not supported | — | No scheduled-task/hook dashboard. |
| `checkpoints` | Not supported | — | Editor Undo on a reviewed change does not restore a historical Git tree or a conversation snapshot. |
| `signIn` | Equivalent action | `signIn` | Starts SleepyAI browser consent for the preview itself. Never copies the stable sign-in or credentials. |
| `settingsWindow` | Partial | `settingsWindow` | Opens VS Code Settings filtered to this preview. It does not restore the legacy custom settings window; SleepyAI account and model stay separate. |
| `openLogs` | Not supported | — | No matching extension-specific log command. Editor host diagnostics are a different facility. |
| `copyLogs` | Not supported | — | No one-click export of legacy logs; do not silently copy transcripts or secrets to the clipboard. |
| `copyMemoryReport` | Partial | `localResourceStats` | Show shared extension-host RSS and whether the reusable Rust worker is running. No clipboard, log scan, heap snapshot or measurement of the whole editor. |
| `saveHeapSnapshot` | Not supported | — | No automatic or one-click heap capture. Snapshots may contain private material and can pause the editor. |

## Keyboard shortcuts

Stable contributes six rows for five host command IDs, separate from its 19 palette entries. Stable confines them to `view == sleepycode.chat` and additionally requires `!suggestWidgetVisible` for Clear Composer. The new Rust preview contributes the six keybinding rows under its own `view == sleepycoderust.chat` context. The Clear Composer binding also yields when the suggestion widget is visible. The table spells key names as the manifests do.

| Stable action | Windows/Linux | Mac | Current Rust behavior |
| --- | --- | --- | --- |
| `chat.stop` | `ctrl+alt+period` | `cmd+alt+period` | Equivalent: `sleepycoderust.chat.stop`, restricted to the Rust chat view. |
| `chat.stop` | `ctrl+.` | `cmd+.` | Equivalent: secondary **Stop** shortcut, restricted to the Rust chat view. |
| `chat.clearComposer` | `ctrl+k` | `cmd+k` | Equivalent: clears draft text and staged attachments, not completed messages or pending edit reviews. Never map to Clear Conversation. |
| `chat.newLine` | `ctrl+shift+enter` | `cmd+shift+enter` | Equivalent: inserts a new line in the Rust composer without sending. **Shift+Enter** also works. |
| `chat.copyLast` | `ctrl+shift+c` | `cmd+shift+c` | Equivalent: copies only the last completed reply in the focused Rust chat. It does not copy a partial stream, an earlier thread or a pending proposal. |
| `chat.shortcuts` | `ctrl+/` | `cmd+/` | Partial: opens a quick list of Rust chat shortcuts. It does not open a general settings panel. |

These defaults apply only to the Rust preview view. In the regular editor and the old SleepyCode sidebar, their existing keybindings still apply. Test actual editor key dispatch separately from the browser and controller fixtures.

## Identity, data, and rollout

- Side-by-side extension IDs mean separate commands, views, settings, account secrets, workspace storage and history. Do not register stable basic command IDs from the preview: another extension, a user's custom shortcut, or an older workspace could target the wrong extension. For custom palette shortcuts, **Open Chat**, **Focus** and **Sign In** are same-ID suffix remaps; **Stop** and the composer commands have their own preview-scoped defaults. The editor-title Open Chat button is not contributed by Rust; use its Activity Bar or Command Palette entry. Stable's URI handler is not a Rust callback; the Rust sign-in flow uses its own user-approved device flow.
- From stable, export a chosen conversation as Markdown and open **Preview Legacy Conversation** in the Rust preview. One local UTF‑8 Markdown export up to 128 KiB can be read without sending it to a model. This is a viewer, not a way to recreate sessions, edits, attachments, checkpoints or undo. No automatic credential, transcript, hook or settings import.
- Rust history stays with the same saved sign-in, workspace and editor profile. Restart or credential renewal keeps the scope; sign-out followed by sign-in starts a new scope, even for the same account. **Export wanted named threads to new local JSONL files before signing out.** Exports are plaintext copies, not restorable sessions; sign-out is not a disk erase. See [history scope](HISTORY-SCOPE.md) and [legacy viewer](../legacy-import/README.md).
- **Keyboard acceptance:** test the active editor, both extensions side by side, IME composition, suggestion popups, stale threads and pending edits. Browser and host fixtures verify semantics, not actual VS Code key dispatch.
- **Remaining command parity:** account/model and preview user settings are separate. The local resource reading does not replace legacy diagnostics, and there is no in-extension usage dashboard. Worktrees, external providers/CLI/MCP, background tasks, custom agents and checkpoints need their own implementations, opt-ins and tests; a matching setting title is not delivery.
- Only a separately approved release using the stable extension identity and tested migration/rollback could safely claim old command-ID compatibility. Do not publish or replace either installation based on this matrix. This document and its regression test do not register commands, run a model, or read user profiles.

**Recheck:** run `node --test rewrite/qa/compatibility-matrix.test.cjs` in a checkout. It compares this inventory to a pinned stable manifest surface and to the checkout’s preview manifest; it deliberately fails on drift. Stable implementation anchors: `src/extension.ts`, `src/agent.ts` (newConversation and clear), `webview-ui/sidebar/App.tsx` (shortcut handler). Preview anchors: `rewrite/host/extension.cjs` (activate and clear), `rewrite/host/account.cjs`, `rewrite/ui/template.cjs`, and `rewrite/legacy-import/README.md`.
