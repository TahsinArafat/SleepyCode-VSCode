# Local history search and export: acceptance check

From the rewrite checkout, use Node 22+ and the matching native 0.17 sidecar.
The default is the development release build. Set SLEEPYCODE_TEST_BINARY to
the extracted matching VSIX's sleepycore (sleepycore.exe on Windows) to test
that exact binary.

    cargo build --offline --locked --release --manifest-path rewrite/core/Cargo.toml
    node --max-old-space-size=64 --test \
      rewrite/qa/history-journey.cjs \
      rewrite/qa/file-edits-journey.cjs \
      rewrite/qa/attachments-journey.cjs \
      rewrite/qa/account-journey.cjs

This suite runs the **production controller, JS history adapters, Rust thread
worker, actual native store and actual JSONL file publication**. It uses fake
VS Code dialogs, progress control and a virtual plaintext document API, with
synthetic conversations only. The fixture workspaces, data and export files
are temporary. Browser, account credentials and models are disabled. For one
prompt-boundary check, the test directly restores the current chat in the
local Rust chat process and inspects its synthetic input projection; it never
runs Send or calls a provider.

## What the synthetic journey verifies

* **On demand, one named thread.** The ordinary sidebar starts no search,
  indexing, or export. Switching to a named thread restores only its normal
  recent chat window. From that thread, choose Search messages or Export a local
  transcript. Workspace chat, a stale thread ID, and an untrusted workspace do
  not start a search or export. Both operations require a current remembered
  sign-in with a private local namespace. Signed-out and Session Only chat
  cannot open any saved history.
* **Literal search with explicit older pages.** The fixture has 104 messages
  and two distinct threads with the same display name. Bengali, emoji and
  punctuation match literal text, not regex. The first 64 scanned messages
  have no hit; older messages are searched only after selecting the older-page
  action. Each page returns at most eight hits and examines at most 64
  records. Hit excerpts are at most 256 UTF-8 bytes. Only choosing a hit
  retrieves the full message. It opens as read-only, virtual plaintext, and
  closing the virtual document empties its provider. A closed or cancelled
  search cannot use a late choice to read more. Older hit text and queries are
  not added to the ordinary sidebar or replayed as model inputs.
* **Export to a new file.** Save As and a second affirmative consent are
  separate. The consent identifies the thread, revision and chosen local
  path, and warns that the export is plaintext. Opening the dialogs without
  approving does not read the exported pages or write a destination. The
  exporter pages through the pinned revision and writes UTF-8 JSON Lines:
  one metadata record and one ordered record for every saved message. It
  preserves text and does not mix a same-name thread, add private store paths,
  or automatically open the file. It neither overwrites an existing target
  nor exports outside the selected trusted workspace. Cancellation, revoked
  scope and a conflicting new thread revision leave no final or staged file
  in the tested pre-publication cases.
* **A different sign-in cannot browse this namespace.** The test reopened the
  same workspace with an identically labeled but separate mock sign-in. The
  previous thread and its records were not opened. This is in-app scoping,
  not filesystem encryption. A JSONL file you explicitly export is unencrypted
  and outside the account gate. A backup, Git or sync tool may share it outside
  the extension; choose an appropriate private folder.

## Limits

This test verifies the real native store and filesystem output under the
fixture, not a real VS Code window, screen reader, or cloud account. The
per-page and frame limits are checked under a capped Node heap, not a measurement
of native history, editor RAM, startup time, or cross-platform GUI support.
No normal workspace, user history, device browser, or network is used.
