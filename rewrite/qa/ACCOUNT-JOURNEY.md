**0.17 correction:** saved history is no longer shown after sign-out. The current fixture verifies the actual presentation is emptied, a stale prior-presentation send is ignored, and reconnect with the same saved private grant works. A new browser sign-in starts fresh. See [private history QA](PRIVATE-HISTORY-JOURNEY.md). Previous-milestone statements about signed-out reading below describe older behavior.

# SleepyAI account journey: release verification

From the rewrite checkout, run with Node 22+ and the matching platform's native
release sidecar. The command uses the normal development build by default;
set SLEEPYCODE_TEST_BINARY to the extracted package's sleepycore (or
sleepycore.exe on Windows) to check that exact binary.

    cargo build --offline --locked --release --manifest-path rewrite/core/Cargo.toml
    node --max-old-space-size=64 --test rewrite/qa/account-journey.cjs

The test drives the **actual sidebar script**, extension controller, Account
manager, JavaScript account bridge and native Rust chat state process. Instead
of VS Code or a browser, it uses a tiny in-memory DOM and fake VS Code APIs.
Instead of a service account or paid model, it uses synthetic account frames
on a fake child, a controlled polling clock and a fake inference response.
A temporary directory is created only for the synthetic chat and removed on
exit. SecretStorage and both VS Code mementos are in memory. The harness fails
if the production account launcher, direct fetch, or client-side persistent
state is used.

## What passes in the synthetic journey

1. Pristine ready keeps the sign-in screen usable with no SecretStorage reads,
   browser, account requests, chat worker or model calls. A stale Send event is
   rejected even at the host boundary.
2. Explicit Sign in constructs the exact official SleepyAI approval URL; the
   human verification code is visible while waiting, and reopening uses the
   same page rather than issuing another grant. Cancellation aborts polling,
   hides the code and discards a deliberately late success.
3. A pending grant stops at its local deadline, without another poll, saving a
   session or opening another page.
4. Approval stores the session only in mocked SecretStorage. Choosing from the
   entitled chat models does not start inference. Attach, type and untrusted
   Send do not send code or a bearer token. Losing access to that model blocks
   inference, deselects it and keeps the draft. An explicit reselect and trusted
   Send makes one fake model call containing the selected model, access token,
   prompt and chosen source, not the refresh token or approval code. The child
   turns the fake answer into the normal chat history. A new controller restores
   that account/browser-free without inference. Explicit Refresh account after
   expiry rotates the token while preserving the identity and selected model.
   Sign out removes the saved account for this extension only; the existing
   local transcript stays readable and the composer closes.

Credentials, private device identifiers and attached source are checked against
the sidebar payloads, dialogs, regular persisted state and synthetic transcript.
The single public human code may only appear in the pending state and official
approval URL. Raw access and refresh tokens are never printed.

## Cross-language normalization

Run Cargo's test-only serializer fixture and save its single normalized JSON
record (all fields intentionally fictional). The main suite can then use the
exact emitted frames rather than its equivalent known fixture values:

    cargo test --offline --locked --manifest-path rewrite/core/Cargo.toml \
      account::tests::normalized_account_ui_fixture -- --exact --nocapture \
      | sed -n 's/^SLEEPYCODE_ACCOUNT_WIRE_FIXTURE=//p' > /path/to/temporary/account-fixture.json

    SLEEPYCODE_ACCOUNT_WIRE_FIXTURE=/path/to/temporary/account-fixture.json \
      node --max-old-space-size=64 --test rewrite/qa/account-journey.cjs

The test rejects any alternate data instead of interpreting a real token file.
This fixture seam is under QA and is not an extension setting.

## Still unverified by this test

This is not a real VS Code/webview session, actual browser approval, SleepyAI
account or entitlement/billing check, end-to-end network visit, or measurement
of GUI startup/RAM. A user-facing release should label the difference. Do not
test here with a real profile, workspace contents, provider key or service login.
