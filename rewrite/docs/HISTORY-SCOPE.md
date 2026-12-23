# Local history and sign-in

**Export any named conversation you want to keep before signing out.** Signing back in opens a new, empty history scope, even if you use the same SleepyAI account.

## What happens to my history?

| What you do | What the extension shows |
| --- | --- |
| Reopen the sidebar or restart VS Code in the same workspace and profile, with the same saved sign-in | The history for that sign-in is still available. |
| Keep using the saved sign-in while its access token is renewed | The same local history. Token renewal is not a new sign-in. |
| Sign out of the extension | This sign-in’s history is no longer available in the extension. Signing out is not a disk erase and does not sign you out of the website. |
| Complete a new browser sign-in, including with the same email | A new, empty history scope. The extension does not reopen a previous scope based on your email, name, or plan. |

It’s the saved sign-in, not a stable account identifier, that determines which workspace chat, named conversations, and optional archive the extension can open. If you lose that saved sign-in and need to authenticate again, there is no account-based recovery in this preview. History does not follow you to another workspace or VS Code profile.

## Save a copy before signing out

1. While still signed in, open the saved named conversation.
2. Choose **Export a local transcript…**, choose a new file ending in **.jsonl** in the current trusted local workspace, then confirm **Export local transcript**.
3. Keep the copy somewhere appropriate for private text. Repeat for each conversation you want to keep.

The export is a plain-text copy, not a restore or import feature. It can contain what you wrote and what SleepyAI replied, including private code. The extension does not upload, commit, or overwrite the copy; a sync tool, backup, or Git operation you use can still copy it. Search and export are local actions. When you explicitly choose **Send**, the normal SleepyAI request can include context from the current conversation.

## Upgrading from an older preview

History saved before sign-in separation is left in place. This preview does not read, merge, or send that unscoped history, or automatically attach it to your current sign-in. If you are still using an older preview and need its saved named conversations, export them there before upgrading.

An older saved sign-in may still work for temporary chat, held in memory only. To start saving private history in this preview, save a copy of any temporary text you want, then sign out of the extension and complete a fresh browser sign-in. The new scope starts empty. Separately opening an old export in the read-only viewer does not restore that chat or send its contents.

## What this protects

A new sign-in cannot browse or reuse another sign-in’s history through this extension. This is separation inside SleepyCode, not encryption of chat files. People and programs with access to your files or backups may still be able to read those copies. Local sign-out does not delete files or exported copies.

See the [SleepyCode README](../../README.md) for account and transcript controls.
