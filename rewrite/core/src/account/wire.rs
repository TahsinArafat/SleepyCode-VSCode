use super::{Fault, Result};
use serde::{
    de::{IgnoredAny, SeqAccess, Visitor},
    Deserialize, Deserializer, Serialize,
};
use std::{collections::HashSet, fmt, io::Read};

pub(super) const INPUT_BYTES: usize = 32 * 1024;
pub(super) const OUTPUT_BYTES: usize = 64 * 1024;
const MAX_TOKEN_BYTES: usize = 4096;
const MODEL_LIMIT: usize = 128;
const VERIFY_PAGE: &str = "https://www.sleepyai.org/auth/device";
// The deployed dashboard can describe the external page with its internal
// Nginx hop's http scheme. This is response metadata, never a destination.
// Neither variant is passed to the host; it constructs the HTTPS URL itself.
const PROXY_REPORTED_VERIFY_PAGE: &str = "http://www.sleepyai.org/auth/device";
const USER_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Intent {
    Start {},
    Poll { device_code: String },
    Refresh { refresh_token: String },
    Models { access_token: String },
}

pub(super) fn read_intent(r: impl Read) -> Result<Intent> {
    // The host ends stdin after its one frame. Require EOF with no additional
    // frames/trailing data, and stop reading at the first byte over the cap.
    let mut raw = Vec::new();
    r.take((INPUT_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|_| Fault::Invalid)?;
    if raw.len() > INPUT_BYTES || raw.pop() != Some(b'\n') || raw.contains(&b'\n') {
        return Err(Fault::Invalid);
    }
    let intent = parse::<Intent>(&raw)?;
    match &intent {
        Intent::Poll { device_code } if !device_uuid(device_code) => Err(Fault::Invalid),
        Intent::Refresh { refresh_token } if !bearer_bytes(refresh_token) => Err(Fault::Invalid),
        Intent::Models { access_token } if !bearer_bytes(access_token) => Err(Fault::Invalid),
        _ => Ok(intent),
    }
}

fn parse<T: serde::de::DeserializeOwned>(raw: &[u8]) -> Result<T> {
    serde_json::from_slice(raw).map_err(|_| Fault::Invalid)
}

fn bearer_bytes(s: &str) -> bool {
    (8..=MAX_TOKEN_BYTES).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b))
}

fn device_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn user_code(s: &str) -> bool {
    s.len() == 8
        && s.bytes().enumerate().all(|(i, b)| {
            if i == 2 {
                b == b'-'
            } else {
                USER_ALPHABET.contains(&b)
            }
        })
}

fn clean_label(text: Option<String>, cap: usize, secrets: &[&str]) -> Option<String> {
    let mut text = text?;
    if text.len() > cap || text.chars().any(char::is_control) {
        return None;
    }
    let clean = text.trim();
    if clean.is_empty() || secrets.iter().any(|s| !s.is_empty() && clean.contains(s)) {
        return None;
    }
    if clean.len() != text.len() {
        text = clean.to_owned();
    }
    Some(text)
}

#[derive(Deserialize)]
struct DeviceResponse {
    device_code: String,
    user_code: String,
    verification_uri: String,
    verification_uri_complete: String,
    expires_in: u64,
    interval: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Started {
    device_code: String,
    user_code: String,
    expires_in: u64,
    interval: u64,
}

pub(super) fn started(raw: &[u8]) -> Result<Started> {
    let d = parse::<DeviceResponse>(raw)?;
    // Accept only the exact first-party pair, even behind the known proxy.
    // Both members must use the same scheme and the complete member must bind
    // the validated short code. Never forward a server-provided navigation URL.
    if !device_uuid(&d.device_code)
        || !user_code(&d.user_code)
        || !matches!(
            d.verification_uri.as_str(),
            VERIFY_PAGE | PROXY_REPORTED_VERIFY_PAGE
        )
        || d.verification_uri_complete != format!("{}?code={}", d.verification_uri, d.user_code)
        || !(1..=1800).contains(&d.expires_in)
        || !(5..=60).contains(&d.interval)
        || d.interval >= d.expires_in
    {
        return Err(Fault::Invalid);
    }
    Ok(Started {
        device_code: d.device_code,
        user_code: d.user_code,
        expires_in: d.expires_in,
        interval: d.interval,
    })
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: String,
    token_type: String,
    expires_in: u64,
    email: Option<String>,
    tier: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Tokens {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<String>,
}

pub(super) fn tokens(raw: &[u8], input_secrets: &[&str]) -> Result<Tokens> {
    let t = parse::<TokenResponse>(raw)?;
    if !bearer_bytes(&t.access_token)
        || !bearer_bytes(&t.refresh_token)
        || t.access_token == t.refresh_token
        || !t.token_type.eq_ignore_ascii_case("Bearer")
        || !(1..=86_400).contains(&t.expires_in)
    {
        return Err(Fault::Invalid);
    }
    // Presentation fields must never inadvertently echo an authentication secret.
    let label = clean_label(t.email, 254, &[&t.access_token, &t.refresh_token])
        .and_then(|l| clean_label(Some(l), 254, input_secrets));
    let plan = clean_label(t.tier, 64, &[&t.access_token, &t.refresh_token])
        .and_then(|p| clean_label(Some(p), 64, input_secrets));
    Ok(Tokens {
        access_token: t.access_token,
        refresh_token: t.refresh_token,
        expires_in: t.expires_in,
        label,
        plan,
    })
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(super) enum Poll {
    Pending,
    SlowDown,
    Denied,
    Expired,
    Success {
        #[serde(flatten)]
        tokens: Tokens,
    },
}

#[derive(Deserialize)]
struct OAuthError {
    error: String,
}

pub(super) fn poll_error(raw: &[u8]) -> Result<Poll> {
    match parse::<OAuthError>(raw)?.error.as_str() {
        "authorization_pending" => Ok(Poll::Pending),
        "slow_down" => Ok(Poll::SlowDown),
        "access_denied" => Ok(Poll::Denied),
        "expired_token" => Ok(Poll::Expired),
        _ => Err(Fault::Invalid),
    }
}

#[derive(Serialize)]
pub(super) struct Model {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogRow {
    id: Option<String>,
    model_id: Option<String>,
    name: Option<String>,
    model_type: Option<String>,
    runnable: Option<bool>,
}

fn model_id(id: &str) -> bool {
    id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/+@:-".contains(&b))
}

#[derive(Deserialize)]
struct Catalog {
    object: String,
    #[serde(deserialize_with = "select_models")]
    data: Vec<Model>,
}

fn select_models<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Vec<Model>, D::Error> {
    struct Models;
    impl<'de> Visitor<'de> for Models {
        type Value = Vec<Model>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("an account model array")
        }

        fn visit_seq<A: SeqAccess<'de>>(
            self,
            mut rows: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut ids = HashSet::new();
            let mut models = Vec::new();
            // Keep memory proportional to selected IDs, not to the remote array.
            while models.len() < MODEL_LIMIT {
                let Some(row) = rows.next_element::<Option<CatalogRow>>()? else {
                    return Ok(models);
                };
                let Some(row) = row else { continue };
                let Some(id) = row.id else { continue };
                if row.runnable != Some(true)
                    || !matches!(
                        row.model_type.as_deref(),
                        Some("chat-completion" | "anthropic-responses")
                    )
                    || !model_id(&id)
                    || row.model_id.as_deref().is_some_and(|alt| alt != id)
                    || !ids.insert(id.clone())
                {
                    continue;
                }
                models.push(Model {
                    id,
                    label: clean_label(row.name, 128, &[]),
                });
            }
            // The network body is capped separately; still validate the remaining
            // JSON without allocating data structures for extra models.
            while rows.next_element::<IgnoredAny>()?.is_some() {}
            Ok(models)
        }
    }
    d.deserialize_seq(Models)
}

pub(super) fn models(raw: &[u8], bearer: &str) -> Result<Vec<Model>> {
    let catalog = parse::<Catalog>(raw)?;
    if catalog.object != "list" {
        return Err(Fault::Invalid);
    }
    Ok(catalog
        .data
        .into_iter()
        .filter_map(|mut model| {
            if model.id.contains(bearer) {
                return None;
            }
            model.label = clean_label(model.label, 128, &[bearer]);
            Some(model)
        })
        .collect())
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Good {
    Started(Started),
    Poll(Poll),
    Tokens(Tokens),
    Models { models: Vec<Model> },
}

#[derive(Serialize)]
pub(super) struct Success<'a> {
    pub(super) ok: bool,
    #[serde(flatten)]
    pub(super) body: &'a Good,
}
