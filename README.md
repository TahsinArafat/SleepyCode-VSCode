# SleepyCode · Rust preview

Open your editor without bringing an entire chat history, index, MCP connection, or browser along with it. This branch is an **opt-in developer preview**, not a drop-in replacement for SleepyCode 0.11.1 and not a Marketplace release. The existing extension and its data are left alone.

**0.20 development candidate.** Chat stays the default. To use tools, open one trusted local folder, sign in, select a tool-capable model and select **Agent**. Type a task, then **Send**. A model may request a file read, directory list, literal search or cached diagnostics; you choose **Preview locally**, inspect the result, and then **Share and continue** or decline. **Workflow…** starts a separate Plan, Explore or Review task; it does not forward your existing chat or draft. No terminal or automatic edits are involved. See [supervised workflows](rewrite/docs/SPECIALISTS-DRAFT.md).

## Try an isolated local build

1. Pick a VSIX built for **the extension host**, not a different machine. The Linux developer package targets x64 GNU/Linux and is tested natively on Debian 13 (its executable references glibc through 2.34; other distributions are not thereby qualified). It is not for ARM, Alpine, macOS or Windows. Apple Silicon uses a separate worker and still needs its own 0.20 build and VSCodium check; there is no qualified Windows build. See [release gates](rewrite/docs/REAL-EDITOR-GATES.md).
2. Use a separate empty VSCodium profile for the first test. Run **Extensions: Install from VSIX…** there and choose the file. Or use the disposable-profile command below. The preview ID, `TahsinArafat.sleepycode-rust-preview`, and its commands/views are separate from the original.
3. Open **SleepyCode Rust Preview** in the Activity Bar, or run **SleepyCode Rust: Open Chat**. A first-time profile opens on a welcome screen. With no remembered account it reads no credential, starts no native process, indexes no files and contacts no service. A returning profile can restore its own account and bounded local conversation.
4. Choose **Sign in with SleepyAI**. The extension opens the official SleepyAI site in your browser. Check the short code against the sidebar, sign in there, and approve the device **only if the code matches**. Never paste a password, session token or API key into the sidebar. After approval, choose a chat model from **your account’s list**. If the list is empty, the extension does not substitute a public model. Saved conversations are hidden while signed out. A real **Send** requires a trusted workspace and can use your account’s quota.
5. For a read-only question about a local file, choose **Files…**, select up to three workspace files, inspect the exact text, account, model and SleepyAI destination, then confirm **Attach these files**. Nothing leaves the editor until you separately press **Send**.
6. For a code change, highlight a small piece of a workspace file, choose **SleepyCode Rust: Attach Selected Code**, and request its replacement as one fenced code block. The selection is not collected automatically. Choose **Review edit**, inspect the diff and confirm before anything is changed. A changed document or stale proposal cannot be applied. Normal editor Undo restores the old selection.
7. For changes to a few whole files, choose **Request edits to files…**. Pick the actual files again, read the file contents and destination, then choose **Request edit proposals**. Send your request. A proposal is not an edit: use **Review proposed edits**, pick one file and read its native Before/After diff. Click **Continue to confirmation**, then **Apply this file** or **Discard**. Review other files separately. There is no **Apply all**.

Example isolated launch on macOS/Linux, with the path to the matching VSIX in `PACKAGE` (no normal profile changes):

```sh
PROFILE="$(mktemp -d)"
codium --user-data-dir "$PROFILE/data" --extensions-dir "$PROFILE/ext" --install-extension "$PACKAGE"
codium --user-data-dir "$PROFILE/data" --extensions-dir "$PROFILE/ext" --new-window
```

Close that test window to stop using the preview. To uninstall, remove **SleepyCode (Rust Preview)** from that profile's Extensions list. No original history is changed by removal. These are instructions; building the project does not run them.

## Account and privacy

The private device code is distinct from the short display code. It stays between the extension and the official token endpoint. Access and rotating refresh tokens live in this preview’s VS Code SecretStorage; the extension does not import the old CLI credentials or read a normal profile. Reopening the sidebar restores a remembered account; a temporary connection problem is not a request to sign in again. Choose **Account** to select an available chat model, retry or sign out of this extension. Local sign-out does not sign out of the website or delete local conversations. The official website applies the account’s device-slot policy when you approve a new device. The plan label reflects your last sign-in; the models permitted before a Send are checked against the current account. Saved conversations are scoped to this saved sign-in and local workspace. Export named conversations you want to keep before signing out: even the same email starts with an empty history after a new browser sign-in. Old unscoped files are neither opened nor migrated. See [what survives a restart, renewal or new sign-in](rewrite/docs/HISTORY-SCOPE.md).

## Use Agent tools in a supported local build

Open **one trusted local folder**, select a model in a signed-in SleepyAI
account, then choose **Agent** instead of **Chat**. Send a request, for example
“Read README.md and explain how to run this project,” or “Find the literal
`createConfig` under `src`.” **Preview locally** allows the named read, list,
bounded search or cached diagnostics lookup. Nothing from that tool is sent
until you review the exact result and destination and select **Share and
continue**. Cached diagnostics are not a fresh check; search is not an index. **Skip tool** sends only a refusal; closing the review or pressing
**Stop** stops this turn. The tool cannot edit or save anything.

Agent mode may use up to **four model requests for one turn** (three reviewed
workspace tool calls plus the final answer). Each model request can use account
quota. Model support varies; the preview never switches models or silently
retries an unsupported tool request. **Chat** is still the default and has no
tools. Use the separate **Request edits to files…** workflow when you want a
reviewable change. See the [agent contract and test boundaries](rewrite/docs/AGENT-TOOLS.md).

## Attach the right files, once

**Files…** and **Attach selected code** are different. Files are read-only context for a single message. They are not indexed, automatically discovered, added to every future request, or treated as permission to change the files. A fenced model answer from a file-only question is just text. For an editable replacement, either attach a selected range or start **Request edits to files…** with a fresh picker. A read-only approval is never upgraded.

[Offline acceptance checks](rewrite/qa/ATTACHMENTS-JOURNEY.md) use fictional files and a simulated provider. The limit is **three files and 16 KiB total**, including the workspace-relative labels and separators. Choose files from the same workspace folder. Only saved, ordinary UTF-8 text under that trusted local folder is eligible. Hidden paths, obvious credential files, links, dirty buffers and binary files are rejected. Review your text yourself: the safeguards are not a guarantee that every possible secret can be recognized. To review, remove or replace attached files before sending, use **Files…** again. The host rechecks file contents, account and model at Send; a change means nothing is sent and you must review again. Hiding the sidebar or changing conversations clears staged files. Nothing is attached to ordinary chat if you never choose files. The extension does not store the source as an attachment. A visible model reply can still quote it and, like any other reply, be saved in the local conversation.

## Review proposed file edits (0.15, local only)

File edit requests are limited to up to **three saved files in one trusted local folder**. The prompt includes only the text you reviewed. The model can propose whole text replacements for those files, identified by number. It cannot choose paths, create or delete files, run a shell, save edits, or change another file. Validated proposals live in memory; only a short count is written to chat history. An ordinary prose reply can quote something you sent and is saved as conversation text.

**Each file is independent.** You can apply one, reject another and leave a third unreviewed. The extension checks the saved file and open buffer again after you confirm. If it changed, request a fresh proposal; it never guesses how to merge a stale diff. Applying makes one undoable change in the editor. Press Undo in that editor to reverse it or save manually when ready. The reviewer declines when Auto Save is on for the target or changing focus could save another dirty editor; the extension never changes your Auto Save setting. Sending another message, hiding the sidebar, changing the account/model/thread or closing the editor view discards pending approvals. Unsaved edit proposals do not survive restart.

See the [reviewed-file edit acceptance tests](rewrite/qa/FILE-EDITS-JOURNEY.md) for what ran with a real native worker and simulated VS Code/provider. Native-editor/macOS, Linux and Windows GUI sign-in and Undo have not been qualified by those tests.

## Keep separate conversations (0.13 local milestone)

Click the current conversation’s name at the top of the sidebar, or run **SleepyCode Rust: Conversations (Create, Switch, Rename)**. **Workspace chat** keeps the original bounded behavior. Choosing **New named thread** explicitly saves future *completed* prompt/reply pairs in that workspace under your chosen name. A cancelled or failed reply is not marked as complete. Older named messages can be paged and viewed as read-only plain text from the same chooser; the model only gets the current bounded window. A saved named thread resumes in the same workspace with the same saved sign-in. Renaming changes its label, not its identity. Returning to **Workspace chat** does not mix in the thread’s messages.

Named histories are separate from both 0.11.1 history and the optional 0.12 workspace archive. Old exports are never silently imported. The separate archive setting applies only to ordinary workspace chat: named turns are not saved twice. Storage is local, not encrypted by this preview. A completed model reply can repeat attached code. Stop an active request before switching; switching can discard a draft or unaccepted edit **only after confirmation**. Clearing a named conversation requires confirmation, removes its saved messages and leaves the thread name and other threads intact. Two windows cannot silently overwrite one another’s revision.

## Find or export something you wrote (0.16, local only)

Open the **named conversation** that contains the message. Choose **Thread history…** beside its name, or **SleepyCode Rust: Search or Export the Current Named Thread** from the Command Palette. This runs locally and needs the private history for the current saved sign-in. It is unavailable while signed out, in temporary chat, and in remote workspaces. It searches only that conversation in this trusted local workspace, not every project, account, thread, or old SleepyCode installation.

* **Search messages…** Enter a word or phrase and press Enter. The search is a case-insensitive literal substring search, not regex or semantic search. Results show short excerpts, newest first. Choose **Search older messages** to look further when the first page is empty. Select one result to read just that message in a temporary, read-only text tab. Search does not copy it to your prompt or the sidebar.
* **Export a local transcript…** Choose a **new** `.jsonl` file inside your currently open local workspace, check the destination, then confirm **Export local transcript**. The UTF-8 JSON Lines file contains a thread header and one message per line in chronological order. It is **plain text**, not encrypted: your own words and model replies can contain private code or other sensitive material. A repository or sync tool could copy it later. The extension never overwrites an existing export, commits it or uploads it. Cancel if the folder is not an appropriate place for your chat.
* Both actions use a fixed saved revision. If another window changes the conversation, retry using the latest revision. There is no background index or automatic cross-thread retrieval. A cancellation before publication does not create a partial transcript at the chosen filename. If the extension is force-killed during export, a private temporary folder named `.sleepycoderust-export-…` may remain beside that filename; the extension does not scan your workspace for leftovers on startup. Closing, renaming or deleting your exported copy does not change the named conversation.

See the [offline search/export acceptance test](rewrite/qa/HISTORY-JOURNEY.md). The [sign-in boundary tests](rewrite/qa/PRIVATE-HISTORY-JOURNEY.md) cover separate saved sign-ins, including equal display names and equal thread numbers. Local chat files are **not encrypted**. Use separate OS accounts when the computer itself is shared.

## What works differently

- Native Rust owns turn order, context construction, byte budgets, stale-response rejection and the HTTPS/SSE client. The small editor adapter handles only VS Code APIs, local UI/process wiring, allowed storage and explicit edits. VS Code’s desktop extension API still needs a JavaScript entry point. There are no npm runtime dependencies, React renderer, bundled browser, or general shell runner.
- **SleepyCode Rust: Extension Settings** opens the preview’s settings. Change **Send on Enter** if you prefer Enter to insert a new line; Ctrl/Cmd+Enter always sends, and Shift+Enter always inserts a new line. **Show Editor Selection Menu** controls the right-click attachment action, not the sidebar button. It never attaches anything by itself.
- **SleepyCode Rust: Show Local Resource Stats** shows the shared extension host’s resident memory and whether the reusable Rust chat worker is running. The memory figure includes other extensions in the same host, but not the whole editor or the separate Rust process. Nothing is logged, copied, saved or sent by this command.
- The view uses VS Code themes, high contrast colors, keyboard actions and a capped plain-text transcript. An unsent composer draft may survive a view hide/reopen in memory but is not written to disk. Stream fragments are provisional and never become committed messages before the full validated reply. Stop cancels the request and clears provisional text.
- One active turn per workspace window. Prompts and explicit selections are capped at **16 KiB each**; visible/model history is bounded by **32 entries and 64 KiB of escaped JSON**. Model replies are capped at **24 KiB**. These are safety limits, not a claim about all of VS Code's RAM.
- With a valid saved private sign-in, recent history is stored in a bounded file for that sign-in and workspace. Older sign-ins without a private history ID can chat in memory only until you sign out and complete a new sign-in. Old turns leave the rolling window; they are **not** automatically copied to an archive. Turn on the **Archive History** setting (`sleepycoderust.archiveHistory`) only if you want future text turns in a separate, local, paged archive. **Browse Local Archive** opens it; **Clear Local Archive** is a separate explicit deletion. The archive stops adding entries at its capacity instead of overwriting old ones. It is not a cloud sync, an automatic legacy-history import or extra model context. Don't use it for confidential conversations. **Preview Legacy Conversation** opens only an old Markdown export you choose, read-only.
- An editor selection goes to the model only with a user message and is not saved as a separate attachment. The model's reply may repeat code; assistant replies are part of local chat history and any enabled archive. Hidden/dotfiles, key-file patterns, untrusted workspaces and non-workspace schemes cannot be attached. Disabled network redirects prevent forwarding model credentials to another endpoint.
- Rust processes are on demand; cancellation tears down the model request and an idle session process is reaped. No permissions are granted to scan, execute arbitrary commands, control a browser or write whole files.

## Coverage and limits

The first-party SleepyAI account path, named conversations, read-only references, individually reviewed file edits and manual named-thread search/export are available here. This is **not the whole old feature set**. Alternate providers/local models, MCPs, autonomous execution, terminal/browser automation, background or nested subagents, worktrees, full legacy projections/checkpoints, broad repo indexing, and detachable tabs have not been ported. See [feature and approval matrix](rewrite/docs/PARITY-ACCEPTANCE.md), [benchmarks and their scope](rewrite/qa/RESULTS.md), and the [read-only legacy viewer](rewrite/legacy-import/README.md). The [simulated browser approval and first-chat check](rewrite/qa/ACCOUNT-JOURNEY.md) exercises the account journey without an actual login; it does not test your account, device slots or the deployed service. Original 0.11.1 is still available in its original checkout and Git history.

The 10–20 GB report was not independently reproduced on a real profile. A fictional 1,024-entry history did expose a large 0.11.1 startup payload (about 6.36 MB); the Rust state is limited to a 64 KiB active window. This is a real reduction in editor traffic, **not** a promise that VS Code now consumes 64 KiB or that its peak RAM is fixed on every machine.

## Build and test without a provider

Use Rust 1.89+ with Cargo (native file locks), Node.js 22+ and Python 3.9+. Download locked crate dependencies on first build; no package-manager runtime dependencies, credentials, model access or account are needed.

```sh
cargo test --locked --manifest-path rewrite/core/Cargo.toml
cargo clippy --all-targets --locked --manifest-path rewrite/core/Cargo.toml -- -D warnings
cargo build --release --locked --manifest-path rewrite/core/Cargo.toml
node --test rewrite/host/threads-controller.test.cjs rewrite/qa/account-journey.cjs
# Apple Silicon Mac tool workflow (offline synthetic gateway and files)
node --test rewrite/qa/agent-journey.cjs
node rewrite/qa/named-threads.cjs rewrite/core/target/release/sleepycore
node --test rewrite/host/tests.cjs rewrite/host/archive.test.cjs rewrite/host/account*.test.cjs rewrite/legacy-import/test.cjs
python3 rewrite/scripts/package.py
```

The script builds the host-native release binary and packages only the runtime allowlist, platform identifier, app icon, licenses/third-party notices, README, host adapter and compiled core. Find the VSIX and its SHA-256 file in `artifacts/rust-preview/`. No publish, installation or paid CI occurs. To verify the archive and optionally exercise a disposable CLI install, run `python3 rewrite/scripts/verify_package.py <path-to-vsix> --with-code`. That option opens no window and removes its test profile afterwards. With dependencies cached, add `--offline`. Cross builds require matching target Rust *and* native linker/SDK; installing a Rust target alone is not proof that the extension works on that OS. For a native Windows build use `py -3 rewrite/scripts/package.py`.
