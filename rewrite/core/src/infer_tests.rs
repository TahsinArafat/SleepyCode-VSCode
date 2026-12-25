use super::*;
fn post_chat(request: RequestBuilder, input: &Input, limit: Duration) -> Outcome {
    super::post_chat(request, input, limit, &mut |_| Ok(()))
}
use serde_json::{json, Value};
use std::io::{BufReader, Read};
use std::net::{TcpListener, TcpStream};
use std::thread;
use std::time::Instant;

const MOCK_KEY: &str = "synthetic-fixture-key-not-valid";
fn envelope() -> Value {
    json!({"base_url":BASE,"api_key":MOCK_KEY,"model":"fixture/model:one",
        "messages":[{"role":"system","content":"Answer briefly."},{"role":"user","content":"example"}]})
}
fn line(value: &Value) -> Vec<u8> {
    let mut x = serde_json::to_vec(value).unwrap();
    x.push(b'\n');
    x
}
fn input() -> Input {
    read_input(&line(&envelope())[..]).unwrap()
}
fn event(text: &str) -> String {
    format!(
        "data: {}\n\n",
        json!({"choices":[{"index":0,"delta":{"content":text}}]})
    )
}

#[test]
fn validates_before_contact_and_outputs_only_one_safe_line() {
    let mut variants = Vec::new();
    for base in [
        "http://www.sleepyai.org/api/v1",
        "https://www.sleepyai.org/api/v1/",
        "https://www.sleepyai.org.invalid/api/v1",
        "https://www.sleepyai.org/api/v1#other",
        "https://other.invalid/v1",
    ] {
        let mut f = envelope();
        f["base_url"] = json!(base);
        variants.push(line(&f));
    }
    for (k, v) in [
        ("api_key", json!("bad\nheader")),
        ("api_key", json!("")),
        ("model", json!("a\nb")),
        ("extra", json!("anything")),
        ("messages", json!([{"role":"tool","content":"no"}])),
    ] {
        let mut f = envelope();
        f[k] = v;
        variants.push(line(&f));
    }
    variants.push(b"{}".to_vec()); // unterminated input
    variants.push(vec![b'x'; INPUT + 2]);
    for raw in variants {
        let mut out = Vec::new();
        serve(&raw[..], &mut out, |_, _| {
            panic!("must reject before network")
        })
        .unwrap();
        let s = String::from_utf8(out).unwrap();
        assert_eq!(s.lines().count(), 1);
        let j: Value = serde_json::from_str(&s).unwrap();
        assert_eq!(j["ok"], false);
        assert!(!s.contains(MOCK_KEY));
        assert!(!s.contains("other.invalid"));
    }
    let mut out = Vec::new();
    serve(&line(&envelope())[..], &mut out, |_, _| {
        Ok("বাংলা\nsecond line".into())
    })
    .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&out).unwrap()["text"],
        "বাংলা\nsecond line"
    );
    assert_eq!(out.iter().filter(|b| **b == b'\n').count(), 1);
}

#[test]
fn message_and_key_bounds_are_enforced() {
    let valid = envelope();
    for msgs in [
        json!([]),
        json!(vec![json!({"role":"user","content":"a"}); 65]),
        json!([{"role":"user","content":"a".repeat(PER_MESSAGE+1)}]),
        json!(vec![json!({"role":"user","content":"x".repeat(65536)}); 5]),
        json!([{"role":"user","content":"a"},{"role":"system","content":"insert"},{"role":"user","content":"b"}]),
        json!([{"role":"assistant","content":"no user turn"}]),
    ] {
        let mut f = valid.clone();
        f["messages"] = msgs;
        assert!(read_input(&line(&f)[..]).is_err());
    }
    let mut f = valid;
    f["api_key"] = json!("x".repeat(8193));
    assert!(read_input(&line(&f)[..]).is_err());
}

#[test]
#[test]
fn handles_streaming_unicode_heartbeats_multiline_and_usage() {
    let s = format!(": heartbeat\r\n\r\ndata: {{\"choices\":\r\ndata: [{{\"delta\":{{\"content\":\"হ্যা\"}}}}]}}\r\n\r\n{}data: {{\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\ndata: {{\"choices\":[],\"usage\":{{\"total_tokens\":20}}}}\n\ndata: [DONE]\n\n",event("ঁ 😊"));
    assert_eq!(wire::stream(s.as_bytes()).unwrap().text, "হ্যাঁ 😊");
    let stopped = format!(
        "{}data: {{\"choices\":[{{\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\n",
        event("yes")
    );
    assert_eq!(wire::stream(stopped.as_bytes()).unwrap().text, "yes");
}

#[test]
fn usage_chunk_is_captured_bounded_and_never_fails_a_reply() {
    let s = format!(
        "{}data: {{\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\ndata: {{\"choices\":[],\"usage\":{{\"prompt_tokens\":120,\"completion_tokens\":30,\"total_tokens\":150,\"prompt_tokens_details\":{{\"cached_tokens\":40}}}}}}\n\ndata: [DONE]\n\n",
        event("hi")
    );
    let reply = wire::stream(s.as_bytes()).unwrap();
    assert_eq!(reply.text, "hi");
    let u = reply.usage.expect("usage captured");
    assert_eq!(u.prompt_tokens, Some(120));
    assert_eq!(u.completion_tokens, Some(30));
    assert_eq!(u.total_tokens, Some(150));
    assert_eq!(u.cached_tokens, Some(40));
    // Aliases, dirty and absurd values drop field-by-field without failing.
    let s2 = format!(
        "{}data: {{\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\ndata: {{\"choices\":[],\"usage\":{{\"input_tokens\":5,\"output_tokens\":-7,\"total_tokens\":\"many\",\"prompt_tokens_details\":{{\"cached_tokens\":2.5}}}}}}\n\ndata: [DONE]\n\n",
        event("hi")
    );
    let u2 = wire::stream(s2.as_bytes()).unwrap().usage.expect("alias usage");
    assert_eq!(u2.prompt_tokens, Some(5));
    assert_eq!(u2.completion_tokens, None);
    assert_eq!(u2.total_tokens, None);
    assert_eq!(u2.cached_tokens, None);
    let s3 = format!(
        "{}data: {{\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\ndata: {{\"choices\":[],\"usage\":{{\"prompt_tokens\":1000000000001}}}}\n\ndata: [DONE]\n\n",
        event("hi")
    );
    assert_eq!(wire::stream(s3.as_bytes()).unwrap().usage, None);
    // Non-streaming JSON usage rides the same bounded projection.
    let j = json!({"choices":[{"message":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":3,"total_tokens":12}});
    let reply = wire::json(serde_json::to_vec(&j).unwrap().as_slice()).unwrap();
    assert_eq!(reply.usage.unwrap().prompt_tokens, Some(9));
    assert_eq!(reply.usage.unwrap().total_tokens, Some(12));
}

#[test]
fn incomplete_malformed_or_action_only_streams_do_not_report_success() {
    let cases = [
        event("partial"),format!("{}data: broken\n\n",event("partial")),
        "data: {\"error\":{\"message\":\"private\"}}\n\n".to_owned(),
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{}]}}]}\n\ndata: [DONE]\n\n".to_owned(),
        "data: {\"choices\":[{\"index\":1,\"delta\":{\"content\":\"unexpected\"}}]}\n\ndata: [DONE]\n\n".to_owned(),
        "data: [DONE]\n\n".to_owned(),
        format!("{}data: {{\"choices\":[{{\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\n{}data: [DONE]\n\n",event("line one"),event("line two")),
    ];
    for c in cases {
        assert!(wire::stream(c.as_bytes()).is_err());
    }
}

#[test]
fn bounded_wire_text_lines_event_total_and_event_count() {
    let mut s = event(&"x".repeat(24 * 1024));
    s.push_str("data: [DONE]\n\n");
    assert_eq!(wire::stream(s.as_bytes()).unwrap().text.len(), 24 * 1024);
    assert_eq!(
        wire::stream(event(&"x".repeat(24 * 1024 + 1)).as_bytes()),
        Err(wire::LARGE)
    );
    assert_eq!(wire::stream(&vec![b'a'; 66 * 1024][..]).unwrap_err(), wire::LARGE);
    let endless_data = format!(
        "data: {}\ndata: {}\n\n",
        "a".repeat(36 * 1024),
        "b".repeat(36 * 1024)
    );
    assert_eq!(wire::stream(endless_data.as_bytes()), Err(wire::LARGE));
    let endless_comments = (format!(": {}\n", "w".repeat(8192))).repeat(260);
    assert_eq!(wire::stream(endless_comments.as_bytes()), Err(wire::LARGE));
    let empty_events = "data: {\"choices\":[]}\n\n".repeat(8200);
    assert_eq!(wire::stream(empty_events.as_bytes()), Err(wire::LARGE));
    assert_eq!(
        wire::json(&vec![b' '; wire::JSON_BYTES + 1][..]),
        Err(wire::LARGE)
    );
}

#[test]
fn complete_json_replies_only_return_visible_text_and_explain_truncation() {
    let j = json!({"choices":[{"message":{"content":"hi 😊","reasoning_content":"not part of visible result"},"finish_reason":"stop"}]});
    assert_eq!(
        wire::json(&serde_json::to_vec(&j).unwrap()[..]).unwrap().text,
        "hi 😊"
    );
    let j =
        json!({"choices":[{"message":{"content":"opening sentence"},"finish_reason":"length"}]});
    assert!(wire::json(&serde_json::to_vec(&j).unwrap()[..])
        .unwrap()
        .text
        .contains("token limit"));
    for j in [
        json!({"choices":[]}),
        json!({"choices":[{"message":{"content":"yes","function_call":{}}}]}),
        json!({"error":{"message":"upstream secret"}}),
        json!({"choices":[{"message":{"content":"  "}}]}),
    ] {
        assert!(wire::json(&serde_json::to_vec(&j).unwrap()[..]).is_err());
    }
}

// Loopback exists only in this cfg(test) module: the production builder is
// HTTPS-only and cannot derive its destination from stdin, workspace or env.
fn fixture<F>(server: F) -> (String, thread::JoinHandle<()>)
where
    F: FnOnce(TcpStream) + Send + 'static,
{
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!(
        "http://{}/api/v1/chat/completions",
        listener.local_addr().unwrap()
    );
    let t = thread::spawn(move || {
        let start = Instant::now();
        let stream = loop {
            match listener.accept() {
                Ok((s, _)) => break s,
                Err(e)
                    if e.kind() == io::ErrorKind::WouldBlock
                        && start.elapsed() < Duration::from_secs(5) =>
                {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(e) => panic!("loopback fixture did not connect: {e}"),
            }
        };
        // Darwin can inherit O_NONBLOCK from the nonblocking listener.
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        server(stream)
    });
    (url, t)
}
fn receive_request(s: &mut TcpStream) -> (String, Vec<u8>) {
    let mut r = BufReader::new(s);
    let mut headers = String::new();
    let mut n = 0;
    loop {
        let mut l = String::new();
        assert!(r.read_line(&mut l).unwrap() > 0);
        if l == "\r\n" {
            break;
        }
        if let Some((_, size)) = l.to_ascii_lowercase().split_once("content-length: ") {
            n = size.trim().parse().unwrap();
        }
        headers.push_str(&l);
        assert!(headers.len() < 16384);
    }
    assert!(n <= INPUT);
    let mut body = vec![0; n];
    r.read_exact(&mut body).unwrap();
    (headers, body)
}
fn mock_request(url: &str) -> RequestBuilder {
    builder().https_only(false).build().unwrap().post(url)
}

#[test]
fn real_loopback_post_confirms_request_shape_and_bounded_stream_decoding() {
    let (url, t) = fixture(|mut s| {
        let (headers, body) = receive_request(&mut s);
        let h = headers.to_lowercase();
        assert!(h.starts_with("post /api/v1/chat/completions http/1.1"));
        assert!(h.contains(&format!("authorization: bearer {}", MOCK_KEY)));
        let b: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(b["model"], "fixture/model:one");
        assert_eq!(b["stream"], true);
        assert_eq!(b["max_tokens"], 4096);
        assert_eq!(b["n"], 1);
        assert_eq!(b["messages"][1]["content"], "example");
        assert!(b.get("tools").is_none());
        assert!(b.get("api_key").is_none());
        assert!(b.get("base_url").is_none());
        let stream = format!("{}{}data: [DONE]\n\n", event("আমি "), event("লিখি।"));
        write!(s,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n").unwrap();
        for b in stream.as_bytes().chunks(7) {
            s.write_all(b).unwrap();
        }
    });
    let result = post_chat(mock_request(&url), &input(), Duration::from_secs(3));
    t.join().unwrap();
    assert_eq!(result.unwrap().text, "আমি লিখি।");
}
#[test]
fn unauthorized_status_body_is_not_echoed_and_redirect_stops_at_first_call() {
    for (head, expect) in [
        (
            "401 Unauthorized\r\nContent-Type: application/json",
            "rejected this credential",
        ),
        (
            "302 Found\r\nLocation: /do-not-follow",
            "No credential was forwarded",
        ),
        (
            "200 OK\r\nContent-Type: application/json\r\nContent-Length: 99999999",
            "size limit",
        ),
        (
            "200 OK\r\nContent-Type: text/html",
            "unsupported response type",
        ),
    ] {
        let (url, t) = fixture(move |mut s| {
            receive_request(&mut s);
            write!(
                s,
                "HTTP/1.1 {head}\r\nConnection: close\r\n\r\nsensitive-nonexample-body"
            )
            .unwrap();
        });
        let result = post_chat(mock_request(&url), &input(), Duration::from_secs(2)).unwrap_err();
        t.join().unwrap();
        assert!(result.contains(expect));
        assert!(!result.contains("sensitive-nonexample-body"));
    }
}
#[test]
fn valid_json_fallback_and_echo_suppression_over_loopback() {
    for (reply, accepted) in [("literal text", true), (MOCK_KEY, false)] {
        let (url, t) = fixture(move |mut s| {
            receive_request(&mut s);
            let body = json!({"choices":[{"message":{"content":reply}}]});
            write!(s,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}").unwrap();
        });
        let result = post_chat(mock_request(&url), &input(), Duration::from_secs(3));
        t.join().unwrap();
        if accepted {
            assert_eq!(result.unwrap().text, reply);
        } else {
            assert!(!result.unwrap_err().contains(reply));
        }
    }
}
#[test]
fn absolute_deadline_expires_even_when_heartbeats_keep_arriving() {
    let (url, t) = fixture(|mut s| {
        receive_request(&mut s);
        write!(
            s,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        for _ in 0..50 {
            if s.write_all(b": keepalive\n\n").is_err() {
                return;
            }
            thread::sleep(Duration::from_millis(30));
        }
        let _ = s.write_all(format!("{}data: [DONE]\n\n", event("too late")).as_bytes());
    });
    let start = Instant::now();
    let outcome = post_chat(mock_request(&url), &input(), Duration::from_millis(450));
    let elapsed = start.elapsed();
    t.join().unwrap();
    assert!(outcome.is_err());
    assert!(
        elapsed < Duration::from_millis(1300),
        "request ignored its total deadline"
    );
}
#[test]
fn production_client_refuses_cleartext_without_connecting() {
    let client = builder().build().unwrap();
    let request = client.post("http://127.0.0.1:1/api/v1/chat/completions");
    assert!(post_chat(request, &input(), Duration::from_secs(1)).is_err());
}

#[test]
fn first_jsonl_delta_reaches_editor_before_gateway_finishes() {
    use std::sync::mpsc;
    let (seen, wait_for_editor) = mpsc::channel::<()>();
    let (url, thread) = fixture(move |mut s| {
        receive_request(&mut s);
        s.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
        )
        .unwrap();
        s.write_all(event("আমি ").as_bytes()).unwrap();
        s.flush().unwrap();
        // If the first line is not flushed live, no terminal response can arrive.
        wait_for_editor
            .recv_timeout(Duration::from_secs(2))
            .expect("editor did not see the first live delta");
        s.write_all(event("লিখি।").as_bytes()).unwrap();
        s.write_all(b"data: [DONE]\n\n").unwrap();
    });
    struct Editor {
        bytes: Vec<u8>,
        seen: Option<mpsc::Sender<()>>,
    }
    impl Write for Editor {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.bytes.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            if let Some(s) = self.seen.take() {
                let first: Value = serde_json::from_slice(&self.bytes).unwrap();
                assert_eq!(first["type"], "delta");
                assert_eq!(first["text"], "আমি ");
                s.send(()).unwrap();
            }
            Ok(())
        }
    }
    let mut editor = Editor {
        bytes: vec![],
        seen: Some(seen),
    };
    serve(&line(&envelope())[..], &mut editor, |i, emit| {
        super::post_chat(mock_request(&url), i, Duration::from_secs(3), emit)
    })
    .unwrap();
    thread.join().unwrap();
    let frames: Vec<Value> = std::str::from_utf8(&editor.bytes)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(frames.len() >= 2);
    assert_eq!(frames.last().unwrap()["text"], "আমি লিখি।");
    assert_eq!(frames.last().unwrap()["ok"], true);
    assert_eq!(frames.iter().filter(|v| v.get("ok").is_some()).count(), 1);
}

#[test]
fn preview_blocks_split_credentials_and_an_ambiguous_suffix() {
    // Overlapping prefix matters: a naive per-event string search would leak it.
    let mut preview = preview::Preview::new("abababcxyz");
    let mut chunks = Vec::new();
    let mut collect = |s: &str| {
        chunks.push(s.to_owned());
        Ok(())
    };
    let t = Instant::now();
    preview.update_at("yes 😊 aba", &mut collect, t).unwrap();
    preview
        .update_at("yes 😊 abababc", &mut collect, t + Duration::from_secs(1))
        .unwrap();
    assert_eq!(
        preview.update_at(
            "yes 😊 abababcxyz",
            &mut collect,
            t + Duration::from_secs(2)
        ),
        Err(preview::CREDENTIAL)
    );
    assert_eq!(chunks, vec!["yes 😊 "]);

    let mut preview = preview::Preview::new("abababcxyz");
    let mut chunks = Vec::new();
    let mut collect = |s: &str| {
        chunks.push(s.to_owned());
        Ok(())
    };
    preview.update_at("yes 😊 aba", &mut collect, t).unwrap();
    preview
        .update_at("yes 😊 abaQ", &mut collect, t + Duration::from_secs(1))
        .unwrap();
    assert_eq!(chunks.concat(), "yes 😊 abaQ");
}
#[test]
fn preview_batches_then_caps_frames_and_still_enforces_limits() {
    let mut preview = preview::Preview::new(MOCK_KEY);
    let mut chunks = Vec::new();
    let mut collect = |s: &str| {
        chunks.push(s.to_owned());
        Ok(())
    };
    let t = Instant::now();
    let mut whole = String::new();
    for i in 0..160 {
        whole.push('x');
        preview
            .update_at(&whole, &mut collect, t + Duration::from_millis(i * 100))
            .unwrap();
    }
    // Even after we stop emitting previews, a credential is still rejected.
    whole.push_str(MOCK_KEY);
    assert_eq!(
        preview.update_at(&whole, &mut collect, t + Duration::from_secs(18)),
        Err(preview::CREDENTIAL)
    );
    assert_eq!(chunks.len(), 64);
    let mut preview = preview::Preview::new(MOCK_KEY);
    let mut chunks = Vec::new();
    let mut collect = |s: &str| {
        chunks.push(s.to_owned());
        Ok(())
    };
    preview.update_at("a", &mut collect, t).unwrap();
    preview
        .update_at("ab", &mut collect, t + Duration::from_millis(1))
        .unwrap();
    let s = format!("ab{}", "z".repeat(520));
    preview
        .update_at(&s, &mut collect, t + Duration::from_millis(2))
        .unwrap();
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks.concat(), s);
    let over = format!("{}{}", event(&"x".repeat(24 * 1024)), event("x"));
    assert_eq!(
        wire::stream_with(over.as_bytes(), |_| Ok(())).unwrap_err(),
        wire::LARGE
    );
}

#[test]
fn a_closed_preview_pipe_aborts_reading_without_committing_partial_text() {
    let (url, t) = fixture(|mut s| {
        receive_request(&mut s);
        s.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
        )
        .unwrap();
        s.write_all(event("first").as_bytes()).unwrap();
        s.flush().unwrap();
        // No terminal frame is sent. The client must release the connection now
        // rather than leaving inference running locally until its transport timeout.
        let mut byte = [0; 1];
        match s.read(&mut byte) {
            Ok(0) => (),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted
                ) => {}
            other => panic!("expected closed preview socket, got {other:?}"),
        }
    });
    let mut sent = 0;
    let result = super::post_chat(
        mock_request(&url),
        &input(),
        Duration::from_secs(5),
        &mut |_| {
            sent += 1;
            Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "synthetic disconnect",
            ))
        },
    );
    t.join().unwrap();
    assert_eq!(sent, 1);
    assert!(result.unwrap_err().contains("editor stopped"));
}

#[test]
fn provisional_output_is_followed_by_one_error_on_incomplete_stream() {
    let (url, t) = fixture(|mut s| {
        receive_request(&mut s);
        s.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
        )
        .unwrap();
        s.write_all(event("uncommitted").as_bytes()).unwrap();
    });
    let mut out = Vec::new();
    serve(&line(&envelope())[..], &mut out, |i, emit| {
        super::post_chat(mock_request(&url), i, Duration::from_secs(3), emit)
    })
    .unwrap();
    t.join().unwrap();
    let frames: Vec<Value> = std::str::from_utf8(&out)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["type"], "delta");
    assert_eq!(frames[1]["ok"], false);
    assert!(frames[1].get("text").is_none());
}
