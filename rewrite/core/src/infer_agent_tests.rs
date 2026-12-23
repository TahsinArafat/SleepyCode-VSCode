use super::*;
use std::{io::BufReader, net::TcpListener, thread, time::Duration};

const KEY: &str = "synthetic-account-token-not-live";
fn req(steps: Value) -> Value {
    json!({"request":{"base_url":super::super::BASE,"api_key":KEY,"model":"fixture/chat","messages":[
        {"role":"system","content":"Chat has no tools."},{"role":"user","content":"Read the fixture."}
    ]},"steps":steps})
}
fn raw(v: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(v).unwrap();
    bytes.push(b'\n');
    bytes
}
fn call(id: &str, name: &str, path: &str) -> Value {
    json!({"id":id,"name":name,"path":path})
}
fn step(id: &str, name: &str, path: &str, r: Value) -> Value {
    json!({"call":call(id,name,path),"result":r})
}
fn tool_json(id: &str, name: &str, args: &str) -> Value {
    json!({
        "choices":[{"index":0,"message":{"role":"assistant","content":null,"tool_calls":[{
            "id":id,"type":"function","function":{"name":name,"arguments":args}
        }]},"finish_reason":"tool_calls"}]
    })
}
fn frame(v: Value) -> String {
    format!("data: {v}\n\n")
}
fn delta(v: Value, finish: Value) -> String {
    frame(json!({"choices":[{"index":0,"delta":v,"finish_reason":finish}]}))
}
fn finish() -> String {
    delta(json!({}), json!("tool_calls")) + "data: [DONE]\n\n"
}
fn list_frag() -> String {
    delta(
        json!({"tool_calls":[{"index":0,"id":"call_list123","type":"function","function":{"name":LIST,"arguments":"{\"path\":"}}]}),
        Value::Null,
    )
}
fn args_frag(s: &str) -> String {
    delta(
        json!({"tool_calls":[{"index":0,"function":{"arguments":s}}]}),
        Value::Null,
    )
}
fn output(r: &[u8], send: impl FnOnce(&Request, &mut Emit<'_>) -> Outcome) -> Value {
    let mut o = Vec::new();
    serve(r, &mut o, send).unwrap();
    serde_json::from_str(String::from_utf8(o).unwrap().lines().last().unwrap()).unwrap()
}
#[test]
fn fragmented_sse_and_complete_json_return_only_validated_tool() {
    let s = list_frag() + &args_frag("\"src\"}") + &finish();
    let mut seen = 0;
    match parse_stream(s.as_bytes(), KEY, &mut |_| {
        seen += 1;
        Ok(())
    })
    .unwrap()
    {
        Reply::Tool(t) => assert_eq!(json!(t), call("call_list123", LIST, "src")),
        _ => panic!("not a tool"),
    }
    assert_eq!(seen, 0);
    let j = tool_json("call_readBengali", READ, r#"{"path":"README বাংলা.txt"}"#);
    assert!(
        matches!(parse_json(raw(&j).as_slice(),KEY),Ok(Reply::Tool(c)) if c.path=="README বাংলা.txt")
    );
    let j = tool_json("call_root", LIST, r#"{"path":"."}"#);
    assert!(matches!(parse_json(raw(&j).as_slice(),KEY),Ok(Reply::Tool(c)) if c.path=="."));
}
#[test]
fn malformed_tool_calls_never_cross_the_wire() {
    for args in [
        r#"{"path":"/etc/passwd"}"#,
        r#"{"path":"src/../../a"}"#,
        r#"{"path":"other\u202ehere.txt"}"#,
        r#"{"path":"src/.env"}"#,
        r#"{"path":"a","path":"b"}"#,
        r#"{"path":"src","command":"anything"}"#,
        r#"{"path":"https://else.invalid/a"}"#,
        r#"{"path":null}"#,
        r#"{"path":"."}"#,
    ] {
        let f = tool_json("a", READ, args);
        assert!(parse_json(raw(&f).as_slice(), KEY).is_err(), "{args}");
    }
    for name in [
        "shell",
        "network",
        "write_workspace_file",
        "",
        "Read_Workspace_File",
    ] {
        assert!(parse_json(
            raw(&tool_json("a", name, r#"{"path":"safe.txt"}"#)).as_slice(),
            KEY
        )
        .is_err());
    }
    let mut bad = tool_json("bad\nid", READ, r#"{"path":"safe.txt"}"#);
    assert!(parse_json(raw(&bad).as_slice(), KEY).is_err());
    bad["choices"][0]["message"]["tool_calls"][0]["id"] = json!(KEY);
    assert!(parse_json(raw(&bad).as_slice(), KEY).is_err());
    let bad = tool_json(
        "valid",
        READ,
        &json!({"path":format!("key-{KEY}.txt")}).to_string(),
    );
    assert!(parse_json(raw(&bad).as_slice(), KEY).is_err());

    let mut mislabeled = tool_json("valid", READ, r#"{"path":"safe.txt"}"#);
    mislabeled["choices"][0]["message"]["role"] = json!("tool");
    assert!(parse_json(raw(&mislabeled).as_slice(), KEY).is_err());
    mislabeled["choices"][0]["message"]["role"] = json!("assistant");
    mislabeled["choices"][0]["message"]["tool_calls"][0]["type"] = Value::Null;
    assert!(parse_json(raw(&mislabeled).as_slice(), KEY).is_err());

    let unknown_index = delta(
        json!({"tool_calls":[{"index":1,"function":{"arguments":"\"src\"}"}}]}),
        Value::Null,
    );
    let other_id = delta(
        json!({"tool_calls":[{"index":0,"id":"different","function":{"arguments":"\"src\"}"}}]}),
        Value::Null,
    );
    let other_name = delta(
        json!({"tool_calls":[{"index":0,"function":{"name":READ,"arguments":"\"src\"}"}}]}),
        Value::Null,
    );
    let parallel = delta(json!({"tool_calls":[{"index":0},{"index":1}]}), Value::Null);
    let legacy = delta(
        json!({"function_call":{"name":READ,"arguments":"{}"}}),
        json!("function_call"),
    );
    let large = args_frag(&"x".repeat(ARG_BYTES));
    let stop = delta(json!({}), json!("stop"));
    for tail in [
        &unknown_index,
        &other_id,
        &other_name,
        &parallel,
        &legacy,
        &large,
        &stop,
    ] {
        assert!(parse_stream(
            (list_frag() + tail + &finish()).as_bytes(),
            KEY,
            &mut |_| Ok(())
        )
        .is_err());
    }
    assert!(parse_stream(
        (list_frag() + &args_frag("\"src\"}") + "data: [DONE]\n\n").as_bytes(),
        KEY,
        &mut |_| Ok(())
    )
    .is_err());
    assert!(parse_stream(
        (list_frag() + &args_frag("\"src\"}")).as_bytes(),
        KEY,
        &mut |_| Ok(())
    )
    .is_err());
}
#[test]
fn distinguishes_parallel_refusals_and_stream_failures_without_emitting_a_tool_or_raw_body() {
    let cases = [
        (
            frame(json!({"error":{"message":"fictional untrusted provider body"}})),
            STREAM_ERROR,
        ),
        (frame(json!({"usage":{"total_tokens":9}})), BAD_STREAM),
        ("data: [malformed json]\n\n".to_owned(), BAD_STREAM),
        (
            frame(json!({"choices":[{"index":0,"delta":{}},{"index":1,"delta":{}}]})),
            BAD_STREAM,
        ),
        (
            delta(json!({"tool_calls":[{"index":0},{"index":1}]}), Value::Null),
            TOOL_SLOTS,
        ),
        (
            delta(json!({"tool_calls":[{"index":1}]}), Value::Null),
            TOOL_SLOTS,
        ),
        (
            list_frag() + &delta(json!({}), json!("length")),
            INCOMPLETE_TOOL,
        ),
    ];
    for (s, reason) in cases {
        let reply = output(&raw(&req(json!([]))), |_, emit| {
            parse_stream(s.as_bytes(), KEY, emit)
        });
        assert_eq!(reply, json!({"ok":false,"error":reason}));
    }
}

#[test]
fn validates_steps_and_builds_exact_correlated_protocol() {
    let steps = json!([
        step("c1", LIST, ".", json!({"status":"approved","text":"src/"})),
        step("c2", READ, "src/example.txt", json!({"status":"denied"}))
    ]);
    let q = read_input(raw(&req(steps)).as_slice()).unwrap();
    let b: Value = serde_json::from_slice(&body(&q)).unwrap();
    assert_eq!(b["tools"].as_array().unwrap().len(), 4);
    assert_eq!(b["tool_choice"], "auto");
    assert!(b.get("n").is_none(), "default one choice is implicit");
    assert!(
        b.get("parallel_tool_calls").is_none(),
        "no unverified provider parameter"
    );
    let msgs = b["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 6);
    assert!(!msgs[0]["content"]
        .as_str()
        .unwrap()
        .contains("Chat has no tools."));
    assert_eq!(msgs[2]["tool_calls"][0]["id"], "c1");
    assert_eq!(
        msgs[2]["tool_calls"][0]["function"]["arguments"],
        r#"{"path":"."}"#
    );
    assert_eq!(msgs[3]["role"], "tool");
    assert_eq!(msgs[3]["tool_call_id"], "c1");
    assert_eq!(
        serde_json::from_str::<Value>(msgs[3]["content"].as_str().unwrap()).unwrap()["data"],
        "src/"
    );
    assert_eq!(msgs[5]["tool_call_id"], "c2");
    assert_eq!(
        serde_json::from_str::<Value>(msgs[5]["content"].as_str().unwrap()).unwrap()["status"],
        "denied"
    );
    for steps in [
        json!([step(
            "c1",
            LIST,
            ".",
            json!({"status":"denied","text":"hidden"})
        )]),
        json!([step(
            "c1",
            LIST,
            ".",
            json!({"status":"approved","text":KEY})
        )]),
        json!([step(
            "c1",
            LIST,
            ".",
            json!({"status":"approved","text":"a".repeat(RESULT_BYTES+1)})
        )]),
        json!([
            step("c1", LIST, ".", json!({"status":"denied"})),
            step("c1", READ, "src/a", json!({"status":"denied"}))
        ]),
        json!([
            step("c1", LIST, ".", json!({"status":"denied"})),
            step("c2", LIST, ".", json!({"status":"denied"}))
        ]),
    ] {
        assert_eq!(
            output(&raw(&req(steps)), |_, _| panic!(
                "invalid input must not send"
            ))["error"],
            INPUT_ERR
        );
    }
    assert_eq!(
        output(
            &(raw(&req(json!([])))
                .into_iter()
                .chain([b'\n'])
                .collect::<Vec<_>>()),
            |_, _| panic!("extra input")
        )["error"],
        INPUT_ERR
    );
}
#[test]
fn round_cap_and_repeat_cannot_emit_action() {
    let one = step("c1", LIST, ".", json!({"status":"denied"}));
    let two = step(
        "c2",
        READ,
        "src/x.txt",
        json!({"status":"approved","text":"x"}),
    );
    let three = step("c3", LIST, "src", json!({"status":"unavailable"}));
    let request = raw(&req(json!([one, two, three])));
    let x = output(&request, |r, _| {
        let b: Value = serde_json::from_slice(&body(r)).unwrap();
        assert_eq!(b["tool_choice"], "none");
        Ok(Reply::Tool(Call {
            id: "next".into(),
            name: Name::ReadWorkspaceFile,
            path: "x.txt".into(),
            query: None,
        }))
    });
    assert_eq!(x["error"], LIMIT);
    let request = raw(&req(json!([step(
        "c1",
        LIST,
        ".",
        json!({"status":"denied"})
    )])));
    let x = output(&request, |_, _| {
        Ok(Reply::Tool(Call {
            id: "new_id".into(),
            name: Name::ListWorkspaceDirectory,
            path: ".".into(),
            query: None,
        }))
    });
    assert_eq!(x["error"], BAD);
}
fn fixture<F>(serve: F) -> (String, thread::JoinHandle<()>)
where
    F: FnOnce(String, Value) -> String + Send + 'static,
{
    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    socket.set_nonblocking(true).unwrap();
    let addr = socket.local_addr().unwrap();
    let task = thread::spawn(move || {
        let start = std::time::Instant::now();
        loop {
            match socket.accept() {
                Ok((mut stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(4)))
                        .unwrap();
                    let mut r = BufReader::new(&mut stream);
                    let mut header = String::new();
                    loop {
                        let mut s = String::new();
                        r.read_line(&mut s).unwrap();
                        assert!(!s.is_empty());
                        if s == "\r\n" {
                            break;
                        }
                        header.push_str(&s);
                    }
                    let n = header
                        .lines()
                        .find_map(|s| {
                            s.to_ascii_lowercase()
                                .strip_prefix("content-length: ")
                                .map(str::to_owned)
                        })
                        .unwrap()
                        .parse()
                        .unwrap();
                    let mut body = vec![0; n];
                    r.read_exact(&mut body).unwrap();
                    let response = serve(header, serde_json::from_slice(&body).unwrap());
                    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",response.len(),response).unwrap();
                    break;
                }
                Err(e)
                    if e.kind() == io::ErrorKind::WouldBlock
                        && start.elapsed() < Duration::from_secs(4) =>
                {
                    thread::sleep(Duration::from_millis(3))
                }
                Err(e) => panic!("fixture server did not accept: {e}"),
            }
        }
    });
    (format!("http://{addr}/api/v1/chat/completions"), task)
}
#[test]
fn native_tool_round_trip_against_loopback_gateway() {
    fn run(
        request: &[u8],
        gateway: impl FnOnce(String, Value) -> String + Send + 'static,
    ) -> Value {
        let (uri, task) = fixture(gateway);
        let got = output(request, |q, emit| {
            let req = reqwest::blocking::Client::builder()
                .http1_only()
                .no_proxy()
                .build()
                .unwrap()
                .post(uri);
            let (response, sse) =
                response_body(req, &q.request.api_key, body(q), Duration::from_secs(4))?;
            assert!(sse);
            parse_stream(response, &q.request.api_key, emit)
        });
        task.join().unwrap();
        got
    }
    let first = run(&raw(&req(json!([]))), |header, b| {
        assert!(header.starts_with("POST /api/v1/chat/completions HTTP/1.1"));
        assert!(header.contains(KEY));
        assert_eq!(b["tool_choice"], "auto");
        list_frag() + &args_frag("\"src\"}") + &finish()
    });
    let call = first["tool"].clone();
    assert_eq!(call["name"], LIST);
    let result = run(
        &raw(&req(
            json!([{"call":call,"result":{"status":"approved","text":"main.txt"}}]),
        )),
        |_, b| {
            let m = b["messages"].as_array().unwrap();
            assert_eq!(m[2]["role"], "assistant");
            assert_eq!(m[2]["tool_calls"][0]["id"], "call_list123");
            assert_eq!(m[3]["role"], "tool");
            assert_eq!(m[3]["tool_call_id"], "call_list123");
            assert!(m[3]["content"].as_str().unwrap().contains("main.txt"));
            // Complete answer in the same frame as stop (not a provisional-only success).
            delta(
                json!({"content":"The workspace lists main.txt."}),
                json!("stop"),
            ) + "data: [DONE]\n\n"
        },
    );
    assert_eq!(result["text"], "The workspace lists main.txt.");
}

fn specialist(role: &str, steps: Value) -> Value {
    let mut v = req(steps);
    v["profile"] = json!(role);
    v["request"]["messages"] = json!([{"role":"user","content":"Inspect one fictional fixture."}]);
    v
}
#[test]
fn specialist_refuses_implicit_parent_history_or_null_role_before_provider_access() {
    let mut null_role = req(json!([]));
    null_role["profile"] = Value::Null;
    assert_eq!(
        output(&raw(&null_role), |_, _| panic!(
            "null profile must not dispatch"
        ))["error"],
        INPUT_ERR
    );
    for messages in [
        json!([{"role":"system","content":"ambient instruction"},{"role":"user","content":"My task"}]),
        json!([{"role":"user","content":"old prompt"},{"role":"assistant","content":"ambient result"},{"role":"user","content":"My task"}]),
        json!([{"role":"user","content":"unconfirmed task\nwith another line"}]),
        json!([{"role":"user","content":"x".repeat(4097)}]),
    ] {
        let mut v = specialist("explore", json!([]));
        v["request"]["messages"] = messages;
        assert_eq!(
            output(&raw(&v), |_, _| panic!("extra child context dispatched"))["error"],
            INPUT_ERR
        );
    }
    let e = specialist("explore", json!([]));
    let authorized = read_input(raw(&e).as_slice()).unwrap();
    let body: Value = serde_json::from_slice(&body(&authorized)).unwrap();
    assert_eq!(body["messages"].as_array().unwrap().len(), 2);
    assert_eq!(body["messages"][1]["role"], "user");
    // Ordinary Agent deliberately retains backwards-compatible transcript support.
    assert!(read_input(raw(&req(json!([]))).as_slice()).is_ok());
}
#[test]
fn fixed_specialists_do_not_inherit_another_roles_tools() {
    for (role, allowed) in [("plan", 0), ("explore", 3), ("review", 2)] {
        let q = specialist(role, json!([]));
        let input = read_input(raw(&q).as_slice()).unwrap();
        let body: Value = serde_json::from_slice(&body(&input)).unwrap();
        if allowed == 0 {
            assert!(body.get("tools").is_none() && body.get("tool_choice").is_none());
        } else {
            assert_eq!(body["tools"].as_array().unwrap().len(), allowed);
        }
        if role == "review" {
            assert_eq!(body["tools"][0]["function"]["name"], READ);
        }
        if role != "explore" {
            let result = output(&raw(&q), |_, _| {
                Ok(Reply::Tool(Call {
                    id: "forbidden".into(),
                    name: Name::ListWorkspaceDirectory,
                    path: "src".into(),
                    query: None,
                }))
            });
            assert_eq!(result["error"], BAD);
        }
    }
    let mut bogus = req(json!([]));
    bogus["profile"] = json!("anything");
    assert_eq!(
        output(&raw(&bogus), |_, _| panic!(
            "unknown role reached the provider"
        ))["error"],
        INPUT_ERR
    );
    let stale = specialist(
        "review",
        json!([step("wrong", LIST, ".", json!({"status":"denied"}))]),
    );
    assert_eq!(
        output(&raw(&stale), |_, _| panic!(
            "foreign tool entered prior steps"
        ))["error"],
        INPUT_ERR
    );
}

#[test]
fn literal_query_participates_in_fixed_schemas_and_correlated_rounds() {
    let args = r#"{"path":"src","query":"বাংলা.[x]"}"#;
    let accepted = parse_json(raw(&tool_json("search_1", SEARCH, args)).as_slice(), KEY).unwrap();
    let Reply::Tool(search) = accepted else {
        panic!("expected tool");
    };
    assert_eq!(search.query.as_deref(), Some("বাংলা.[x]"));
    let next = raw(&specialist(
        "explore",
        json!([{"call":search,"result":{"status":"approved","text":"one reviewed match"}}]),
    ));
    let query = read_input(next.as_slice()).unwrap();
    let out: Value = serde_json::from_slice(&body(&query)).unwrap();
    let replay: Value = serde_json::from_str(
        out["messages"][2]["tool_calls"][0]["function"]["arguments"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(replay, json!({"path":"src","query":"বাংলা.[x]"}));
    assert_eq!(out["messages"][3]["tool_call_id"], "search_1");
    assert_eq!(
        out["tools"][2]["function"]["parameters"]["required"],
        json!(["path", "query"])
    );
    for (name, args) in [
        (SEARCH, r#"{"path":"src"}"#),
        (SEARCH, r#"{"path":"src","query":null}"#),
        (SEARCH, r#"{"path":"src","query":"   "}"#),
        (SEARCH, r#"{"path":"src","query":"line\nbreak"}"#),
        (SEARCH, r#"{"path":"src","query":"a","query":"b"}"#),
        (DIAGNOSTICS, r#"{"path":"."}"#),
        (DIAGNOSTICS, r#"{"path":"src/a.ts","query":"unexpected"}"#),
        (READ, r#"{"path":"src/a.ts","query":null}"#),
    ] {
        assert!(
            parse_json(raw(&tool_json("x", name, args)).as_slice(), KEY).is_err(),
            "{args}"
        );
    }
    for (role, foreign) in [
        ("plan", SEARCH),
        ("review", SEARCH),
        ("explore", DIAGNOSTICS),
    ] {
        let tool = Call {
            id: "wrong_role".into(),
            name: Name::parse(foreign).unwrap(),
            path: "src/ok.ts".into(),
            query: (foreign == SEARCH).then_some("synthetic".into()),
        };
        assert_eq!(
            output(&raw(&specialist(role, json!([]))), |_, _| Ok(Reply::Tool(
                tool
            )))["error"],
            BAD
        );
    }
}
