# Supervised Plan, Explore and Review workflows (0.20 candidate)

Use one trusted local folder, sign in, choose a tool-capable model, and enable **Agent**. These are one-turn supervised workflows, not background child processes.

**Workflow…** opens one native choice and then an explicit, separate task
input. It does not send the current sidebar draft, editor selection,
workspace attachments, or chat history. The current checkout covers:
- **Plan**: a single model turn with no tools.
- **Explore**: individually reviewed one-file Read, nonrecursive List, and bounded literal Search under one shown workspace directory.
- **Review**: individually reviewed one-file Read and cached diagnostics for one exact saved file.

A fixed role ceiling is applied twice: before the existing host tool review,
and in the native transport's advertised definitions and returned call
validation. Each local operation still needs explicit local preview and
separate approval of the exact material headed to SleepyAI. The existing turn
limits apply. The same signed-in model is used; no fallback model is selected.
A finished result is shown in a temporary read-only editor, not mixed into
parent chat or put in a subsequent model prompt. The sidebar trace carries
only fixed role, phase and bounded step labels. One Stop aborts the child
without erasing the unsent chat draft. Changing account, model, thread,
workspace or view invalidates pending state, receipts and the local result.

**Verification:** Linux x64 native Rust transport tests and host simulations cover role ceilings, the separate task, Stop, and late-result rejection. Browser fixtures exercise the production webview. Synthetic accounts and local file fixtures do not establish that your provider supports tool calls or that the current build works in a native Mac or Windows editor. No production account was used.

**Not enabled:** unrestricted search, starting language checkers, model-issued write proposals,
shell, unreviewed workspace reads or edits, and background/nested agents.
The separately tested edit handoff remains isolated and unadvertised pending
a typed Rust proposal route, a distinct edit-specific authorization, and
real-editor approval/Undo tests. The existing manually requested reviewed
edit feature has not been replaced or weakened.
