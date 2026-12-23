# Reviewed edits: acceptance check

From the rewrite checkout, use Node 22+ and the matching native 0.15 sidecar.
The default is the development release build. Set SLEEPYCODE_TEST_BINARY to
the extracted preview's sleepycore (sleepycore.exe on Windows) to verify that
exact binary.

    cargo build --offline --locked --release --manifest-path rewrite/core/Cargo.toml
    node --max-old-space-size=64 --test \
      rewrite/qa/file-edits-journey.cjs \
      rewrite/qa/attachments-journey.cjs \
      rewrite/qa/account-journey.cjs

The edit suite exercises the **production controller, file guard, proposal
manager, diff provider, native Rust session and named-thread storage**. It
supplies fake VS Code APIs and an isolated account plus fake inference replies.
Only temporary synthetic text files are read. No real picker, Monaco editor,
model, account, application installation or editor settings are used.

## Verified behavior

* **Separate permission to ask for proposals.** Ordinary reviewed attachments
  stay read-only even if the model emits valid-looking edit JSON. Edit mode
  requires a new native file choice and a preview with the right SleepyAI
  endpoint, identity, model, file content and intent. Approving this preview
  neither contacts the model nor changes a file. A separate Send with the
  current scoped review ID asks for proposals; a missing, old or cancelled
  approval cannot silently become an edit request.
* **Alternatives are private until compared.** The Rust session accepts only
  the proposed files by their approved indexes. It rejects an unapproved index
  and hands the editor safe proposal metadata. Valid and invalid structured
  replies do not expose draft replacement JSON in streamed sidebar messages or
  saved chat. Local and named-thread history store a short summary, not the
  proposed code or reviewed files. A later model request does not replay that
  file data. Ordinary plain model replies can still contain code or quotes as
  text; they are not editing instructions.
* **One file, one decision.** A two-file reply opens a native chooser and the
  exact original/proposed diff for just the selected target. The first prompt
  allows reading the diff before entering the final Apply/Discard confirmation.
  The test saw zero writes before the final decision. Applying calls one full
  replacement on the selected active buffer with both undo stops; discarding
  the other file leaves it unchanged. Two separate proposals are not a bulk
  operation, and the old review button cannot authorize the remaining file.
  No explicit save, write to disk, terminal or workspace-wide edit happens.
* **Stale confirmations fail safely.** Changed source on disk, a dirty editor,
  lost workspace trust, changed account/model, sign-out, hidden sidebar,
  backgrounded target editor, stale ID and wrong thread cannot cause the
  proposed replacement to run. Auto Save on for the target, or for a currently
  active dirty buffer that switching focus could save, blocks the diff-review
  write path without changing any settings.
* **No old regression.** The standalone read-only attachment and account
  journey suites cover their previous flows against the same sidecar.

## Limits

The fixture verifies the calls, consent order and actual Rust state, not what
VS Code renders or how the machine runs during a normal session. Undo is a
simulated single-buffer step that verifies the two requested editor undo
boundaries; real VS Code Undo, window focus/fanout, autosave behavior and
end-to-end account/model responses still require a real user test. No messages
are sent to SleepyAI, and no files outside the temporary workspace are changed.
