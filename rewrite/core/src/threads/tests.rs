//! Synthetic temporary workspaces only. Never launch VS Code or inspect a
//! user's storage, environment secrets, old chat logs, or model/config data.
use super::*;
use std::fs;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Barrier,
};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use store::fixtures;

struct Workspace(PathBuf);
impl Workspace {
    fn new() -> Self {
        static ID: AtomicUsize = AtomicUsize::new(0);
        let d = std::env::temp_dir().join(format!(
            "sleepy-native-thread-test-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            ID.fetch_add(1, Ordering::Relaxed)
        ));
        Self(d)
    }
    fn call(&self, v: Value) -> Value {
        let mut b = serde_json::to_vec(&v).unwrap();
        b.push(b'\n');
        self.raw(b)
    }
    fn raw(&self, b: Vec<u8>) -> Value {
        let mut out = vec![];
        serve(&self.0, Cursor::new(b), &mut out).unwrap();
        assert!(out.len() <= MAX_OUTPUT + 1 && out.last() == Some(&b'\n'));
        assert_eq!(out.iter().filter(|&&b| b == b'\n').count(), 1);
        serde_json::from_slice(&out).unwrap()
    }
    fn create(&self, name: &str) -> Value {
        let r = self.call(json!({"op":"create","name":name}));
        assert_eq!(r["ok"], true, "create: {r:?}");
        assert_eq!(r["state"], json!({"entries":[],"omitted":0,"busy":false}));
        r["thread"].clone()
    }
    fn complete(&self, t: &Value, u: &str, a: &str) -> Value {
        self.call(
            json!({"op":"complete","id":t["id"],"revision":t["revision"],"user":u,"assistant":a}),
        )
    }
    fn load(&self, id: u64) -> Value {
        self.call(json!({"op":"load","id":id}))
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        if self.0.exists() {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }
}
fn failure(value: Value, code: &str) {
    assert_eq!(value, json!({"ok":false,"error":code}));
}
fn pair(s: &str) -> Pair {
    Pair {
        user: format!("question: {s}"),
        assistant: format!("answer: {s}"),
    }
}
fn clear(w: &Workspace, id: u64, r: u64) -> Value {
    w.call(json!({"op":"clear","id":id,"revision":r}))
}

#[test]
fn no_bootstrap_on_empty_read_and_strict_single_command() {
    let w = Workspace::new();
    assert_eq!(
        w.call(json!({"op":"list"})),
        json!({"ok":true,"threads":[],"before":null})
    );
    failure(w.load(1), "not_found");
    failure(
        w.raw(b"{\"op\":\"create\",\"name\":\"unterminated\"}".to_vec()),
        "invalid_frame",
    );
    let mut huge = vec![b'a'; MAX_INPUT + 1];
    huge.push(b'\n');
    failure(w.raw(huge), "invalid_frame");
    failure(
        w.call(json!({"op":"create","name":"n","root":"../not-a-request-field"})),
        "invalid_request",
    );
    failure(w.call(json!({"op":"complete","id":1,"revision":1,"user":"u","assistant":"a","context":"private attachment canary"})),"invalid_request");
    failure(w.call(json!({"op":"list","before":0})), "invalid_cursor");
    failure(
        w.call(json!({"op":"load","id":MAX_NUMBER+1})),
        "invalid_request",
    );
    assert!(!w.0.exists());
    let first = w.raw(
        b"{\"op\":\"create\",\"name\":\"first\"}\n{\"op\":\"create\",\"name\":\"second\"}\n"
            .to_vec(),
    );
    assert_eq!(first["thread"]["name"], "first");
    assert_eq!(
        w.call(json!({"op":"list"}))["threads"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn names_are_strict_utf8_bounded_and_ids_are_independent_of_names_and_workspaces() {
    let w = Workspace::new();
    let separate = Workspace::new();
    for bad in [
        "a\nb".into(),
        "a\u{009b}b".into(),
        " \t ".into(),
        "".into(),
        "a".repeat(65),
        "ক".repeat(43),
    ] {
        failure(w.call(json!({"op":"create","name":bad})), "invalid_name");
    }
    assert!(!w.0.exists());
    let one = w.create("  বাংলা 🌙  ");
    let two = w.create("বাংলা 🌙");
    let elsewhere = separate.create("বাংলা 🌙");
    assert_eq!(one["id"], 1);
    assert_eq!(two["id"], 2);
    assert_eq!(elsewhere["id"], 1);
    assert_eq!(
        w.complete(&one, "private workspace one", "hello")["ok"],
        true
    );
    assert_eq!(separate.load(1)["state"]["entries"], json!([]));
    assert_eq!(w.load(2)["state"]["entries"], json!([]));
    let renamed = w.call(json!({"op":"rename","id":1,"revision":2,"name":"β".repeat(64)}));
    assert_eq!(renamed["thread"]["id"], 1);
    assert_eq!(renamed["thread"]["revision"], 3);
    assert_eq!(
        w.load(1)["state"]["entries"][0]["text"],
        "private workspace one"
    );
}
#[test]
fn list_is_12_metadata_only_items_and_cursor_is_stable_after_create_or_rename() {
    let w = Workspace::new();
    let first = w.create("one");
    let r = w.complete(&first, "one", "two");
    assert_eq!(r["ok"], true);
    let (_, record) = fixtures::paths(&w.0);
    fs::write(&record, b"synthetically damaged").unwrap();
    for i in 2..=15 {
        w.create(&format!("thread{i}"));
    }
    let page = w.call(json!({"op":"list"}));
    assert_eq!(page["threads"].as_array().unwrap().len(), 12);
    assert_eq!(page["threads"][0]["id"], 15);
    assert_eq!(page["before"], 4);
    assert!(page["threads"][0].get("entries").is_none());
    w.create("a newer thread");
    assert_eq!(
        w.call(json!({"op":"rename","id":3,"revision":1,"name":"renamed"}))["ok"],
        true
    );
    let p = w.call(json!({"op":"list","before":page["before"]}));
    assert_eq!(
        p["threads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["id"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        vec![3, 2, 1]
    );
    assert_eq!(p["threads"][0]["name"], "renamed");
    failure(w.load(1), "damaged");
}
#[test]
fn stale_revision_cannot_rename_clear_or_overwrite_a_pair_and_quotas_hold_on_stale_reopen() {
    let w = Workspace::new();
    let t = w.create("thread");
    let ready = w.complete(&t, "older", "answer");
    assert_eq!(ready["thread"]["count"], 2);
    assert_eq!(ready["thread"]["revision"], 2);
    let t2 = w.call(json!({"op":"rename","id":1,"revision":2,"name":"renamed"}));
    assert_eq!(t2["ok"], true);
    failure(w.complete(&t, "late", "stale"), "conflict");
    failure(clear(&w, 1, 2), "conflict");
    failure(
        w.call(json!({"op":"rename","id":1,"revision":2,"name":"stale name"})),
        "conflict",
    );
    assert_eq!(w.load(1)["state"]["entries"][0]["text"], "older");
    assert_eq!(w.load(1)["thread"]["name"], "renamed");
}
#[test]
fn only_one_concurrent_compare_and_swap_wins() {
    let w = Arc::new(Workspace::new());
    let t = w.create("compare and swap");
    let b = Arc::new(Barrier::new(2));
    let launches: Vec<_> = ["first", "second"]
        .into_iter()
        .map(|s| {
            let w = Arc::clone(&w);
            let b = Arc::clone(&b);
            let t = t.clone();
            thread::spawn(move || {
                b.wait();
                w.complete(&t, s, "completed")
            })
        })
        .collect();
    let r: Vec<_> = launches.into_iter().map(|x| x.join().unwrap()).collect();
    assert_eq!(r.iter().filter(|x| x["ok"] == true).count(), 1);
    assert!(r.iter().any(|x| x["error"] == "conflict"));
    let s = w.load(1);
    assert_eq!(s["thread"]["count"], 2);
    assert_eq!(s["thread"]["revision"], 2);
}
#[test]
fn native_lock_wait_is_bounded_and_released_with_handle() {
    let w = Workspace::new();
    let t = w.create("held");
    let handle = fixtures::lock(&w.0);
    failure(w.complete(&t, "u", "a"), "busy");
    drop(handle);
    assert_eq!(w.complete(&t, "u", "a")["ok"], true);
}
#[test]
fn tail_and_old_pages_are_complete_chronological_bounded_and_stable() {
    let w = Workspace::new();
    let mut t = w.create("mixed text");
    for i in 1..=28 {
        let u = format!("u{i:02} মেঘ 🌙");
        let a = format!("a{i:02} শোনো\nline two");
        t = w.complete(&t, &u, &a)["thread"].clone();
        assert!(t.is_object());
    }
    let load = w.load(1);
    let entries = load["state"]["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 32);
    assert_eq!(load["state"]["omitted"], 24);
    assert_eq!(entries[0]["text"], "u13 মেঘ 🌙");
    assert_eq!(entries[31]["text"], "a28 শোনো\nline two");
    assert!(entries.iter().all(|e| e.get("seq").is_none()));
    let page = w.call(json!({"op":"page","id":1}));
    assert_eq!(page["entries"][0]["seq"], 49);
    assert_eq!(page["before"], 49);
    let added = w.complete(&t, "u29", "a29");
    assert_eq!(added["ok"], true);
    let rename=w.call(json!({"op":"rename","id":1,"revision":added["thread"]["revision"],"name":"new display title"}));
    assert_eq!(rename["ok"], true);
    let page = w.call(json!({"op":"page","id":1,"before":page["before"]}));
    assert_eq!(
        page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["seq"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        (41..49).collect::<Vec<_>>()
    );
    let cut = w.call(json!({"op":"page","id":1,"before":2}));
    assert_eq!(
        cut["entries"],
        json!([{"seq":1,"role":"user","text":"u01 মেঘ 🌙"}])
    );
}
#[test]
fn json_wire_size_not_just_utf8_size_governs_window_and_page() {
    let w = Workspace::new();
    let mut t = w.create("wire");
    failure(
        w.complete(&t, &"\0".repeat(PROMPT_BYTES), "a"),
        "invalid_text",
    );
    failure(
        w.complete(&t, &"a".repeat(PROMPT_BYTES + 1), "a"),
        "invalid_text",
    );
    failure(
        w.complete(&t, "u", &"🦀".repeat(REPLY_BYTES / 4 + 1)),
        "invalid_text",
    );
    failure(w.complete(&t, "u", "  "), "invalid_text");
    assert_eq!(w.load(1)["thread"]["count"], 0);
    // Quotes, slashes, line endings, control characters, and multibyte text
    // have different serialization costs; bound the actual wire for both APIs.
    let u = "\\\"ক\n\r\t\0".repeat(1200);
    let a = "😴\u{000b}\n".repeat(3100);
    for _ in 0..5 {
        let r = w.complete(&t, &u, &a);
        assert_eq!(r["ok"], true);
        let entries = &r["state"]["entries"];
        assert!(serde_json::to_vec(entries).unwrap().len() <= WINDOW_BYTES);
        assert_eq!(entries.as_array().unwrap().len() % 2, 0);
        t = r["thread"].clone();
    }
    let p = w.call(json!({"op":"page","id":1}));
    assert_eq!(p["entries"].as_array().unwrap().len(), 2);
    assert!(serde_json::to_vec(&p["entries"]).unwrap().len() <= WINDOW_BYTES);
    assert_eq!(p["entries"][0]["text"], u);
    assert_eq!(p["entries"][1]["text"], a);
}
#[test]
fn a_clear_keeps_name_and_identity_but_never_reuses_record_sequences() {
    let w = Workspace::new();
    let mut t = w.create("clear me");
    let second = w.create("keep");
    assert_eq!(w.complete(&second, "do not", "erase this")["ok"], true);
    for i in 0..6 {
        t = w.complete(&t, &format!("old{i}"), "old reply")["thread"].clone();
    }
    let cursor = w.call(json!({"op":"page","id":1}))["before"].clone();
    let (_, record) = fixtures::paths(&w.0);
    assert!(record.exists());
    let cleared = clear(&w, 1, t["revision"].as_u64().unwrap());
    assert_eq!(cleared["thread"]["count"], 0);
    assert_eq!(cleared["thread"]["name"], "clear me");
    assert!(!record.exists());
    assert_eq!(
        w.complete(&cleared["thread"], "new", "response")["ok"],
        true
    );
    let stale = w.call(json!({"op":"page","id":1,"before":cursor}));
    assert_eq!(stale["entries"], json!([]));
    assert_eq!(w.call(json!({"op":"page","id":1}))["entries"][0]["seq"], 13);
    assert_eq!(w.load(2)["state"]["entries"][1]["text"], "erase this");
}
#[test]
fn orphan_pair_and_torn_stage_never_replace_a_confirmed_pair() {
    let w = Workspace::new();
    let t = w.create("crash");
    let r = w.complete(&t, "retained", "original");
    assert_eq!(r["ok"], true);
    fixtures::place_append(&w.0, false, Some(pair("pre-commit crash")));
    assert_eq!(w.load(1)["thread"]["count"], 2);
    assert_eq!(w.load(1)["state"]["entries"][0]["text"], "retained");
    let r = w.complete(
        &r["thread"],
        "second",
        "replacement of the uncommitted orphan, not the old pair",
    );
    assert_eq!(r["ok"], true);
    assert_eq!(r["state"]["entries"][2]["text"], "second");
    fixtures::place_append(&w.0, false, None);
    let r = w.complete(&r["thread"], "third", "reply");
    assert_eq!(r["thread"]["count"], 6);
    assert_eq!(r["state"]["entries"][0]["text"], "retained");
}
#[test]
fn crash_after_commit_recovers_receipt_exactly_once() {
    let w = Workspace::new();
    let stale = w.create("stable");
    fixtures::place_append(&w.0, true, Some(pair("acknowledged")));
    let seen = w.load(1);
    assert_eq!(seen["thread"]["count"], 2);
    assert_eq!(
        seen["state"]["entries"][0]["text"],
        "question: acknowledged"
    );
    failure(w.complete(&stale, "duplicate", "must conflict"), "conflict");
    let next = w.complete(&seen["thread"], "one additional", "no duplicate");
    assert_eq!(next["thread"]["count"], 4);
    assert_eq!(
        next["state"]["entries"][0]["text"],
        "question: acknowledged"
    );
}
#[test]
fn explicitly_confirmed_clear_recovers_after_interruption_without_scanning_other_paths() {
    let w = Workspace::new();
    let t = w.create("original");
    assert_eq!(w.complete(&t, "obsolete", "old")["ok"], true);
    let (_, rec) = fixtures::paths(&w.0);
    fixtures::place_clear(&w.0);
    let foreign = w.0.join("unrelated.synthetic");
    fs::write(&foreign, b"preserve").unwrap();
    assert!(rec.exists());
    let l = w.load(1);
    assert_eq!(l["state"]["entries"], json!([]));
    assert_eq!(w.complete(&l["thread"], "post clear", "new")["ok"], true);
    assert!(!rec.exists());
    assert_eq!(fs::read(foreign).unwrap(), b"preserve");
}
#[test]
fn quota_never_evicts_and_all_limits_apply_independently() {
    let w = Workspace::new();
    let t = w.create("oldest");
    assert_eq!(w.complete(&t, "preserve", "do not evict")["ok"], true);
    for _ in 1..MAX_ROOMS {
        w.create("same title is fine");
    }
    failure(w.call(json!({"op":"create","name":"129th"})), "quota");
    let w2 = Workspace::new();
    let t2 = w2.create("max records");
    assert_eq!(w2.complete(&t2, "first", "keep")["ok"], true);
    fixtures::fill(&w2.0, MAX_RECORDS, 16 + MAX_RECORDS);
    assert_eq!(w2.load(1)["capacity"]["recordsRemaining"], 0);
    let req = |w: &Workspace| {
        w.call(json!({"op":"complete","id":1,"revision":w.load(1)["thread"]["revision"],"user":"next","assistant":"possible"}))
    };
    failure(req(&w2), "quota");
    let w3 = Workspace::new();
    let t3 = w3.create("max bytes");
    assert_eq!(w3.complete(&t3, "first", "keep")["ok"], true);
    fixtures::fill(&w3.0, 2048, MAX_BYTES);
    assert_eq!(w3.load(1)["capacity"]["bytesRemaining"], 0);
    failure(req(&w3), "quota");
    for work in [&w2, &w3] {
        let p = work.call(json!({"op":"page","id":1,"before":3}));
        assert_eq!(p["entries"][0]["text"], "first");
        assert_eq!(p["entries"][1]["text"], "keep");
    }
}
#[test]
fn accidental_record_and_index_changes_are_reported_without_overwrite() {
    let w = Workspace::new();
    let t = w.create("integrity");
    assert_eq!(w.complete(&t, "record", "old answer")["ok"], true);
    let (index, pair) = fixtures::paths(&w.0);
    let saved = fs::read(&pair).unwrap();
    let mut damaged = saved.clone();
    let i = damaged.len() - 1;
    damaged[i] ^= 1;
    fs::write(&pair, &damaged).unwrap();
    failure(w.load(1), "damaged");
    failure(
        w.call(json!({"op":"complete","id":1,"revision":2,"user":"new","assistant":"never"})),
        "damaged",
    );
    assert_eq!(fs::read(&pair).unwrap(), damaged);
    fs::write(&pair, &saved).unwrap();
    let mut index_bytes = fs::read(&index).unwrap();
    let n = index_bytes.len() - 1;
    index_bytes[n] ^= 1;
    fs::write(&index, &index_bytes).unwrap();
    failure(w.call(json!({"op":"list"})), "damaged");
    failure(
        w.call(json!({"op":"create","name":"must not reset damaged DB"})),
        "damaged",
    );
    assert_eq!(fs::read(&index).unwrap(), index_bytes);
}
#[cfg(unix)]
#[test]
fn rejects_symlink_roots_and_linked_files_and_disables_external_paths() {
    use std::os::unix::fs::symlink;
    let w = Workspace::new();
    let target = Workspace::new();
    fs::create_dir(&target.0).unwrap();
    symlink(&target.0, &w.0).unwrap();
    failure(w.call(json!({"op":"create","name":"no"})), "damaged");
    assert_eq!(fs::read_dir(&target.0).unwrap().count(), 0);
    fs::remove_file(&w.0).unwrap();
    let t = w.create("links");
    assert_eq!(w.complete(&t, "one", "two")["ok"], true);
    let (_, p) = fixtures::paths(&w.0);
    let victim = target.0.join("preserve");
    fs::write(&victim, b"synthetic foreign bytes").unwrap();
    fs::remove_file(&p).unwrap();
    fs::hard_link(&victim, &p).unwrap();
    failure(w.load(1), "damaged");
    failure(clear(&w, 1, 2), "damaged");
    fs::remove_file(&p).unwrap();
    symlink(&victim, &p).unwrap();
    failure(w.load(1), "damaged");
    failure(clear(&w, 1, 2), "damaged");
    assert_eq!(fs::read(victim).unwrap(), b"synthetic foreign bytes");
    assert_eq!(w.call(json!({"op":"list"}))["threads"][0]["count"], 2);
}
#[test]
fn checksum_and_encoded_cost_have_independent_vectors() {
    // CRCs are solely accidental corruption checks, never a storage permission.
    use store::encode_pair;
    let p = Pair {
        user: "1234".into(),
        assistant: "56789".into(),
    };
    let b = encode_pair(1, 1, &p);
    assert_eq!(&b[..4], b"SLP1");
    assert_eq!(&b[32..], b"123456789");
    assert_eq!(&b[28..32], &[0x1b, 0x95, 0x82, 0x05]); // independent Python zlib/struct fixture
    for s in [
        "plain",
        "ক খ গ",
        "😀 quote\"",
        "\\ \n\r\t\u{0008}\u{000c}\u{001f}\0",
    ] {
        let e = Entry {
            role: Role::User,
            text: s.to_owned(),
        };
        assert_eq!(
            entry_cost(Role::User, s),
            serde_json::to_vec(&e).unwrap().len() + 1
        );
    }
}

#[test]
fn capacity_on_load_is_global_and_returns_after_clear() {
    let w = Workspace::new();
    let a = w.create("first");
    let b = w.create("second");
    assert_eq!(
        w.load(1)["capacity"],
        json!({"recordsRemaining":MAX_RECORDS,"bytesRemaining":MAX_BYTES})
    );
    let a = w.complete(&a, "123", "4567")["thread"].clone();
    let b = w.complete(&b, "a", "b")["thread"].clone();
    let expected = json!({"recordsRemaining":MAX_RECORDS-4,"bytesRemaining":MAX_BYTES-9});
    assert_eq!(w.load(1)["capacity"], expected);
    assert_eq!(w.load(2)["capacity"], expected);
    assert_eq!(clear(&w, 2, b["revision"].as_u64().unwrap())["ok"], true);
    assert_eq!(
        w.load(1)["capacity"],
        json!({"recordsRemaining":MAX_RECORDS-2,"bytesRemaining":MAX_BYTES-7})
    );
    assert_eq!(clear(&w, 1, a["revision"].as_u64().unwrap())["ok"], true);
    assert_eq!(
        w.load(2)["capacity"],
        json!({"recordsRemaining":MAX_RECORDS,"bytesRemaining":MAX_BYTES})
    );
}
