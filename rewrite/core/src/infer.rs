//! One explicit inference turn per child. All content and credentials arrive via stdin;
//! neither is put in argv, logs, errors, persistent state, or environment variables.
//! The host owns cancellation: killing this child closes its sole network request.
use reqwest::{
    blocking::{Client, ClientBuilder, RequestBuilder, Response},
    header::{ACCEPT, ACCEPT_ENCODING, CONTENT_TYPE},
    StatusCode,
};
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};
use std::time::Duration;

#[path = "infer_preview.rs"]
mod preview;
#[cfg(test)]
#[path = "infer_tests.rs"]
mod tests;
use preview::Emit;
#[path = "infer_agent.rs"]
pub(crate) mod agent;
#[path = "infer_wire.rs"]
mod wire;

const BASE: &str = "https://www.sleepyai.org/api/v1";
const ENDPOINT: &str = "https://www.sleepyai.org/api/v1/chat/completions";
const INPUT: usize = 768 * 1024;
const CONTENT: usize = 256 * 1024;
const PER_MESSAGE: usize = 64 * 1024;
const TOKENS: u16 = 4096;
const DEADLINE: Duration = Duration::from_secs(90);
const INPUT_ERR: &str = "Invalid or oversized chat request.";
type Outcome = Result<String, &'static str>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    base_url: String,
    api_key: String,
    model: String,
    messages: Vec<Message>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: Role,
    content: String,
}
#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Role {
    System,
    User,
    Assistant,
}
#[derive(Serialize)]
struct Body<'a> {
    model: &'a str,
    messages: &'a [Message],
    stream: bool,
    max_tokens: u16,
}

fn read_input<R: BufRead>(r: R) -> Result<Input, &'static str> {
    // A missing newline or oversized line cannot cause an unbounded allocation.
    let mut raw = Vec::new();
    r.take((INPUT + 1) as u64)
        .read_until(b'\n', &mut raw)
        .map_err(|_| INPUT_ERR)?;
    if raw.len() > INPUT || raw.last() != Some(&b'\n') {
        return Err(INPUT_ERR);
    }
    let input: Input = serde_json::from_slice(&raw).map_err(|_| INPUT_ERR)?;
    validate_input(&input)?;
    Ok(input)
}

fn validate_input(input: &Input) -> Result<(), &'static str> {
    // Do not parse or use a user-supplied URL to route credentials. Compare literally
    // and send only to the constant below. Custom endpoints need separate consent.
    if input.base_url != BASE {
        return Err("Only the official SleepyAI gateway is supported.");
    }
    if input.api_key.is_empty()
        || input.api_key.len() > 8192
        || !input
            .api_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b))
    {
        return Err("Reconnect your SleepyAI account.");
    }
    if input.model.is_empty()
        || input.model.len() > 256
        || !input
            .model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:/+@-".contains(&b))
    {
        return Err("Choose a valid chat model.");
    }
    if input.messages.is_empty()
        || input.messages.len() > 64
        || input.messages.last().map(|m| &m.role) != Some(&Role::User)
    {
        return Err(INPUT_ERR);
    }
    let mut bytes = 0;
    for (i, msg) in input.messages.iter().enumerate() {
        if msg.content.trim().is_empty()
            || msg.content.len() > PER_MESSAGE
            || (msg.role == Role::System && i != 0)
        {
            return Err(INPUT_ERR);
        }
        bytes += msg.content.len();
    }
    if bytes > CONTENT {
        return Err(INPUT_ERR);
    }
    Ok(())
}

fn builder() -> ClientBuilder {
    Client::builder()
        .https_only(true)
        .no_proxy()
        .http1_only()
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .retry(reqwest::retry::never())
        .pool_max_idle_per_host(0)
        .connect_timeout(Duration::from_secs(8))
        .timeout(DEADLINE)
}
fn chat(input: &Input, emit: &mut Emit<'_>) -> Outcome {
    let client = builder()
        .build()
        .map_err(|_| "Could not initialize the secure gateway connection.")?;
    post_chat(client.post(ENDPOINT), input, DEADLINE, emit)
}

fn post_chat(
    request: RequestBuilder,
    input: &Input,
    limit: Duration,
    emit: &mut Emit<'_>,
) -> Outcome {
    let body = Body {
        model: &input.model,
        messages: &input.messages,
        // The documented default is one choice. Some models reject explicit n.
        stream: true,
        max_tokens: TOKENS,
    };
    let raw = serde_json::to_vec(&body).map_err(|_| INPUT_ERR)?;
    if raw.len() > INPUT {
        return Err(INPUT_ERR);
    }
    let (mut response, is_sse) = response_body(request, &input.api_key, raw, limit)?;
    let text = if is_sse {
        let mut preview = preview::Preview::new(&input.api_key);
        wire::stream_with(&mut response, |text| preview.update(text, emit))?
    } else {
        wire::json(&mut response)?
    };
    // A misconfigured endpoint must not accidentally bounce a bearer token into
    // the editor, even if it wrapped the echo inside an otherwise valid result.
    if text.contains(input.api_key.as_str()) {
        return Err(preview::CREDENTIAL);
    }
    Ok(text)
}

// Shared transport keeps the agent on the same fixed HTTPS endpoint, error and size policy.
fn response_body(
    request: RequestBuilder,
    key: &str,
    raw: Vec<u8>,
    limit: Duration,
) -> Result<(Response, bool), &'static str> {
    if raw.len() > INPUT {
        return Err(INPUT_ERR);
    }
    // Put the duration on the request itself: reqwest carries this total deadline
    // across connect, headers and the response body, including a drip-feed stream.
    let response = request
        .timeout(limit)
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "text/event-stream, application/json")
        .header(ACCEPT_ENCODING, "identity")
        .bearer_auth(key)
        .body(raw)
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                "The gateway timed out."
            } else {
                "Could not reach the SleepyAI gateway securely."
            }
        })?;
    if !response.status().is_success() {
        return Err(match response.status() {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                "The gateway rejected this credential or model."
            }
            StatusCode::PAYMENT_REQUIRED => "The gateway reported an account or credit limit.",
            StatusCode::TOO_MANY_REQUESTS => {
                "The gateway is rate-limiting requests. Try again later."
            }
            s if s.is_redirection() => {
                "The gateway redirected the request. No credential was forwarded."
            }
            s if s.is_server_error() => "The gateway is temporarily unavailable.",
            _ => "The gateway rejected the chat request.",
        });
    }
    let kind = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .unwrap_or("")
        .trim();
    let is_sse = kind.eq_ignore_ascii_case("text/event-stream");
    if !is_sse && !kind.eq_ignore_ascii_case("application/json") {
        return Err("The gateway returned an unsupported response type.");
    }
    let cap = if is_sse {
        wire::STREAM_BYTES
    } else {
        wire::JSON_BYTES
    };
    if response.content_length().is_some_and(|n| n > cap as u64) {
        return Err(wire::LARGE);
    }
    Ok((response, is_sse))
}

fn serve<R: BufRead, W: Write, F: FnOnce(&Input, &mut Emit<'_>) -> Outcome>(
    r: R,
    mut w: W,
    send: F,
) -> io::Result<()> {
    let result = read_input(r).and_then(|input| {
        #[derive(Serialize)]
        struct Delta<'a> {
            r#type: &'static str,
            text: &'a str,
        }
        let mut delta = |text: &str| -> io::Result<()> {
            serde_json::to_writer(
                &mut w,
                &Delta {
                    r#type: "delta",
                    text,
                },
            )?;
            w.write_all(b"\n")?;
            w.flush()
        };
        send(&input, &mut delta)
    });
    match result {
        Ok(text) => {
            #[derive(Serialize)]
            struct OkReply<'a> {
                ok: bool,
                text: &'a str,
            }
            serde_json::to_writer(
                &mut w,
                &OkReply {
                    ok: true,
                    text: &text,
                },
            )?;
        }
        Err(error) => {
            #[derive(Serialize)]
            struct ErrorReply {
                ok: bool,
                error: &'static str,
            }
            serde_json::to_writer(&mut w, &ErrorReply { ok: false, error })?;
        }
    }
    w.write_all(b"\n")?;
    w.flush()
}

pub fn run() -> i32 {
    if serve(io::stdin().lock(), io::stdout().lock(), chat).is_ok() {
        0
    } else {
        2
    }
}
