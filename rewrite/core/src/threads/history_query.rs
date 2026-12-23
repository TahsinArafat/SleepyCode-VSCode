//! On-demand, revision-pinned reads of a single named thread. No index, scan
//! at startup, steady worker, or writes to the conversation store.
use super::{
    entry_cost, store::Store, Entry, Pair, Result, Role, Thread, ViewEntry, MAX_NUMBER,
    PROMPT_BYTES, REPLY_BYTES, SEQ_OVERHEAD, WINDOW_BYTES,
};
use serde::Serialize;
use serde_json::{json, Value};

pub(super) const MAX_QUERY_BYTES: usize = 128;
const MAX_HITS: usize = 8;
const EXCERPT_BYTES: usize = 256;
const MAX_EXAMINED: usize = 64;
const SCAN_TEXT_BYTES: usize = 256 * 1024;
const MAX_PAIR_TEXT: usize = PROMPT_BYTES + REPLY_BYTES;
const EXPORT_ENTRIES: usize = 16;
// Old saved messages may nearly fill the normal 64 KiB page on their own.
// Full thread metadata still fits with such a record as a single entry.
const EXPORT_HARD_BYTES: usize = 72 * 1024;

fn pinned(disk: &Store, id: u64, revision: u64) -> Result<&Thread> {
    let t = disk.thread(id)?;
    t.check_revision(revision)?;
    Ok(t)
}

fn current_seq(t: &Thread, seq: u64) -> Result<u64> {
    if (t.first..t.next()).contains(&seq) {
        Ok(seq)
    } else {
        Err("invalid_cursor")
    }
}

fn pair_seq(seq: u64) -> u64 {
    seq - u64::from(seq.is_multiple_of(2))
}

pub(super) fn check(disk: &Store, id: u64, revision: u64) -> Result<Value> {
    let t = pinned(disk, id, revision)?;
    Ok(json!({"ok":true,"thread":t.meta()}))
}

pub(super) fn entry(disk: &Store, id: u64, revision: u64, seq: u64) -> Result<Value> {
    let t = pinned(disk, id, revision)?;
    let seq = current_seq(t, seq)?;
    let pair = disk.pair(id, pair_seq(seq))?;
    let (role, text) = if seq.is_multiple_of(2) {
        (Role::Assistant, pair.assistant)
    } else {
        (Role::User, pair.user)
    };
    Ok(json!({"ok":true,"thread":t.meta(),"entry":{"seq":seq,"role":role,"text":text}}))
}

// Map a scalar into its locale-independent caseless form using standard
// Unicode casing tables. Keep dotless i distinct, fold capital sharp s to
// "ss", and retain Unicode's uppercase fold for Cherokee. No normalization.
fn fold_char(ch: char, mut emit: impl FnMut(char)) {
    match ch {
        '\u{0131}' => emit(ch),
        '\u{1e9e}' => {
            emit('s');
            emit('s');
        }
        '\u{13a0}'..='\u{13ff}' | '\u{ab70}'..='\u{abbf}' => {
            ch.to_uppercase().for_each(emit);
        }
        _ => ch
            .to_uppercase()
            .flat_map(char::to_lowercase)
            .for_each(emit),
    }
}

fn folded(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    let mut result = String::with_capacity(text.len());
    for ch in text.chars() {
        fold_char(ch, |c| result.push(c));
    }
    result
}

fn match_start(text: &str, query: &str) -> Option<usize> {
    if text.is_ascii() {
        return text.to_ascii_lowercase().find(query);
    }
    let hit = folded(text).find(query)?;
    // A fold can expand one character (for example, sharp s becomes "ss").
    // Recover its original byte boundary without a per-character index array.
    let mut folded_offset = 0;
    for (original_offset, ch) in text.char_indices() {
        fold_char(ch, |c| folded_offset += c.len_utf8());
        if hit < folded_offset {
            return Some(original_offset);
        }
    }
    None
}

fn excerpt(text: &str, hit: usize) -> &str {
    let mut start = hit.saturating_sub(EXCERPT_BYTES / 4);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    let mut end = (start + EXCERPT_BYTES).min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    // Return original, inert text only. The host decides how to display it.
    &text[start..end]
}

#[derive(Serialize)]
struct Hit {
    seq: u64,
    role: Role,
    excerpt: String,
}
struct SearchPage {
    hits: Vec<Hit>,
    before: Option<u64>,
    examined: usize,
}

fn search_page(
    t: &Thread,
    query: &str,
    before: Option<u64>,
    mut read_pair: impl FnMut(u64) -> Result<Pair>,
) -> Result<SearchPage> {
    if query.is_empty() || query.len() > MAX_QUERY_BYTES {
        return Err("invalid_query");
    }
    let query = folded(query);
    let mut cursor = before
        .map(|n| current_seq(t, n))
        .transpose()?
        .unwrap_or(t.next());
    let mut hits = Vec::new();
    let mut examined = 0;
    let mut loaded = 0;
    'scan: while cursor > t.first && SCAN_TEXT_BYTES - loaded >= MAX_PAIR_TEXT {
        let newest = cursor - 1;
        let base = pair_seq(newest);
        // Reserve the largest admissible pair *before* opening the file. Both
        // texts count against the work budget even if a cursor skips one.
        let pair = read_pair(base)?;
        let bytes = pair.bytes() as usize;
        if bytes > MAX_PAIR_TEXT {
            return Err("damaged");
        }
        loaded += bytes;
        for seq in (base..=newest).rev() {
            let (role, text) = if seq.is_multiple_of(2) {
                (Role::Assistant, pair.assistant.as_str())
            } else {
                (Role::User, pair.user.as_str())
            };
            cursor = seq;
            examined += 1;
            if let Some(start) = match_start(text, &query) {
                hits.push(Hit {
                    seq,
                    role,
                    excerpt: excerpt(text, start).to_owned(),
                });
            }
            if examined == MAX_EXAMINED || hits.len() == MAX_HITS {
                break 'scan;
            }
        }
    }
    Ok(SearchPage {
        hits,
        before: (cursor > t.first).then_some(cursor),
        examined,
    })
}

pub(super) fn search(
    disk: &Store,
    id: u64,
    revision: u64,
    query: &str,
    before: Option<u64>,
) -> Result<Value> {
    let t = pinned(disk, id, revision)?;
    let page = search_page(t, query, before, |seq| disk.pair(id, seq))?;
    Ok(
        json!({"ok":true,"thread":t.meta(),"hits":page.hits,"before":page.before,"examined":page.examined}),
    )
}

fn export(
    t: &Thread,
    after: Option<u64>,
    mut read_pair: impl FnMut(u64) -> Result<Pair>,
) -> Result<Value> {
    let mut next = after
        .map(|n| current_seq(t, n))
        .transpose()?
        .map_or(t.first, |n| n + 1);
    let until = t.next();
    let meta = t.meta();
    // Charge the complete JSONL frame, including newline, full escaped thread
    // metadata and the largest possible cursor, before admitting entries.
    let envelope = json!({"ok":true,"thread":meta,"entries":[],"after":MAX_NUMBER});
    let mut bytes = serde_json::to_vec(&envelope).map_err(|_| "damaged")?.len() + 1;
    let mut entries = Vec::new();
    'page: while next < until {
        let base = pair_seq(next);
        let pair = read_pair(base)?;
        for (seq, role, text) in [
            (base, Role::User, pair.user),
            (base + 1, Role::Assistant, pair.assistant),
        ] {
            if seq < next {
                continue;
            }
            let size = bytes + entry_cost(role.clone(), &text) + SEQ_OVERHEAD;
            if size > WINDOW_BYTES && !entries.is_empty() {
                break 'page;
            }
            if size > EXPORT_HARD_BYTES {
                // A valid saved record must fit as one complete singleton.
                return Err("damaged");
            }
            entries.push(ViewEntry {
                seq: Some(seq),
                entry: Entry { role, text },
            });
            bytes = size;
            next = seq + 1;
            if bytes > WINDOW_BYTES || entries.len() == EXPORT_ENTRIES {
                break 'page;
            }
        }
    }
    let after = (next < until).then_some(next - 1);
    Ok(json!({"ok":true,"thread":meta,"entries":entries,"after":after}))
}

pub(super) fn export_page(
    disk: &Store,
    id: u64,
    revision: u64,
    after: Option<u64>,
) -> Result<Value> {
    let t = pinned(disk, id, revision)?;
    export(t, after, |seq| disk.pair(id, seq))
}

#[cfg(test)]
mod tests;
