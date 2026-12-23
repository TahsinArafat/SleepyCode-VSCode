# Private history: release verification

From the rewrite checkout, use Node 22+ and the matching native 0.17 sidecar.
The default is the development release binary. Set SLEEPYCODE_TEST_BINARY to
the matching VSIX's extracted sleepycore (sleepycore.exe on Windows) to test
that exact package binary.

    cargo build --offline --locked --release --manifest-path rewrite/core/Cargo.toml
    node --max-old-space-size=64 --test \
      rewrite/qa/private-history-journey.cjs rewrite/qa/history-journey.cjs

The test drives the **production extension controller, private-space routing,
workspace store, native Rust chat and named-history processes, and
revision-pinned search/export**. It uses two deliberately identically labeled
mock accounts, a mock editor, fake model responses, and a disposable local
workspace. Normal VS Code settings, accounts, profile files and history are not
opened. The stored sign-in namespaces are supplied by the test. Real OAuth,
token rotation, account behavior and credential storage are separate tests.

## What the synthetic journey checks

* **Nothing private opens when signed out.** Synthetic shared-format recent
  history, an old named thread and marker, an old archive, and a dormant
  private namespace exist on disk. Signed-out startup and manual history
  actions start no old or scoped filesystem/native reads and do not read the
  active marker. Those files remain untouched; choosing a private sign-in does
  not automatically migrate them.
* **A remembered sign-in resumes only its own records.** The same synthetic
  durable namespace in a new controller reads both its recent window and its
  saved named thread. Its explicit search and local JSONL export include that
  thread only. This requires a current private scope, not a matching account
  label. A later sign-in with the identical human-readable label and even a
  colliding native thread number sees none of the previous history.
* **Change identity without mixing data.** First signed-out and new-account
  states contain none of the old text, draft, partial response, selection, or
  edit offer. An old read-only preview is emptied. The renderer sends its
  current presentation ID and generation; untagged actions and stale IDs or
  supplied generations do not authorize Send, drafts or edits in the new scope.
  The new synthetic model prompt and export have no previous-account text.
  Internal namespace IDs, profile paths and tokens never enter renderer state.
* **Late asynchronous work stays in its starting scope or is discarded.**
  The harness pauses genuine recent-file reads, native named loads and search
  results, and an old scoped write. It also delays one fake model stream and
  its final result. A scope change prevents those results from reopening,
  populating or writing through the new account's UI or storage. Native model
  context for the new scope does not inherit them.
* **Session Only is temporary.** A signed-in mock without a durable namespace
  can complete synthetic chat in memory. It does not read or write a vault or
  active marker, cannot open saved history, and loses that window on restart.

The adjusted search/export suite still checks the 8-hit/64-record page limits,
manual older navigation, exclusive new-file publication, and refusal after
cancellation or a thread/workspace change. It intentionally no longer expects
saved history to be visible signed out.

## Limits

This is **per remembered sign-in, per local workspace**, not an online history
synchronization or an encryption boundary. A new authorization may get a new
namespace even if the service account is the same. Signing out hides access in
the extension; it does not erase existing data or encrypt a previously exported
plaintext JSONL. If a repository or sync tool watches your export destination,
it may publish a copy independently. No OS-level access isolation, real sign-in,
real VS Code window, billing behavior or GUI performance is asserted here.
