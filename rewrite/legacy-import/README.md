# Read old SleepyCode conversations without importing them

1. In the **old** SleepyCode 0.11.1 sidebar, select the conversation, open **More → Export Conversation**, and save a Markdown (`.md`) file somewhere private. You do not need to export anything to use a new chat.
2. In a **local desktop** VS Code window with the rewrite, choose **SleepyCode Rust: Preview Legacy Conversation** in the Command Palette. Pick one export and confirm **Open read-only preview**.
3. A plain-text tab displays the export exactly as text (with normalized line endings). Close the tab to release the preview. The original is unchanged.

This is a **viewer, not a migration tool**. Nothing is added to model context, chat history or a new thread; no attachments, links, tool actions, settings or credentials are restored or fetched. A 0.11.1 export is human-readable Markdown: role headings can also appear inside message text, and internal IDs, actual attachments, undo and edit snapshots are not exported. Therefore we deliberately do not reconstruct roles or replay tools. The extension does not search VS Code user profiles or automatically load legacy data.

The viewer accepts one nonempty UTF-8 Markdown transcript of at most **128 KiB**. For a larger file, open the original as plain text rather than silently loading only part. Remote windows, virtual selections, symlinks and non-regular files are not followed. Close the current preview before opening another one. The preview has no Markdown renderer and uses a dedicated read-only document scheme instead of creating an editable untitled file. Review the content yourself before you share an export: it can contain personal text, reasoning summaries, paths, and attachment names.

Developer checks use synthetic files only: `node --test rewrite/legacy-import/test.cjs`. Packaged desktop smoke and keyboard/assistive-technology tests are separate from these unit results.
