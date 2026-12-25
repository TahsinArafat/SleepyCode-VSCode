use super::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Cursor};
use std::net::{TcpListener, TcpStream};
use std::thread::{self, JoinHandle};
use std::time::Instant;

const DEVICE: &str = "01234567-89ab-4cde-8f01-23456789abcd";
const USER: &str = "AB-CDEFG";
const ACCESS: &str = "fixture-access.header.signature";
const REFRESH: &str = "fixture-refresh-only";
const PREVIOUS: &str = "fixture-previous-refresh";
const VERIFY: &str = "https://www.sleepyai.org/auth/device";
const WAIT: Duration = Duration::from_secs(2);

fn input(v: Value) -> Intent {
    let line = format!("{v}\n");
    wire::read_intent(line.as_bytes()).expect("valid fixture input")
}
fn decoded(result: Result<Good>) -> Value {
    let frame = encode(result);
    assert!(frame.len() <= wire::OUTPUT_BYTES);
    assert_eq!(frame.last(), Some(&b'\n'));
    assert_eq!(frame.iter().filter(|&&b| b == b'\n').count(), 1);
    serde_json::from_slice(&frame).expect("single JSONL reply")
}
fn start_body() -> Value {
    json!({
        "device_code": DEVICE,
        "user_code": USER,
        "verification_uri": VERIFY,
        "verification_uri_complete": format!("{VERIFY}?code={USER}"),
        "expires_in": 600,
        "interval": 5
    })
}
// Sanitized a2c908d dashboard response reconstructed from the tracked
// deployment path: external HTTPS -> internal Nginx HTTP -> dashboard.
// No actual device grant or account data was requested.
const PROXY_VERIFY: &str = "http://www.sleepyai.org/auth/device";
fn deployed_proxy_start_body() -> Value {
    let mut v = start_body();
    v["verification_uri"] = json!(PROXY_VERIFY);
    v["verification_uri_complete"] = json!(format!("{PROXY_VERIFY}?code={USER}"));
    v
}

#[test]
fn deployed_proxy_metadata_normalizes_without_navigation_urls() {
    let (out, request) = fixture(
        "200 OK",
        "application/json; charset=utf-8",
        deployed_proxy_start_body().to_string(),
    )
    .request(input(json!({"op":"start"})));
    assert_eq!(request.line, "POST /api/auth/oauth/device HTTP/1.1");
    assert!(!request.headers.contains_key("authorization"));
    assert_eq!(
        out,
        json!({"ok":true,"deviceCode":DEVICE,"userCode":USER,"expiresIn":600,"interval":5})
    );
    assert!(out.get("verificationUri").is_none());
    assert!(out.get("verificationUriComplete").is_none());
}

fn token_body() -> Value {
    json!({
        "access_token": ACCESS,
        "token_type": "Bearer",
        "refresh_token": REFRESH,
        "expires_in": 3600,
        "endpoint": "https://fixture.invalid/not-used-as-a-gateway"
    })
}

#[test]
fn only_one_bounded_camelcase_intent() {
    assert!(matches!(
        input(json!({"op":"poll","deviceCode":DEVICE})),
        Intent::Poll { .. }
    ));
    for line in [
        "{\"op\":\"start\"}",
        "{\"op\":\"start\"}\n\n",
        "{\"op\":\"start\"}\n{\"op\":\"start\"}\n",
        "{\"op\":\"start\",\"baseUrl\":\"https://fixture.invalid\"}\n",
        "{\"op\":\"start\",\"clientId\":\"sc-rust-preview\"}\n",
        "{\"op\":\"refresh\",\"refresh_token\":\"fixture\"}\n",
        "{\"op\":\"models\",\"accessToken\":\"bad\\nheader\"}\n",
        "{\"op\":\"poll\",\"deviceCode\":\"invalid\"}\n",
        "{\"op\":\"models\",\"accessToken\":\"\"}\n",
        "{\"op\":\"poll\",\"deviceCode\":\"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\",\"extra\":true}\n",
        "{\"op\":\"wrong\"}\n",
    ] {
        assert!(matches!(wire::read_intent(line.as_bytes()), Err(Fault::Invalid)));
    }
    let mut exact = b"{\"op\":\"start\"}".to_vec();
    exact.resize(wire::INPUT_BYTES - 1, b' ');
    exact.push(b'\n');
    assert!(matches!(
        wire::read_intent(exact.as_slice()),
        Ok(Intent::Start {})
    ));
    let mut extra = exact.clone();
    extra.insert(20, b' ');
    assert!(matches!(
        wire::read_intent(extra.as_slice()),
        Err(Fault::Invalid)
    ));
    let long = format!(
        "{{\"op\":\"models\",\"accessToken\":\"{}\"}}\n",
        "a".repeat(4097)
    );
    assert!(matches!(
        wire::read_intent(long.as_bytes()),
        Err(Fault::Invalid)
    ));
}

#[test]
fn canonical_device_link_and_timing_are_not_taken_on_trust() {
    let v = start_body();
    assert_eq!(
        decoded(wire::started(v.to_string().as_bytes()).map(Good::Started)),
        json!({"ok":true,"deviceCode":DEVICE,"userCode":USER,"expiresIn":600,"interval":5})
    );
    for (field, unsafe_or_invalid) in [
        (
            "verification_uri",
            json!("https://fixture.invalid/auth/device"),
        ),
        (
            "verification_uri",
            json!("http://www.sleepyai.org/auth/device"),
        ),
        (
            "verification_uri_complete",
            json!("https://fixture.invalid/auth/device?code=AB-CDEFG"),
        ),
        (
            "verification_uri_complete",
            json!("https://www.sleepyai.org/auth/device?code=AB-CDEFG&more=1"),
        ),
        (
            "verification_uri_complete",
            json!("https://www.sleepyai.org/auth/device?code=AB-XYZ23"),
        ),
        (
            "verification_uri_complete",
            json!("https://www.sleepyai.org/auth/device?code=AB-CDEFG#fragment"),
        ),
        (
            "verification_uri_complete",
            json!("https://www.sleepyai.org/not-auth/device?code=AB-CDEFG"),
        ),
        ("user_code", json!("AB-CDEFG\n")),
        ("interval", json!(0)),
        ("expires_in", json!(1)),
        ("device_code", json!("not-a-device-code")),
    ] {
        let mut invalid = v.clone();
        invalid[field] = unsafe_or_invalid;
        assert!(matches!(
            wire::started(invalid.to_string().as_bytes()),
            Err(Fault::Invalid)
        ));
    }
}

#[test]
fn proxy_metadata_exception_does_not_accept_aliases_or_retarget_the_browser() {
    for (base, complete) in [
        (PROXY_VERIFY, format!("{VERIFY}?code={USER}")),
        (VERIFY, format!("{PROXY_VERIFY}?code={USER}")),
        (
            PROXY_VERIFY,
            format!("{PROXY_VERIFY}?code={USER}&ignored=1"),
        ),
        (PROXY_VERIFY, format!("{PROXY_VERIFY}?code={USER}#fragment")),
        (PROXY_VERIFY, format!("{PROXY_VERIFY}?code=BA-QA235")),
        (
            "http://sleepyai.org/auth/device",
            format!("http://sleepyai.org/auth/device?code={USER}"),
        ),
        (
            "http://www.sleepyai.org:80/auth/device",
            format!("http://www.sleepyai.org:80/auth/device?code={USER}"),
        ),
        (
            "http://fixture.invalid/auth/device",
            format!("http://fixture.invalid/auth/device?code={USER}"),
        ),
        (
            "http://visitor@www.sleepyai.org/auth/device",
            format!("http://visitor@www.sleepyai.org/auth/device?code={USER}"),
        ),
        (
            "http://www.sleepyai.org/auth/other",
            format!("http://www.sleepyai.org/auth/other?code={USER}"),
        ),
    ] {
        let mut v = start_body();
        v["verification_uri"] = json!(base);
        v["verification_uri_complete"] = json!(complete);
        assert!(matches!(
            wire::started(v.to_string().as_bytes()),
            Err(Fault::Invalid)
        ));
    }
}

#[test]
fn bounded_normalized_tokens_ignore_returned_endpoint_and_secret_echoes() {
    let mut v = token_body();
    v["email"] = json!(" demo@example.invalid ");
    v["tier"] = json!("Pro");
    let out = decoded(wire::tokens(v.to_string().as_bytes(), &[PREVIOUS]).map(Good::Tokens));
    assert_eq!(
        out,
        json!({"ok":true,"accessToken":ACCESS,"refreshToken":REFRESH,"expiresIn":3600,"label":"demo@example.invalid","plan":"Pro"})
    );

    v["email"] = json!(format!("Echoed {PREVIOUS}"));
    v["tier"] = json!(format!("Echoed {ACCESS}"));
    let out = decoded(wire::tokens(v.to_string().as_bytes(), &[PREVIOUS]).map(Good::Tokens));
    assert_eq!(
        out,
        json!({"ok":true,"accessToken":ACCESS,"refreshToken":REFRESH,"expiresIn":3600})
    );

    v["token_type"] = json!("Basic");
    assert_eq!(
        decoded(wire::tokens(v.to_string().as_bytes(), &[]).map(Good::Tokens)),
        json!({"ok":false,"error":"invalid"})
    );
}

#[test]
fn only_auth_account_chat_ids_are_returned_and_catalog_is_bounded() {
    let data = json!({"object":"list","data":[
        {"id":"provider/good@1","modelId":"provider/good@1","name":"বাংলা chat","modelType":"chat-completion","runnable":true},
        {"id":"provider/good@1","name":"Duplicate","modelType":"chat-completion","runnable":true},
        {"id":"provider/anthropic","name":"Choice","modelType":"anthropic-responses","runnable":true},
        {"id":"provider/embedding","modelType":"embeddings","runnable":true},
        {"id":"provider/quota","modelType":"chat-completion","runnable":false},
        {"id":"provider/unknown","modelType":"chat-completion"},
        {"id":"provider/unclear","runnable":true},
        {"id":"invalid id","modelType":"chat-completion","runnable":true},
        {"id":"provider/a","modelId":"provider/b","modelType":"chat-completion","runnable":true},
        {"id":ACCESS,"modelType":"chat-completion","runnable":true},
        {"id":"provider/label-echo","name":ACCESS,"modelType":"chat-completion","runnable":true},
        null
    ]});
    let wrap = |data: Value| {
        decoded(
            wire::models(data.to_string().as_bytes(), ACCESS).map(|models| Good::Models { models }),
        )
    };
    assert_eq!(
        wrap(data),
        json!({"ok":true,"models":[
            {"id":"provider/good@1","label":"বাংলা chat"},
            {"id":"provider/anthropic","label":"Choice"},
            {"id":"provider/label-echo"}
        ]})
    );
    assert_eq!(
        wrap(json!({"object":"list","data":[]})),
        json!({"ok":true,"models":[]})
    );
    assert_eq!(
        wrap(json!({"object":"public","data":[]})),
        json!({"ok":false,"error":"invalid"})
    );

    let many: Vec<_> = (0..160)
        .map(|i| json!({"id":format!("model-{i:03}-{}", "Z".repeat(118)), "name": "\"".repeat(128), "modelType":"chat-completion","runnable":true}))
        .collect();
    let catalog = wrap(json!({"object":"list","data":many}));
    assert_eq!(catalog["models"].as_array().unwrap().len(), 128);
    assert!(catalog["models"][127]["id"]
        .as_str()
        .unwrap()
        .starts_with("model-127-"));
}

struct Fixture {
    origin: String,
    accepted: JoinHandle<Observed>,
}
struct Observed {
    line: String,
    headers: BTreeMap<String, String>,
    body: Value,
}
impl Fixture {
    fn request(self, intent: Intent) -> (Value, Observed) {
        let result = self.exchange(intent);
        (decoded(result.0), result.1)
    }
    fn exchange(self, intent: Intent) -> (Result<Good>, Observed) {
        let start = self.origin.clone() + "/api/auth/oauth/device";
        let poll = self.origin.clone() + "/api/auth/oauth/device/token";
        let refresh = self.origin.clone() + "/api/auth/token/refresh";
        let models = self.origin.clone() + "/api/v1/models";
        let usage = self.origin + "/api/usage?days=30";
        let routes = Routes {
            start: &start,
            poll: &poll,
            refresh: &refresh,
            models: &models,
            usage: &usage,
        };
        let client = client_builder()
            .https_only(false)
            .timeout(WAIT)
            .build()
            .unwrap();
        let result = dispatch(&client, &routes, intent);
        (
            result,
            self.accepted.join().expect("loopback fixture completed"),
        )
    }
}

fn fixture(code: &'static str, mime: &'static str, body: String) -> Fixture {
    raw_fixture(format!("HTTP/1.1 {code}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()))
}
fn raw_fixture(reply: String) -> Fixture {
    fixture_with(move |socket| socket.write_all(reply.as_bytes()).unwrap())
}
fn fixture_with(reply: impl FnOnce(&mut TcpStream) + Send + 'static) -> Fixture {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let accepted = thread::spawn(move || {
        let stop = Instant::now() + WAIT;
        let sock = loop {
            match listener.accept() {
                Ok((sock, _)) => break sock,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock && Instant::now() < stop => {
                    thread::sleep(Duration::from_millis(1))
                }
                Err(e) => panic!("fixture was not called: {}", e.kind()),
            }
        };
        // Some Unix systems inherit O_NONBLOCK from the listener: under load
        // accept can precede the first client header. Our bounded blocking
        // observer must wait for bytes rather than treating EAGAIN as a failure.
        sock.set_nonblocking(false).unwrap();
        sock.set_read_timeout(Some(WAIT)).unwrap();
        sock.set_write_timeout(Some(WAIT)).unwrap();
        let mut input = BufReader::new(sock);
        let observed = observe(&mut input);
        reply(input.get_mut());
        observed
    });
    Fixture { origin, accepted }
}
fn observe(input: &mut BufReader<TcpStream>) -> Observed {
    let mut lines = Vec::new();
    let mut spent = 0usize;
    loop {
        let mut line = String::new();
        spent += input.by_ref().take(8193).read_line(&mut line).unwrap();
        assert!(spent <= 8192 && line.ends_with("\r\n"));
        if line == "\r\n" {
            break;
        }
        lines.push(line.trim_end().to_owned());
    }
    let line = lines.remove(0);
    let headers: BTreeMap<_, _> = lines
        .iter()
        .map(|s| {
            let (k, v) = s.split_once(':').unwrap();
            (k.to_ascii_lowercase(), v.trim().to_owned())
        })
        .collect();
    let body_bytes = headers
        .get("content-length")
        .map_or(0, |v| v.parse::<usize>().unwrap());
    assert!(body_bytes <= wire::INPUT_BYTES);
    let mut bytes = vec![0; body_bytes];
    input.read_exact(&mut bytes).unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    Observed {
        line,
        headers,
        body,
    }
}

#[test]
fn real_http_only_sends_the_official_grant_and_refresh_wire_fields() {
    let (out, request) = fixture(
        "200 OK",
        "application/json; charset=utf-8",
        start_body().to_string(),
    )
    .request(input(json!({"op":"start"})));
    assert_eq!(request.line, "POST /api/auth/oauth/device HTTP/1.1");
    assert_eq!(
        request.body,
        json!({"client_id":"sc-rust-preview","client_name":"SleepyCode for VS Code (Rust Preview)"})
    );
    assert!(!request.headers.contains_key("authorization"));
    assert_eq!(
        request.headers.get("cache-control").map(String::as_str),
        Some("no-store")
    );
    assert_eq!(
        out,
        json!({"ok":true,"deviceCode":DEVICE,"userCode":USER,"expiresIn":600,"interval":5})
    );

    for (wire, normal) in [
        ("authorization_pending", "pending"),
        ("slow_down", "slow_down"),
        ("access_denied", "denied"),
        ("expired_token", "expired"),
    ] {
        let (out, request) = fixture(
            "400 Bad Request",
            "application/json",
            json!({"error":wire}).to_string(),
        )
        .request(input(json!({"op":"poll","deviceCode":DEVICE})));
        assert_eq!(request.line, "POST /api/auth/oauth/device/token HTTP/1.1");
        assert_eq!(
            request.body,
            json!({"client_id":CLIENT_ID,"grant_type":DEVICE_GRANT,"device_code":DEVICE})
        );
        assert!(!request.headers.contains_key("authorization"));
        assert_eq!(out, json!({"ok":true,"status":normal}));
    }
    let (out, _) = fixture("429 Too Many Requests", "text/plain", String::new())
        .request(input(json!({"op":"poll","deviceCode":DEVICE})));
    assert_eq!(out, json!({"ok":true,"status":"slow_down"}));
    let (out, _) = fixture("200 OK", "application/json", token_body().to_string())
        .request(input(json!({"op":"poll","deviceCode":DEVICE})));
    assert_eq!(
        out,
        json!({"ok":true,"status":"success","accessToken":ACCESS,"refreshToken":REFRESH,"expiresIn":3600})
    );

    let (out, request) = fixture("200 OK", "application/json", token_body().to_string())
        .request(input(json!({"op":"refresh","refreshToken":PREVIOUS})));
    assert_eq!(request.line, "POST /api/auth/token/refresh HTTP/1.1");
    assert_eq!(request.body, json!({"refresh_token":PREVIOUS}));
    assert!(!request.headers.contains_key("authorization"));
    assert_eq!(
        out,
        json!({"ok":true,"accessToken":ACCESS,"refreshToken":REFRESH,"expiresIn":3600})
    );
}

#[test]
fn real_http_authenticates_only_the_exact_model_route_and_refuses_redirects() {
    let (out,req)=fixture("200 OK","application/json",json!({"object":"list","data":[{"id":"fixture-chat","modelType":"chat-completion","runnable":true}]}).to_string())
        .request(input(json!({"op":"models","accessToken":ACCESS})));
    assert_eq!(req.line, "GET /api/v1/models HTTP/1.1");
    assert_eq!(
        req.headers.get("authorization").map(String::as_str),
        Some(format!("Bearer {ACCESS}").as_str())
    );
    assert_eq!(req.body, Value::Null);
    assert_eq!(out, json!({"ok":true,"models":[{"id":"fixture-chat"}]}));

    let sentinel = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    sentinel.set_nonblocking(true).unwrap();
    let location = format!("http://{}/never-contacted", sentinel.local_addr().unwrap());
    let redirect=raw_fixture(format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
    let (out, req) = redirect.request(input(json!({"op":"models","accessToken":ACCESS})));
    assert!(req.headers.contains_key("authorization"));
    assert_eq!(out, json!({"ok":false,"error":"unavailable"}));
    assert!(matches!(sentinel.accept(),Err(e) if e.kind()==io::ErrorKind::WouldBlock));

    // The production builder cannot be used for the cleartext test endpoint at all.
    let refused = client_builder().build().unwrap().get(location).send();
    assert!(refused.is_err());
    assert!(matches!(sentinel.accept(),Err(e) if e.kind()==io::ErrorKind::WouldBlock));
}

#[test]
fn errors_drop_upstream_details_and_oversized_or_wrong_mime_replies() {
    for (http, normalized) in [
        ("401 Unauthorized", "unauthorized"),
        ("403 Forbidden", "unauthorized"),
        ("503 Service Unavailable", "unavailable"),
    ] {
        let (out, _) = fixture(
            http,
            "application/json",
            json!({"error":"opaque fixture detail","refresh_token":PREVIOUS,"access_token":ACCESS})
                .to_string(),
        )
        .request(input(json!({"op":"refresh","refreshToken":PREVIOUS})));
        assert_eq!(out, json!({"ok":false,"error":normalized}));
    }
    let (out, _) = fixture("200 OK", "text/html", start_body().to_string())
        .request(input(json!({"op":"start"})));
    assert_eq!(out, json!({"ok":false,"error":"invalid"}));

    // Reject before reading a body with a declared oversize, and also reject
    // a genuinely larger transfer when the server omits Content-Length.
    let declared=raw_fixture(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",CATALOG_BODY+1));
    let (out, _) = declared.request(input(json!({"op":"models","accessToken":ACCESS})));
    assert_eq!(out, json!({"ok":false,"error":"invalid"}));

    let chunked=raw_fixture("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n9\r\n123456789\r\n0\r\n\r\n".to_owned());
    let c = client_builder()
        .https_only(false)
        .timeout(WAIT)
        .build()
        .unwrap();
    let response = c.get(chunked.origin).send().unwrap();
    assert!(matches!(read_json(response, 8), Err(Fault::Invalid)));
    assert_eq!(chunked.accepted.join().unwrap().body, Value::Null);
}

#[test]
fn the_total_deadline_bounds_slow_response_bodies() {
    let slow = fixture_with(|socket| {
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n")
            .unwrap();
        socket.flush().unwrap();
        thread::sleep(Duration::from_millis(600));
        let _ = socket.write_all(b"{\"ok\":true}");
    });
    let client = client_builder()
        .https_only(false)
        .timeout(Duration::from_millis(200))
        .build()
        .unwrap();
    let at = Instant::now();
    let result = send(client.get(slow.origin)).and_then(|r| read_json(r, ACCOUNT_BODY));
    assert!(matches!(result, Err(Fault::Network)));
    assert!(at.elapsed() < Duration::from_millis(550));
    assert_eq!(slow.accepted.join().unwrap().body, Value::Null);
}

#[test]
fn pinned_production_destinations_have_no_public_fallback() {
    for (url, path) in [
        (OFFICIAL.start, "/api/auth/oauth/device"),
        (OFFICIAL.poll, "/api/auth/oauth/device/token"),
        (OFFICIAL.refresh, "/api/auth/token/refresh"),
        (OFFICIAL.models, "/api/v1/models"),
    ] {
        assert_eq!(url, format!("https://www.sleepyai.org{path}"));
    }
    let out = decoded(wire::read_intent(Cursor::new(b"{}")).map(|_| unreachable!()));
    assert_eq!(out, json!({"ok":false,"error":"invalid"}));
}

/// Export the canonical, entirely fictional Rust replies for the Node account/UI
/// test. Cargo captures the line unless explicitly run with --nocapture.
/// This fixture and stdout marker are not compiled into the shipped binary.
#[test]
fn normalized_account_ui_fixture() {
    const FIXTURE_DEVICE: &str = "00000000-aaaa-4bbb-8ccc-000000000172";
    const FIXTURE_CODE: &str = "QA-83BN6";
    const FIRST_ACCESS: &str = "scqa_fixture_access_041_first";
    const FIRST_REFRESH: &str = "scqa_fixture_refresh_042_first";
    const NEXT_ACCESS: &str = "scqa_fixture_access_043_rotated";
    const NEXT_REFRESH: &str = "scqa_fixture_refresh_044_rotated";

    let challenge = json!({
        "device_code": FIXTURE_DEVICE,
        "user_code": FIXTURE_CODE,
        "verification_uri": PROXY_VERIFY,
        "verification_uri_complete": format!("{PROXY_VERIFY}?code={FIXTURE_CODE}"),
        "expires_in": 600,
        "interval": 5,
    });
    let granted = json!({
        "access_token": FIRST_ACCESS,
        "refresh_token": FIRST_REFRESH,
        "expires_in": 3600,
        "token_type": "Bearer",
        "email": "Fixture Account",
        "tier": "Fixture Plan",
    });
    let rotated = json!({
        "access_token": NEXT_ACCESS,
        "refresh_token": NEXT_REFRESH,
        "expires_in": 3600,
        "token_type": "Bearer",
    });
    let catalog = json!({"object": "list", "data": [
        {"id": "fixture/alpha", "name": "Fixture Alpha", "modelType": "chat-completion", "runnable": true},
        {"id": "fixture/beta", "name": "Fixture Beta", "modelType": "anthropic-responses", "runnable": true},
        {"id": "fixture/not-runnable", "modelType": "chat-completion", "runnable": false},
        {"id": "fixture/not-chat", "modelType": "embeddings", "runnable": true}
    ]});
    let fixture = json!({
        "start": decoded(wire::started(challenge.to_string().as_bytes()).map(Good::Started)),
        "pollPending": decoded(wire::poll_error(br#"{"error":"authorization_pending"}"#).map(Good::Poll)),
        "pollSuccess": decoded(wire::tokens(granted.to_string().as_bytes(), &[FIXTURE_DEVICE]).map(|tokens| Good::Poll(Poll::Success {tokens}))),
        "refresh": decoded(wire::tokens(rotated.to_string().as_bytes(), &[FIRST_REFRESH]).map(Good::Tokens)),
        "models": decoded(wire::models(catalog.to_string().as_bytes(), FIRST_ACCESS).map(|models| Good::Models {models})),
    });
    assert_eq!(fixture["start"]["userCode"], FIXTURE_CODE);
    assert_eq!(fixture["pollSuccess"]["status"], "success");
    assert_eq!(fixture["refresh"]["refreshToken"], NEXT_REFRESH);
    assert!(fixture["refresh"].get("label").is_none());
    assert_eq!(fixture["models"]["models"].as_array().unwrap().len(), 2);
    println!("SLEEPYCODE_ACCOUNT_WIRE_FIXTURE={fixture}");
}

#[test]
fn usage_intent_and_projection_are_bounded_and_numeric_only() {
    let intent = wire::read_intent(format!("{{\"op\":\"usage\",\"accessToken\":\"{}\"}}\n", ACCESS).as_bytes())
        .expect("usage intent");
    assert!(matches!(intent, Intent::Usage { .. }));
    let raw = json!({
        "balanceUSD": 12.345,
        "monthlyUsageUSD": 3.5,
        "monthlyAllowanceUSD": 20,
        "freeTokensToday": 1234,
        "freeTokenLimit": 100000,
        "accountEmail": "must-not-leak@example.com",
        "tier": "ignored-label",
        "usageByWindow": {"cost5h": 0.25, "cost24h": 1.5, "costWeekly": 4, "costMonthly": 3.5},
        "limits": {"limit5h": 2, "limit24h": 10, "limitWeekly": 25, "limitMonthly": 20, "rpmLimit": 60},
        "nestedSecret": {"token": "must-not-leak"}
    });
    let projected = wire::usage(raw.to_string().as_bytes()).expect("usage projection");
    let frame = decoded(Ok(Good::Usage(projected)));
    assert_eq!(frame["ok"], true);
    assert_eq!(frame["balanceUsd"], 12.345);
    assert_eq!(frame["monthlyUsageUsd"], 3.5);
    assert_eq!(frame["cost5h"], 0.25);
    assert_eq!(frame["limitMonthly"], 20.0);
    assert_eq!(frame["rpmLimit"], 60.0);
    let text = frame.to_string();
    assert!(!text.contains("must-not-leak"));
    assert!(!text.contains("example.com"));
    // Strings, negatives, non-finite and absurd values are dropped, not coerced.
    let dirty = json!({
        "balanceUSD": "12.00",
        "monthlyUsageUSD": -1,
        "freeTokensToday": 1e100,
        "usageByWindow": {"cost5h": true},
        "limits": {"rpmLimit": null}
    });
    let cleaned = wire::usage(dirty.to_string().as_bytes()).expect("dirty projection");
    assert!(cleaned.balance_usd.is_none());
    assert!(cleaned.monthly_usage_usd.is_none());
    assert!(cleaned.free_tokens_today.is_none());
    assert!(cleaned.cost_5h.is_none());
    assert!(cleaned.rpm_limit.is_none());
    // Negative zero normalizes; malformed JSON is invalid, never partially projected.
    let negzero = wire::usage(br#"{"balanceUSD":-0.0}"#).expect("neg zero");
    assert_eq!(negzero.balance_usd, Some(0.0));
    assert!(wire::usage(b"not json").is_err());
    assert!(wire::usage(br#"{"balanceUSD":"x"}"#).is_ok());
}
