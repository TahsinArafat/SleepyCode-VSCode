# Guided Agent tools (0.20 development candidate)

SleepyCode Rust 0.20 can send structured tools to the same official SleepyAI
chat gateway used by Chat. A valid model request can be answered with a
correlated tool result; the model uses that result to continue and produce a
final answer. Choosing Agent is not permission for any particular local read
or disclosure. Chat remains the default. The model returned by the account's
chat catalog is runnable for your account, but the gateway does not advertise
a separate tool capability. A model that works in Chat may reject an Agent
request or return a response format the extension cannot use. Try a different
model or switch back to Chat; the extension does not retry a paid request by
itself. SleepyCode accepts one reviewed tool per response and refuses parallel
tool slots rather than selecting a call on your behalf.

| Tool | Exact scope |
| --- | --- |
| Read a workspace file | One saved, ordinary UTF-8 file under the workspace. Its directory chain and file identity are checked by the native reader before preview and again before sharing; an unavailable native reader refuses the read. No hidden, linked, dirty, obvious credential or binary files. The whole labeled output must fit 16 KiB. |
| List a workspace directory | One directory, no recursion, pinned by the native descriptor-based helper, without opening file contents. At most 96 entries examined and 32 eligible names shown. Hidden, linked, common build and credential-looking entries are filtered. |
| Search saved workspace text | One approved workspace-relative directory, with a displayed literal case-sensitive term (up to 128 UTF-8 bytes). A preview scan visits at most 384 directory entries total, 48 directories, 96 candidate files, 512 KiB of saved files and 8 descendant levels. Up to 32 excerpt rows and 16 KiB returned. A 2.5 second ceiling stops instead of sharing partial work on timeout. |
| Check cached file diagnostics | One approved saved UTF-8 file; only its existing editor cache. Local reading verifies saved file identity and coordinates; the diagnostic preview does not include the file contents. No document opens, checker, project-wide diagnostics or refresh. Up to 256 cached items examined, 32 formatted results, 16 KiB. Results may be stale. |

1. **Agent** and **Send** ask the selected model to answer this prompt, with
   these read-only tools available. Opening the sidebar or switching modes starts no
   tool, filesystem scan or inference.
2. **Preview locally** in the editor authorizes only the shown read, list,
   literal search or exact-file cache lookup. Inspect the exact bounded result
   and destination (official SleepyAI endpoint, account, model) before choosing
   **Share and continue**, which authorizes returning it to that model in this
   turn. Search does not rescan on Share. It rechecks previously consulted
   inputs and the bytes behind shown matches. Changed files or diagnostics
   cause the approved snapshot to be discarded, never replaced. Tool results
   remain context for the remaining rounds of that turn; there are a maximum
   of three calls and four total model rounds. Each model round can use quota.
3. **Skip tool** sends only a fixed refusal. Dismissing either review, pressing
   **Stop**, losing the sidebar or changing the session/workspace invalidates
   that turn, aborts additional rounds and removes the local preview. Data
   already shared cannot be recalled. An invalid, duplicate or parallel tool
   request cannot authorize a local action and is not automatically retried.
4. Tool arguments and raw results are neither stored as conversation entries
   nor sent to the sidebar. Only an actual final model reply is committed.
   It can quote shared data; visible answers are subject to the ordinary
   local history policy. The credential filter is conservative, not a
   promise to recognize every secret. Do not share sensitive content.

Only one trusted local folder is supported in this candidate. Remote/multi-root
workspaces and shell, browser, write, delete, global search or indexing, MCP, background
agents, automatic edits and nesting are not covered by this checkpoint.
The separate file proposal flow still requires a fresh native diff and
explicit approval, with Undo for the editor change. A tool read or share can
never mint that edit permission.

## Verification and remaining gates

* Rust offline tests exercise real loopback HTTP with fragmented structured
  SSE calls, matching assistant/tool messages in the next request, ordinary
  text completion, malformed/unknown/parallel/repeated/cap failures, and a
  descriptor-based path guard that refuses links and a wrong inode.
* Host integration executes the actual Rust session and local-list worker on
  generated files with real scoped storage, testing native review contracts
  via fake editor/account/upstream callbacks. Opening the sidebar remains
  bounded, and passing a fake result into the editor is not proof that an
  entitled production model supports the tool protocol.
* An actual installed VSCodium test must use a disposable profile/workspace
  and a synthetic account/provider. No release is a drop-in replacement
  before testing and documenting the remaining old-extension capabilities.
  This checkpoint tests the native Linux x64 GNU helper on Debian 13; it does not qualify a Linux GUI, Windows, Alpine or Linux ARM. The Apple Silicon reader is separately type-checked and still needs a native 0.20 build/replay.
