use super::*;
use crate::threads::{serve, PAGE_BYTES};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static ID: AtomicUsize = AtomicUsize::new(0);
        let id = ID.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "sleepy-history-fixture-{}-{id}",
            std::process::id()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn wire(&self, request: Value) -> (Value, usize) {
        let mut bytes = serde_json::to_vec(&request).unwrap();
        bytes.push(b'\n');
        let mut reply = Vec::new();
        serve(&self.0, bytes.as_slice(), &mut reply).unwrap();
        assert_eq!(reply.last(), Some(&b'\n'));
        assert_eq!(reply.iter().filter(|&&c| c == b'\n').count(), 1);
        (serde_json::from_slice(&reply).unwrap(), reply.len())
    }

    fn ok(&self, request: Value) -> Value {
        let (value, _) = self.wire(request);
        assert_eq!(value["ok"], true, "{value}");
        value
    }

    fn create(&self, name: &str) -> Value {
        self.ok(json!({"op":"create","name":name}))["thread"].clone()
    }

    fn complete(&self, thread: &Value, user: &str, assistant: &str) -> Value {
        self.ok(json!({"op":"complete","id":thread["id"],"revision":thread["revision"],"user":user,"assistant":assistant}))["thread"].clone()
    }

    fn call(&self, thread: &Value, op: &str, fields: Value) -> (Value, usize) {
        let mut request = json!({"op":op,"id":thread["id"],"revision":thread["revision"]});
        for (k, v) in fields.as_object().unwrap() {
            request[k] = v.clone();
        }
        self.wire(request)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn thread(count: u64) -> Thread {
    Thread {
        id: 1,
        revision: 1,
        name: "synthetic".to_owned(),
        first: 1,
        count,
        bytes: 0,
    }
}

#[test]
fn unicode_literal_matching_keeps_original_utf8_excerpt() {
    assert_eq!(
        folded("Straße ẞ Σςσ İ ı ꭰᎠ"),
        "strasse ss σσσ i\u{307} ı ᎠᎠ"
    );
    assert_eq!(match_start("abcXdef", &folded("X")), Some(3));
    assert_eq!(match_start("aZZb", &folded("a.*b")), None);
    assert_eq!(match_start("literal a.*b here", &folded("A.*B")), Some(8));
    assert_eq!(match_start("ı", &folded("I")), None);
    assert_eq!(match_start("é", &folded("e\u{301}")), None);
    let prefix = "শ".repeat(300);
    let text = prefix.clone() + "Straße<&>Σ" + &"😴".repeat(100);
    let pos = match_start(&text, &folded("STRASSE<&>ς")).unwrap();
    assert_eq!(pos, prefix.len());
    let snippet = excerpt(&text, pos);
    assert!(text.contains(snippet));
    assert!(snippet.contains("Straße<&>Σ"));
    assert!(snippet.len() <= EXCERPT_BYTES);
    assert!(snippet.len() > 240);
}

#[test]
fn sparse_and_mid_pair_continuations_neither_repeat_nor_drop_entries() {
    let t = thread(32);
    let fixture = |_: u64| {
        Ok(Pair {
            user: "needle".to_owned(),
            assistant: "NEEDLE".to_owned(),
        })
    };
    let mut before = Some(32);
    let mut scanned = Vec::new();
    let first = search_page(&t, "NeEdLe", before, fixture).unwrap();
    assert_eq!(first.examined, MAX_HITS);
    assert_eq!(first.hits.first().unwrap().seq, 31);
    assert_eq!(first.hits.last().unwrap().seq, 24);
    assert_eq!(first.before, Some(24));
    loop {
        let page = search_page(&t, "needle", before, fixture).unwrap();
        assert_eq!(page.hits.len(), page.examined);
        assert!(page.hits.len() <= MAX_HITS);
        scanned.extend(page.hits.iter().map(|hit| {
            assert_eq!(
                hit.role,
                if hit.seq.is_multiple_of(2) {
                    Role::Assistant
                } else {
                    Role::User
                }
            );
            hit.seq
        }));
        before = page.before;
        if before.is_none() {
            break;
        }
    }
    assert_eq!(scanned, (1..=31).rev().collect::<Vec<_>>());

    let large = thread(128);
    let sparse = |base: u64| {
        Ok(Pair {
            user: if base == 1 {
                " whitespace NEEDLE ".to_owned()
            } else {
                "quiet".to_owned()
            },
            assistant: "no hit yet".to_owned(),
        })
    };
    let first = search_page(&large, " NEEDLE ", None, sparse).unwrap();
    assert!(first.hits.is_empty());
    assert_eq!(first.examined, MAX_EXAMINED);
    assert_eq!(first.before, Some(65));
    let last = search_page(&large, " NEEDLE ", first.before, sparse).unwrap();
    assert_eq!(last.hits.len(), 1);
    assert_eq!(last.hits[0].seq, 1);
    assert_eq!(last.hits[0].excerpt, " whitespace NEEDLE ");
    assert_eq!(last.before, None);
    assert_eq!(last.examined, MAX_EXAMINED);
}

#[test]
fn search_reserves_a_max_pair_before_reading_so_work_never_exceeds_256_kib() {
    let t = thread(96);
    let mut loads = Vec::new();
    let mut total = 0usize;
    let first = search_page(&t, "unmatched", None, |seq| {
        loads.push(seq);
        // Each payload is admitted under the original record and pair caps.
        let user = "u".repeat(PROMPT_BYTES);
        let assistant = "a".repeat(REPLY_BYTES);
        Pair::check(&user, &assistant).unwrap();
        total += user.len() + assistant.len();
        Ok(Pair { user, assistant })
    })
    .unwrap();
    assert_eq!(loads, vec![95, 93, 91, 89, 87, 85]);
    assert_eq!(first.examined, 12);
    assert!(first.hits.is_empty());
    assert_eq!(first.before, Some(85));
    assert!(total <= SCAN_TEXT_BYTES && total + MAX_PAIR_TEXT > SCAN_TEXT_BYTES);
    let mut next_loads = Vec::new();
    let next = search_page(&t, "unmatched", first.before, |seq| {
        next_loads.push(seq);
        Ok(Pair {
            user: "first".to_owned(),
            assistant: "second".to_owned(),
        })
    })
    .unwrap();
    assert_eq!(next_loads.first(), Some(&83));
    assert_eq!(next.examined, MAX_EXAMINED);
}

#[test]
fn strict_native_reads_are_pinned_and_only_materialize_the_requested_thread_and_record() {
    let f = Fixture::new();
    let a = f.create("First thread");
    let a = f.complete(&a, "No match here.", "Straße topic <original>.");
    let a = f.complete(&a, "STRASSE follow-up.", "No match in the latest answer.");
    let b = f.create("Second thread");
    let _b = f.complete(
        &b,
        "STRASSE unrelated marker",
        "Second-thread record, never scanned by A",
    );

    let (hit, _) = f.call(&a, "search", json!({"query":"strasse"}));
    assert_eq!(hit["thread"], a);
    assert_eq!(
        hit["hits"],
        json!([
            {"seq":3,"role":"user","excerpt":"STRASSE follow-up."},
            {"seq":2,"role":"assistant","excerpt":"Straße topic <original>."}
        ])
    );
    assert_eq!(hit["examined"], 4);
    assert!(hit["before"].is_null());
    assert!(!hit.to_string().contains("unrelated"));

    let (entry, _) = f.call(&a, "entry", json!({"seq":2}));
    assert_eq!(
        entry,
        json!({"ok":true,"thread":a,"entry":{"seq":2,"role":"assistant","text":"Straße topic <original>."}})
    );
    let (check, _) = f.call(&a, "check", json!({}));
    assert_eq!(check, json!({"ok":true,"thread":a}));
    // Exact byte cap; a multibyte query with more than 128 bytes is invalid.
    assert_eq!(
        f.call(&a, "search", json!({"query":"ব".repeat(43)})).0["error"],
        "invalid_query"
    );
    assert_eq!(
        f.call(&a, "search", json!({"query":"ব".repeat(42)+"xx"})).0["ok"],
        true
    );
    for (op, fields) in [
        ("search", json!({"query":"strasse","before":5})),
        ("export_page", json!({"after":5})),
        ("entry", json!({"seq":5})),
    ] {
        assert_eq!(f.call(&a, op, fields).0["error"], "invalid_cursor");
    }

    let update =
        f.ok(json!({"op":"rename","id":a["id"],"revision":a["revision"],"name":"Renamed"}));
    let renamed = update["thread"].clone();
    for (op, fields) in [
        ("search", json!({"query":"strasse","before":3})),
        ("entry", json!({"seq":2})),
        ("export_page", json!({"after":1})),
        ("check", json!({})),
    ] {
        let (stale, _) = f.call(&a, op, fields);
        assert_eq!(stale, json!({"ok":false,"error":"conflict"}));
    }
    let cleared = f.ok(json!({"op":"clear","id":renamed["id"],"revision":renamed["revision"]}))
        ["thread"]
        .clone();
    let (empty_search, _) = f.call(&cleared, "search", json!({"query":"strasse"}));
    assert_eq!(
        empty_search,
        json!({"ok":true,"thread":cleared,"hits":[],"before":null,"examined":0})
    );
    let (empty_export, _) = f.call(&cleared, "export_page", json!({}));
    assert_eq!(
        empty_export,
        json!({"ok":true,"thread":cleared,"entries":[],"after":null})
    );
    let fourth_generation = f.complete(&cleared, "Fresh user entry.", "Fresh assistant entry.");
    assert_eq!(
        f.call(&fourth_generation, "entry", json!({"seq":2})).0["error"],
        "invalid_cursor"
    );
    assert_eq!(
        f.call(&fourth_generation, "export_page", json!({"after":4}))
            .0["error"],
        "invalid_cursor"
    );
    assert_eq!(
        f.call(&fourth_generation, "entry", json!({"seq":5})).0["entry"]["text"],
        "Fresh user entry."
    );
}

#[test]
fn normal_export_pages_are_chronological_exclusive_and_capped_at_16_entries() {
    let f = Fixture::new();
    let mut t = f.create("Paginated");
    for i in 1..=9 {
        t = f.complete(&t, &format!("User {i}"), &format!("Assistant {i}"));
    }
    let (first, bytes) = f.call(&t, "export_page", json!({}));
    assert!(bytes <= WINDOW_BYTES);
    assert_eq!(first["thread"], t);
    assert_eq!(first["after"], 16);
    let rows = first["entries"].as_array().unwrap();
    assert_eq!(rows.len(), EXPORT_ENTRIES);
    assert_eq!(
        rows.iter()
            .map(|e| e["seq"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        (1..=16).collect::<Vec<_>>()
    );
    let (last, bytes) = f.call(&t, "export_page", json!({"after":first["after"]}));
    assert!(bytes <= WINDOW_BYTES);
    assert!(last["after"].is_null());
    assert_eq!(
        last["entries"],
        json!([
            {"seq":17,"role":"user","text":"User 9"},
            {"seq":18,"role":"assistant","text":"Assistant 9"}
        ])
    );
    assert_eq!(
        f.call(&t, "export_page", json!({"after":18})).0,
        json!({"ok":true,"thread":t,"entries":[],"after":null})
    );
}

#[test]
fn a_legacy_near_limit_record_exports_intact_as_one_bounded_singleton() {
    let f = Fixture::new();
    let name = "😴".repeat(22) + &"\"".repeat(40);
    assert_eq!(name.len(), 128);
    let t = f.create(&name);
    let overhead =
        2 + entry_cost(Role::User, "u") + entry_cost(Role::Assistant, "a") + 2 * SEQ_OVERHEAD;
    let near_limit = "a".to_owned() + &"\u{0001}".repeat((PAGE_BYTES - overhead) / 6);
    Pair::check("u", &near_limit).unwrap();
    let t = f.complete(&t, "u", &near_limit);
    let t = f.complete(&t, "Next user.", "Next assistant.");
    let (first, bytes) = f.call(&t, "export_page", json!({}));
    assert!(bytes <= WINDOW_BYTES);
    assert_eq!(first["after"], 1);
    assert_eq!(
        first["entries"],
        json!([{"seq":1,"role":"user","text":"u"}])
    );

    let (singleton, bytes) = f.call(&t, "export_page", json!({"after":1}));
    assert!(
        bytes > WINDOW_BYTES && bytes <= EXPORT_HARD_BYTES,
        "{bytes}"
    );
    assert_eq!(singleton["thread"], t);
    assert_eq!(
        singleton["entries"],
        json!([{"seq":2,"role":"assistant","text":near_limit}])
    );
    assert_eq!(singleton["after"], 2);

    let (last, bytes) = f.call(&t, "export_page", json!({"after":2}));
    assert!(bytes <= WINDOW_BYTES);
    assert_eq!(last["after"], Value::Null);
    assert_eq!(
        last["entries"],
        json!([
            {"seq":3,"role":"user","text":"Next user."},
            {"seq":4,"role":"assistant","text":"Next assistant."},
        ])
    );
}

#[test]
fn empty_workspace_is_not_initialized_by_any_of_the_new_reads() {
    let f = Fixture::new();
    for q in [
        json!({"op":"search","id":1,"revision":1,"query":"x"}),
        json!({"op":"entry","id":1,"revision":1,"seq":1}),
        json!({"op":"export_page","id":1,"revision":1}),
        json!({"op":"check","id":1,"revision":1}),
    ] {
        assert_eq!(f.wire(q).0, json!({"ok":false,"error":"not_found"}));
    }
    assert_eq!(
        f.wire(json!({"op":"search","id":1,"revision":1,"query":""}))
            .0["error"],
        "invalid_query"
    );
    assert_eq!(
        f.wire(json!({"op":"check","id":1,"revision":1,"write":true}))
            .0["error"],
        "invalid_request"
    );
    assert_eq!(fs::read_dir(&f.0).unwrap().count(), 0);
}
