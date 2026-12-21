# SleepyCode startup and memory checks

These checks use synthetic conversations only. They do not open your editor, install the extension, inspect real conversations or launch a model. Use a **fresh Node process for each run**; the V8 module cache would invalidate startup measurements in a shared process. Scripts need Node 22.18+ with TypeScript type stripping for the legacy projection; the host probe needs Node’s stable permission model. Build the native release binary using the rewrite build instructions first.

From the rewrite checkout, substitute the actual paths:

```sh
OLD='/path/to/SleepyCode-0.11.1'
CORE='./rewrite/core/target/release/sleepycore' # use the .exe on Windows
node --max-old-space-size=64 rewrite/qa/compare-open.mjs legacy "$OLD"
node --max-old-space-size=64 rewrite/qa/compare-open.mjs native "$CORE"
node --max-old-space-size=64 rewrite/qa/host-native.cjs "$CORE"

node --permission --no-warnings --max-old-space-size=96 \
  --allow-fs-read=./rewrite/qa --allow-fs-read="$OLD/dist/extension.js" \
  --allow-fs-read="$OLD/package.json" rewrite/qa/host-probe.cjs legacy "$OLD/dist/extension.js"

node --permission --no-warnings --max-old-space-size=96 \
  --allow-fs-read=./rewrite --allow-fs-read=./package.json \
  rewrite/qa/host-probe.cjs rust ./rewrite/host/extension.cjs
```

* **Legacy opening message.** For 32, 256 and 1,024 alternating user/assistant items with exactly 4,096 ASCII text bytes each, call the real 0.11.1 adapter, then count its initial state serialized as JSON. Count the virtualized initial viewport independently. Timing includes the test’s JSON size measurement, not VS Code IPC or first paint. Fixture strings intentionally repeat; do not use heap deltas from this fixture to estimate user text memory.
* **Native state message.** Stream the same sequence into a real `sleepycore serve` child, one request/response at a time, including real begin/finish calls. At each checkpoint, request state and check entry count, encoded byte budget, omitted count, last reply and cancel/late-finish behavior. The reported reply size includes the JSONL envelope. This measures IPC and the recent window, **not** UI paint, provider streaming, or total VS Code RAM. A comparison between the two message sizes is not proof of a percentage reduction in process memory.
* **Mixed integration.** The actual controller, bridge, disk store, and Rust worker process run together against a synthetic VS Code API and a deliberately delayed fake model. The test creates a private temporary directory and removes it in a finally block. It checks live reopen, cancellation, stale completion, lightweight streaming (coalesced bursts do not send transcript entries), refusing a stale edit, restore after reopen, and waits ~30 seconds for the real idle worker to exit. No real credentials or external requests.
* **Memory.** Native RSS is sampled for the single child PID only, when the platform permits. It is **not** an all-time peak. The published JS host startup probe has a different scope: fresh Node, actual extension module and activation callback, a small synthetic VS Code API surface and an empty profile. Compare old and new **host probes to each other**, not either one to the native worker’s RSS. No secrets, workspace contents, model tokens or real logs are involved. Do not add a filesystem-write or child-process grant to the host probe.
* **Limits.** None of this attributes a specific user's Activity Monitor total to one extension or proves macOS, Linux and Windows GUI stability. Do not label a bounded recent window as complete history paging or count a mock-host run as a VS Code GUI session. Use a disposable editor profile for any later end-to-end test; never reproduce a 10–20 GB failure deliberately on a working machine.

## Named local threads

From this worktree, run the exact sidecar extracted from the matching-platform named-thread preview VSIX (use \`sleepycore.exe\` on Windows):

\`\`\`sh
node --max-old-space-size=64 rewrite/qa/named-threads.cjs /path/to/extracted/sidecar/sleepycore
\`\`\`

The fixture seeds 512 synthetic completed pairs (4 MiB of plain text), verifies metadata-only selection, independent byte/count windows, traverses all older pages, races two native writers against one revision, and fills the 128 named slots without touching other histories. Clear must invalidate old pages without reusing record sequences. Each command is a real fresh sidecar process. This does not install or run VS Code, use a provider, or touch an existing storage folder. Its elapsed time includes process launch, local storage, response projection, and the fixture assertions, so it is not a typing-latency measurement.
