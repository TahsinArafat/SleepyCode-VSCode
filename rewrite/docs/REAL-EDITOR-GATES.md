# What still needs a real editor

This is a **local developer candidate**, not a published or fully equivalent replacement for SleepyCode 0.11.1. Use a disposable workspace and a separate VS Code user-data directory **and** extensions directory. Do not import a normal profile or use private source code for these checks.

## Choose what to test

| Gate | What to do in a real editor | What would count as passing |
|---|---|---|
| Startup and memory | Record VS Code's Process Explorer in an empty disposable workspace before and after opening the signed-out SleepyCode sidebar. Repeat with generated local history and after closing and reopening the sidebar. Separate the extension host, renderer and native child in the report. | The editor remains responsive, opening the signed-out view does not launch a model request, history growth does not produce unbounded renderer growth, and the idle child exits when expected. Source-level bounds and synthetic RSS numbers do **not** establish the cause or removal of the reported 10–20 GB peak. Don't deliberately stress your normal working session. |
| Genuine SleepyAI account | If you choose to give this preview a device slot, use an appropriate test account. Choose **Sign in with SleepyAI**; match the displayed code on the official website before approving. Select an entitled model; close and reopen. Separately decide whether you want to make **one** tiny model request; it can use quota. | The browser receives the short user code, never an API key from the sidebar. The returned account offers only its runnable models. A reconnect works; local sign-out doesn't claim to revoke website sessions. A fixture approval is not a live sign-in. |
| Real edit, discard and Undo | Use two saved throwaway files, with Auto Save off. **Files…** is read-only. In a separate request choose **Request edits to files…**, approve the context, then decide whether to Send. Inspect a per-file native diff, apply only one file, discard the other, then Undo in the modified editor. Edit the source before accepting a later proposal. | No write on staging, Send or merely opening a diff. The selected target alone changes, the extension does not save it, native Undo restores it, and a stale proposal cannot write. A real model is optional and may not produce the structured response; automated tests use fictional replies. |
| New conversation and shortcuts | Keep a finished reply in a disposable named thread. Open the Rust sidebar **+** or Command Palette **New Conversation**. Try Cancel with an unsent draft, then create the new thread, restart with the same test sign-in and switch back. Test all six binding rows with the Rust view, the stable view and a regular editor document focused; include IME and the suggestion popup. | The old reply survives creating and switching threads. Clear Composer drops only draft and staged context; pending edits remain reviewable. Newline does not send. Copy uses only the last completed reply from the focused Rust view. The keys do not invoke the Rust commands outside its own view. |
| Preview preferences | Use **Extension Settings** to turn off **Send on Enter** while the preview chat is open. Press Enter, Ctrl/Cmd+Enter, and Shift+Enter; repeat with the old sidebar. Toggle **Show Editor Selection Menu** with a selection in a trusted file. Select **Show Local Resource Stats** while signed out. | In the Rust composer only, Enter inserts a newline when off; Ctrl/Cmd+Enter sends and Shift+Enter inserts a newline in both modes. The editor menu entry disappears when off; the explicit sidebar action still works. A manual resource snapshot starts no chat worker, includes no logs, and does not alter either extension’s data. |
| Real local history, offline | With the same saved test sign-in that created a fictional named thread in this isolated workspace, open **Thread history…** while offline. Search for one older literal; open only the selected result. Save a JSONL copy to a new local name. | No new browser authorization or paid model call is needed for this local operation. Results are local and do not enter the prompt. JSONL holds only that thread in order; refusing an existing filename leaves it unchanged. |
| Saved sign-in boundaries | Fill a test thread with fictional chat. Restart with the same saved sign-in; export it. Sign out, then approve a new sign-in with the same name. | The first chat restores only on the restart. The signed-out view has no previous draft/history; the new authorization starts empty; no common history or file migration. Verify actual OS keychain change notifications during renewal and between separate test windows. |

## Build for the host you actually use

Use an installed Rust toolchain and the host's linker, Python 3, Node and VS Code. Run the Rust and host tests in this checkout first. The package builder uses the locked Cargo graph; add `--offline` when the matching dependencies are already cached.

On **native Windows**, use a Developer PowerShell with the matching MSVC components. Choose the triplet that matches the Windows extension host, not a remote client:

~~~powershell
cargo test --locked --manifest-path rewrite/core/Cargo.toml
# Windows Intel/AMD x64; use aarch64-pc-windows-msvc on Windows ARM64.
py -3 rewrite/scripts/package.py --target x86_64-pc-windows-msvc
$pkg = (Resolve-Path "artifacts/rust-preview/sleepycode-rust-preview-0.17.0-win32-x64.vsix").Path
$base = Join-Path ([IO.Path]::GetTempPath()) ("sleepycode-qa-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path "$base/workspace" -Force | Out-Null
code --user-data-dir "$base/data" --extensions-dir "$base/ext" --install-extension "$pkg"
code --user-data-dir "$base/data" --extensions-dir "$base/ext" --new-window "$base/workspace"
~~~

The ARM64 package is named `…-win32-arm64.vsix`. On macOS/Linux use the analogous isolated launch in the [project README](../../README.md). On Linux, the C library matters: glibc and musl targets are different. SSH, WSL and mixed local/remote workspaces are not qualified in this milestone. File references, reviewed whole-file edits, and history tools deliberately require a trusted **local** workspace. No Windows runtime or 0.17 Linux desktop has been verified, and no Windows build is included.

Remaining legacy differences include additional providers/local models, cross-thread/legacy history search and migration, usage dashboard, non-chat tabs, worktrees, checkpoints, and autonomous tool workflows. See the [feature inventory](PARITY-ACCEPTANCE.md); treating a similarly named button as full parity would be misleading.

### 0.20: test trust and native approvals separately

A disposable trusted session with dialog choices scripted does not test Restricted Mode or an actual human's confirmation. On an idle Apple Silicon Mac with at least 8 GiB free, build the local Apple Silicon VSIX and checksum sidecar. Stage the trusted fixture with `python3 rewrite/qa/mac-agent/prepare.py <Mac-VSIX>`; stage a **separate fresh profile** using the same command with `--restricted`. Launch each supervised fixture individually, only with owner permission. The Restricted Mode scenario requires the **actual editor** to report untrusted and the signed-in fixture's foreground sidebar Send to be blocked, with no credential request, native read/list, tool dialog or model call. No credential or trust decision from the ordinary profile is used. Neither run was performed on a Mac for this Cloud checkpoint. For the 0.20 search and cache additions, also confirm locally with fictional files: no scan before **Preview locally**, exact literal snippets under the named folder, no share when a matching file or cache changes while review is open, and **Stop** without a model continuation. Test both the ordinary Agent tab and the fixed **Explore** / **Review** role choices.
