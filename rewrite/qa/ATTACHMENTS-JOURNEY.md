# Reviewed workspace files: release verification

From the rewrite checkout, run with Node 22+ and the matching native 0.14
sidecar. The default is the development release binary; set
SLEEPYCODE_TEST_BINARY to the extracted package's sleepycore
(or sleepycore.exe on Windows) to test that exact binary.

    cargo build --offline --locked --release --manifest-path rewrite/core/Cargo.toml
    node --max-old-space-size=64 --test \
      rewrite/qa/attachments-journey.cjs rewrite/qa/account-journey.cjs

The new suite drives the **production extension controller, file guard, native
review document provider and Rust chat process**. It supplies synthetic VS Code
callbacks and an isolated, already signed-in account. It never opens a real
editor or browser. The synthetic workspace, blocked paths, link and local
history are created in a temporary directory and removed afterwards. Only
simulated account/model responses are used; no actual account, secret, purchase
or external request is involved.

## What the automated journey checks

* **Explicit file choice.** Nothing in the synthetic workspace is scanned or
  read on sidebar startup or while the native picker is waiting. The picker,
  not the sidebar's message payload, chooses the files. A pending picker from a
  hidden sidebar cannot read a later response.
* **Read-only review and separate Send.** The approval follows a native
  plaintext preview that names the exact SleepyAI endpoint, signed-in account,
  model and selected relative paths and shows the exact bytes, including
  Unicode. A pending or completed review makes no model request and reads no
  provider credential. Only the separate, explicit Send carrying the current
  review ID may include the files. The dedicated review closes without closing
  an unrelated editor tab.
* **Stale and disallowed selections.** Trust and selected account/model are
  required. Cancellation, a stale thread or stale/missing ID, changed account
  or model, sign-out, lost trust, changed or dirty files, hidden, linked or
  outside paths, an obvious fake credential, more than three files, and a
  combined framed payload over 16 KiB are rejected. The final pre-send check
  rejects changes made while simulated credential retrieval was pending,
  without a fake completion or a visible/saved provisional turn. A local thread
  switch or sidebar disposal drops staged data. Replacing approvals rotates the
  ID; removal does not open the picker or send anything.
* **One-shot context.** The sidebar receives only the review ID, relative
  labels, count and framed byte total. The exact file frame reaches the model
  once. It appears neither in the local transcript nor automatically in later
  requests. A fenced answer is not an edit proposal in the Rust core. This
  boundary does not redact the normal conversation if a user or model quotes
  file contents in chat.
* **Sign-in regression.** Run the original account journey in the same suite;
  it still uses fake device approval and model transport. It does not verify
  real SleepyAI availability, pricing, access or billing.

## Scope

The test checks the actual host wiring, virtual preview contents and Rust
session using editor API doubles. It does not validate a real VS Code picker or
screen reader, a real account or a model's behavior, or startup/RAM and
operating-system coverage. The fake secret is a regression case for the
credential heuristic, not proof that a scan catches every secret. Read the
preview before approving. On platforms with restricted symlink creation, use a
disposable test environment that permits the suite's one synthetic link; do not
change system permissions for a normal user.
