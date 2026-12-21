# What still needs a real editor

This is a **local developer candidate**, not a published or fully equivalent replacement for SleepyCode 0.11.1. Use a disposable workspace and a separate VS Code user-data directory **and** extensions directory. Do not import a normal profile or use private source code for these checks.

## Choose what to test

| Gate | What to do in a real editor | What would count as passing |
|---|---|---|
| Startup and memory | Record VS Code's Process Explorer in an empty disposable workspace before and after opening the signed-out SleepyCode sidebar. Repeat with generated local history and after closing and reopening the sidebar. Separate the extension host, renderer and native child in the report. | The editor remains responsive, opening the signed-out view does not launch a model request, history growth does not produce unbounded renderer growth, and the idle child exits when expected. Source-level bounds and synthetic RSS numbers do **not** establish the cause or removal of the reported 10–20 GB peak. Don't deliberately stress your normal working session. |
| Genuine SleepyAI account | If you choose to give this preview a device slot, use an appropriate test account. Choose **Sign in with SleepyAI**; match the displayed code on the official website before approving. Select an entitled model; close and reopen. Separately decide whether you want to make **one** tiny model request; it can use quota. | The browser receives the short user code, never an API key from the sidebar. The returned account offers only its runnable models. A reconnect works; local sign-out doesn't claim to revoke website sessions. A fixture approval is not a live sign-in. |
| Real edit, discard and Undo | Use two saved throwaway files, with Auto Save off. **Files…** is read-only. In a separate request choose **Request edits to files…**, approve the context, then decide whether to Send. Inspect a per-file native diff, apply only one file, discard the other, then Undo in the modified editor. Edit the source before accepting a later proposal. | No write on staging, Send or merely opening a diff. The selected target alone changes, the extension does not save it, native Undo restores it, and a stale proposal cannot write. A real model is optional and may not produce the structured response; automated tests use fictional replies. |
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
