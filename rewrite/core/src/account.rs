//! Explicit, one-shot connection to the SleepyAI account service. No network
//! activity on activation. The caller uses stdin/stdout pipes, never argv or logs.
use reqwest::{
    blocking::{Client, ClientBuilder, RequestBuilder, Response},
    header::{ACCEPT, ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_TYPE},
    StatusCode,
};
use serde::Serialize;
use std::io::{self, Read, Write};
use std::time::Duration;

#[cfg(test)]
mod tests;
mod wire;

use wire::{Good, Intent, Poll, Success};

const CLIENT_ID: &str = "sc-rust-preview";
const CLIENT_NAME: &str = "SleepyCode for VS Code (Rust Preview)";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
const DEADLINE: Duration = Duration::from_secs(10);
const ACCOUNT_BODY: usize = 32 * 1024;
const CATALOG_BODY: usize = 2 * 1024 * 1024;
type Result<T> = std::result::Result<T, Fault>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault {
    Unauthorized,
    Network,
    Invalid,
    Unavailable,
}
impl Fault {
    fn label(self) -> &'static str {
        match self {
            Self::Unauthorized => "unauthorized",
            Self::Network => "network",
            Self::Invalid => "invalid",
            Self::Unavailable => "unavailable",
        }
    }
}

struct Routes<'a> {
    start: &'a str,
    poll: &'a str,
    refresh: &'a str,
    models: &'a str,
    usage: &'a str,
}
const OFFICIAL: Routes<'static> = Routes {
    start: "https://www.sleepyai.org/api/auth/oauth/device",
    poll: "https://www.sleepyai.org/api/auth/oauth/device/token",
    refresh: "https://www.sleepyai.org/api/auth/token/refresh",
    models: "https://www.sleepyai.org/api/v1/models",
    usage: "https://www.sleepyai.org/api/usage?days=30",
};

#[derive(Serialize)]
struct StartBody {
    client_id: &'static str,
    client_name: &'static str,
}
#[derive(Serialize)]
struct PollBody<'a> {
    client_id: &'static str,
    grant_type: &'static str,
    device_code: &'a str,
}
#[derive(Serialize)]
struct RefreshBody<'a> {
    refresh_token: &'a str,
}

fn client_builder() -> ClientBuilder {
    Client::builder()
        .https_only(true)
        .no_proxy()
        .http1_only()
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .retry(reqwest::retry::never())
        .pool_max_idle_per_host(0)
        .connect_timeout(Duration::from_secs(4))
        .timeout(DEADLINE)
        .user_agent("SleepyCode-Rust-Preview")
}

fn send(request: RequestBuilder) -> Result<Response> {
    request
        .header(ACCEPT, "application/json")
        .header(ACCEPT_ENCODING, "identity")
        .header(CACHE_CONTROL, "no-store")
        .send()
        .map_err(|_| Fault::Network)
}

fn post<T: Serialize>(request: RequestBuilder, body: &T) -> Result<Response> {
    let body = serde_json::to_vec(body).map_err(|_| Fault::Invalid)?;
    send(request.header(CONTENT_TYPE, "application/json").body(body))
}

fn rejected(status: StatusCode) -> Fault {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
            Fault::Unauthorized
        }
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => Fault::Invalid,
        // Includes redirects. Never replay a credential-bearing request.
        _ => Fault::Unavailable,
    }
}

fn read_json(response: Response, cap: usize) -> Result<Vec<u8>> {
    if !response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
        || response.content_length().is_some_and(|n| n > cap as u64)
    {
        return Err(Fault::Invalid);
    }
    let mut bytes = Vec::new();
    response
        .take((cap + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| Fault::Network)?;
    if bytes.len() > cap {
        return Err(Fault::Invalid);
    }
    Ok(bytes)
}

fn ok_json(response: Response, cap: usize) -> Result<Vec<u8>> {
    if response.status() != StatusCode::OK {
        return Err(rejected(response.status()));
    }
    read_json(response, cap)
}

fn dispatch(client: &Client, routes: &Routes<'_>, intent: Intent) -> Result<Good> {
    // Routes are compiled constants in the only production call. The private
    // request seam also lets tests exercise the real parser and client on loopback.
    match intent {
        Intent::Start {} => {
            let response = post(
                client.post(routes.start),
                &StartBody {
                    client_id: CLIENT_ID,
                    client_name: CLIENT_NAME,
                },
            )?;
            wire::started(&ok_json(response, ACCOUNT_BODY)?).map(Good::Started)
        }
        Intent::Poll { device_code } => {
            let response = post(
                client.post(routes.poll),
                &PollBody {
                    client_id: CLIENT_ID,
                    grant_type: DEVICE_GRANT,
                    device_code: &device_code,
                },
            )?;
            let result = match response.status() {
                StatusCode::OK => Poll::Success {
                    tokens: wire::tokens(&read_json(response, ACCOUNT_BODY)?, &[&device_code])?,
                },
                StatusCode::BAD_REQUEST => wire::poll_error(&read_json(response, ACCOUNT_BODY)?)?,
                // Honor a throttle even when the server sends no OAuth JSON body.
                StatusCode::TOO_MANY_REQUESTS => Poll::SlowDown,
                status => return Err(rejected(status)),
            };
            Ok(Good::Poll(result))
        }
        Intent::Refresh { refresh_token } => {
            let response = post(
                client.post(routes.refresh),
                &RefreshBody {
                    refresh_token: &refresh_token,
                },
            )?;
            wire::tokens(&ok_json(response, ACCOUNT_BODY)?, &[&refresh_token]).map(Good::Tokens)
        }
        Intent::Models { access_token } => {
            let response = send(client.get(routes.models).bearer_auth(&access_token))?;
            let models = wire::models(&ok_json(response, CATALOG_BODY)?, &access_token)?;
            Ok(Good::Models { models })
        }
        Intent::Usage { access_token } => {
            let response = send(client.get(routes.usage).bearer_auth(&access_token))?;
            wire::usage(&ok_json(response, ACCOUNT_BODY)?).map(Good::Usage)
        }
    }
}

fn encode(result: Result<Good>) -> Vec<u8> {
    if let Ok(body) = &result {
        if let Ok(mut frame) = serde_json::to_vec(&Success { ok: true, body }) {
            if frame.len() < wire::OUTPUT_BYTES {
                frame.push(b'\n');
                return frame;
            }
        }
    }
    let label = match result {
        Err(fault) => fault.label(),
        Ok(_) => Fault::Invalid.label(),
    };
    // All labels are compile-time constants. No HTTP or stdin text in errors.
    format!("{{\"ok\":false,\"error\":\"{label}\"}}\n").into_bytes()
}

pub fn run() -> i32 {
    let result = wire::read_intent(io::stdin().lock()).and_then(|intent| {
        let client = client_builder().build().map_err(|_| Fault::Unavailable)?;
        dispatch(&client, &OFFICIAL, intent)
    });
    let mut stdout = io::stdout().lock();
    if stdout
        .write_all(&encode(result))
        .and_then(|()| stdout.flush())
        .is_ok()
    {
        0
    } else {
        2
    }
}
