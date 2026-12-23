//! Opt-in native named conversations. These operations are never part of serve
//! startup, ordinary workspace chat, or legacy-history preview.
use crate::session::{Entry, Role, PROMPT_BYTES, REPLY_BYTES, WINDOW_BYTES, WINDOW_ENTRIES};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{self, BufRead, Write};
use std::path::Path;

mod history_query;
mod store;

const MAX_INPUT: usize = 320 * 1024;
const MAX_OUTPUT: usize = 80 * 1024;
const MAX_ROOMS: usize = 128;
const MAX_RECORDS: u64 = 8_192;
const MAX_BYTES: u64 = 32 * 1024 * 1024;
const MAX_NUMBER: u64 = 9_007_199_254_740_991; // exact through JS JSON
const LIST_SIZE: usize = 12;
const PAGE_SIZE: usize = 8;
// Leave room for the enclosing page reply (including its 16-digit cursor).
const PAGE_BYTES: usize = WINDOW_BYTES - 128;
type Result<T> = std::result::Result<T, &'static str>;

fn positive(n: u64) -> bool {
    n != 0 && n <= MAX_NUMBER
}
fn checked_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.chars().count() <= 64
        && !name.chars().any(char::is_control)
}
fn name_input(raw: String) -> Result<String> {
    // Check untrimmed controls too: stripping a newline is not accepting a name.
    if raw.chars().any(char::is_control) || !checked_name(raw.trim()) {
        return Err("invalid_name");
    }
    Ok(raw.trim().to_owned())
}
fn valid_text(s: &str, cap: usize) -> bool {
    s.len() <= cap && !s.trim().is_empty()
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    List {
        before: Option<u64>,
    },
    Create {
        name: String,
    },
    Rename {
        id: u64,
        revision: u64,
        name: String,
    },
    Load {
        id: u64,
    },
    Page {
        id: u64,
        before: Option<u64>,
    },
    Search {
        id: u64,
        revision: u64,
        query: String,
        before: Option<u64>,
    },
    Entry {
        id: u64,
        revision: u64,
        seq: u64,
    },
    ExportPage {
        id: u64,
        revision: u64,
        after: Option<u64>,
    },
    Check {
        id: u64,
        revision: u64,
    },
    Complete {
        id: u64,
        revision: u64,
        user: String,
        assistant: String,
    },
    Clear {
        id: u64,
        revision: u64,
    },
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Thread {
    id: u64,
    revision: u64,
    name: String,
    first: u64,
    count: u64,
    bytes: u64,
}
impl Thread {
    fn valid(&self) -> bool {
        positive(self.id)
            && positive(self.revision)
            && checked_name(&self.name)
            && self.name == self.name.trim()
            && positive(self.first)
            && self.first % 2 == 1
            && self.count.is_multiple_of(2)
            && self.count <= MAX_RECORDS
            && self.first.checked_add(self.count).is_some_and(positive)
            && self.bytes >= self.count
            && self.bytes <= self.count / 2 * (PROMPT_BYTES + REPLY_BYTES) as u64
            && self.bytes <= MAX_BYTES
    }
    fn next(&self) -> u64 {
        self.first + self.count
    }
    fn meta(&self) -> Value {
        json!({"id":self.id,"name":self.name,"revision":self.revision,"count":self.count})
    }
    fn check_revision(&self, revision: u64) -> Result<()> {
        if self.revision == revision {
            Ok(())
        } else {
            Err("conflict")
        }
    }
    fn advance(&mut self) -> Result<()> {
        self.revision = self
            .revision
            .checked_add(1)
            .filter(|n| positive(*n))
            .ok_or("quota")?;
        Ok(())
    }
}
struct Pair {
    user: String,
    assistant: String,
}
impl Pair {
    fn check(user: &str, assistant: &str) -> Result<()> {
        if !valid_text(user, PROMPT_BYTES)
            || !valid_text(assistant, REPLY_BYTES)
            || 2 + entry_cost(Role::User, user)
                + entry_cost(Role::Assistant, assistant)
                + 2 * SEQ_OVERHEAD
                > PAGE_BYTES
        {
            return Err("invalid_text");
        }
        Ok(())
    }
    fn valid(&self) -> bool {
        valid_text(&self.user, PROMPT_BYTES) && valid_text(&self.assistant, REPLY_BYTES)
    }
    fn bytes(&self) -> u64 {
        (self.user.len() + self.assistant.len()) as u64
    }
}
#[derive(Serialize)]
struct ViewEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    seq: Option<u64>,
    #[serde(flatten)]
    entry: Entry,
}
// Maximum additional comma/key/value bytes for a JS-safe sequence number.
const SEQ_OVERHEAD: usize = 7 + 16;
fn entry_cost(role: Role, text: &str) -> usize {
    // Exact byte length of serde JSON for these strings, plus a conservative
    // separator. Avoid allocating a throwaway 6x-escaped copy of the prompt.
    let wrapper = match role {
        Role::User => br#"{"role":"user","text":""}"#.len(),
        Role::Assistant => br#"{"role":"assistant","text":""}"#.len(),
    };
    1 + wrapper
        + text
            .bytes()
            .map(|b| match b {
                b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 8 | 12 => 2,
                0..=31 => 6,
                _ => 1,
            })
            .sum::<usize>()
}
struct Window {
    entries: VecDeque<ViewEntry>,
    omitted: u64,
    before: Option<u64>,
}
fn window(
    disk: &store::Store,
    t: &Thread,
    before: Option<u64>,
    paging: bool,
    mut pending: Option<Pair>,
) -> Result<Window> {
    let end = before.unwrap_or(t.next()).min(t.next());
    let mut from = end;
    let mut bytes = 2;
    let mut entries = VecDeque::new();
    let cap = if paging { PAGE_SIZE } else { WINDOW_ENTRIES };
    while from > t.first && entries.len() < cap {
        // The 'before' cursor is exclusive. Native emitted cursors are pair boundaries;
        // an explicit sequence inside a pair also has well-defined semantics.
        let take_two = from % 2 == 1;
        let seq = from - if take_two { 2 } else { 1 };
        let pair = if let Some(p) = pending.take() {
            p
        } else {
            disk.pair(t.id, seq)?
        };
        let cost = entry_cost(Role::User, &pair.user)
            + if take_two {
                entry_cost(Role::Assistant, &pair.assistant)
            } else {
                0
            }
            + if paging {
                SEQ_OVERHEAD * if take_two { 2 } else { 1 }
            } else {
                0
            };
        let len = if take_two { 2 } else { 1 };
        let byte_cap = if paging { PAGE_BYTES } else { WINDOW_BYTES };
        if entries.len() + len > cap || bytes + cost > byte_cap {
            if entries.is_empty() {
                return Err("damaged");
            }
            break;
        }
        if take_two {
            entries.push_front(ViewEntry {
                seq: paging.then_some(seq + 1),
                entry: Entry {
                    role: Role::Assistant,
                    text: pair.assistant,
                },
            });
        }
        entries.push_front(ViewEntry {
            seq: paging.then_some(seq),
            entry: Entry {
                role: Role::User,
                text: pair.user,
            },
        });
        bytes += cost;
        from = seq;
    }
    Ok(Window {
        omitted: t.count.saturating_sub(entries.len() as u64),
        before: if !entries.is_empty() && from > t.first {
            Some(from)
        } else {
            None
        },
        entries,
    })
}
fn snapshot(t: &Thread, w: Window) -> Value {
    json!({"ok":true,"thread":t.meta(),"state":{"entries":w.entries,"omitted":w.omitted,"busy":false}})
}
fn empty(t: &Thread) -> Value {
    snapshot(
        t,
        Window {
            entries: VecDeque::new(),
            omitted: 0,
            before: None,
        },
    )
}
fn listing(index: &[Thread], before: Option<u64>) -> Value {
    let entries: Vec<_> = index
        .iter()
        .rev()
        .filter(|t| before.is_none_or(|n| t.id < n))
        .take(LIST_SIZE + 1)
        .collect();
    let cursor = if entries.len() > LIST_SIZE {
        Some(entries[LIST_SIZE - 1].id)
    } else {
        None
    };
    json!({"ok":true,"threads":entries.into_iter().take(LIST_SIZE).map(Thread::meta).collect::<Vec<_>>(),"before":cursor})
}
fn dispatch(root: &Path, request: Request) -> Result<Value> {
    // Validate fields before the first storage operation.
    let request = match request {
        Request::Create { name } => Request::Create {
            name: name_input(name)?,
        },
        Request::Rename { id, revision, name } if positive(id) && positive(revision) => {
            Request::Rename {
                id,
                revision,
                name: name_input(name)?,
            }
        }
        Request::List { before }
        | Request::Page { before, .. }
        | Request::Search { before, .. }
        | Request::ExportPage { after: before, .. }
            if before.is_some_and(|n| !positive(n)) =>
        {
            return Err("invalid_cursor")
        }
        Request::Entry { seq, .. } if !positive(seq) => return Err("invalid_cursor"),
        Request::Search { ref query, .. }
            if query.is_empty() || query.len() > history_query::MAX_QUERY_BYTES =>
        {
            return Err("invalid_query")
        }
        Request::Load { id }
        | Request::Page { id, .. }
        | Request::Rename { id, .. }
        | Request::Clear { id, .. }
        | Request::Complete { id, .. }
        | Request::Search { id, .. }
        | Request::Entry { id, .. }
        | Request::ExportPage { id, .. }
        | Request::Check { id, .. }
            if !positive(id) =>
        {
            return Err("invalid_request")
        }
        Request::Clear { revision, .. }
        | Request::Complete { revision, .. }
        | Request::Rename { revision, .. }
        | Request::Search { revision, .. }
        | Request::Entry { revision, .. }
        | Request::ExportPage { revision, .. }
        | Request::Check { revision, .. }
            if !positive(revision) =>
        {
            return Err("invalid_request")
        }
        other => other,
    };
    // Reject an inadmissible write without creating, opening or repairing a store.
    if let Request::Complete {
        user, assistant, ..
    } = &request
    {
        Pair::check(user, assistant)?;
    }
    let create = matches!(request, Request::Create { .. });
    let Some(mut disk) = store::Store::open(root, create)? else {
        return if matches!(request, Request::List { .. }) {
            Ok(listing(&[], None))
        } else {
            Err("not_found")
        };
    };
    match request {
        Request::List { before } => Ok(listing(&disk.index.threads, before)),
        Request::Load { id } => {
            let t = disk.thread(id)?;
            let (records, bytes) = disk.index.totals();
            let mut reply = snapshot(t, window(&disk, t, None, false, None)?);
            reply["capacity"] = json!({"recordsRemaining": MAX_RECORDS - records, "bytesRemaining": MAX_BYTES - bytes});
            Ok(reply)
        }
        Request::Page { id, before } => {
            let t = disk.thread(id)?;
            let w = window(&disk, t, before, true, None)?;
            Ok(json!({"ok":true,"entries":w.entries,"before":w.before}))
        }
        Request::Search {
            id,
            revision,
            query,
            before,
        } => history_query::search(&disk, id, revision, &query, before),
        Request::Entry { id, revision, seq } => history_query::entry(&disk, id, revision, seq),
        Request::ExportPage {
            id,
            revision,
            after,
        } => history_query::export_page(&disk, id, revision, after),
        Request::Check { id, revision } => history_query::check(&disk, id, revision),
        Request::Create { name } => {
            if disk.index.threads.len() >= MAX_ROOMS {
                return Err("quota");
            }
            let id = disk.index.threads.last().map_or(1, |t| t.id + 1);
            if !positive(id) {
                return Err("quota");
            }
            disk.recover()?;
            let t = Thread {
                id,
                revision: 1,
                name,
                first: 1,
                count: 0,
                bytes: 0,
            };
            disk.index.threads.push(t.clone());
            disk.save()?;
            Ok(empty(&t))
        }
        Request::Rename { id, revision, name } => {
            let mut t = disk.thread(id)?.clone();
            t.check_revision(revision)?;
            t.advance()?;
            t.name = name;
            disk.recover()?;
            *disk.thread_mut(id)? = t.clone();
            disk.save()?;
            Ok(json!({"ok":true,"thread":t.meta()}))
        }
        Request::Clear { id, revision } => {
            let mut t = disk.thread(id)?.clone();
            t.check_revision(revision)?;
            t.advance()?;
            disk.recover()?;
            disk.clear(&t)?;
            t.first = t.next();
            t.count = 0;
            t.bytes = 0;
            Ok(empty(&t))
        }
        Request::Complete {
            id,
            revision,
            user,
            assistant,
        } => {
            let pair = Pair { user, assistant };
            let mut t = disk.thread(id)?.clone();
            t.check_revision(revision)?;
            let first = t.next();
            let (records, bytes) = disk.index.totals();
            if records + 2 > MAX_RECORDS || bytes + pair.bytes() > MAX_BYTES || !positive(first + 2)
            {
                return Err("quota");
            }
            t.advance()?;
            t.count += 2;
            t.bytes += pair.bytes();
            // Validate any retained earlier records before crossing the durable
            // commit point. No history reads or serializing a DB after commit.
            let encoded = store::encode_pair(id, first, &pair);
            let state = snapshot(&t, window(&disk, &t, None, false, Some(pair))?);
            disk.recover()?;
            disk.complete(t, first, revision, &encoded)?;
            Ok(state)
        }
    }
}
fn frame<R: BufRead>(mut r: R) -> Result<Vec<u8>> {
    let mut raw = Vec::new();
    loop {
        let b = r.fill_buf().map_err(|_| "invalid_frame")?;
        if b.is_empty() {
            return Err("invalid_frame");
        }
        let end = b.iter().position(|&v| v == b'\n');
        let n = end.unwrap_or(b.len());
        if n > MAX_INPUT.saturating_sub(raw.len()) {
            return Err("invalid_frame");
        }
        raw.extend_from_slice(&b[..n]);
        if end.is_some() {
            return Ok(raw);
        }
        r.consume(n);
    }
}
fn serve<R: BufRead, W: Write>(root: &Path, r: R, mut w: W) -> io::Result<()> {
    let reply = frame(r)
        .and_then(|b| serde_json::from_slice(&b).map_err(|_| "invalid_request"))
        .and_then(|req| dispatch(root, req))
        .unwrap_or_else(|error| json!({"ok":false,"error":error}));
    let raw = serde_json::to_vec(&reply)?;
    if raw.len() > MAX_OUTPUT {
        w.write_all(b"{\"ok\":false,\"error\":\"damaged\"}\n")?;
    } else {
        w.write_all(&raw)?;
        w.write_all(b"\n")?;
    }
    w.flush()
}
pub fn run(root: &Path) -> i32 {
    if serve(root, io::stdin().lock(), io::stdout().lock()).is_ok() {
        0
    } else {
        2
    }
}
#[cfg(test)]
mod tests;
