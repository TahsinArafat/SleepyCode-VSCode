//! Strictly bounded decoders for two formats returned by compatible chat gateways.
//! No user content is accepted as an executable action.
use super::Outcome;
use serde::de::IgnoredAny;
use serde::Deserialize;
use std::io::{BufRead, BufReader, Read};

pub(super) const STREAM_BYTES: usize = 2 * 1024 * 1024;
pub(super) const JSON_BYTES: usize = 192 * 1024;
const LINE: usize = 64 * 1024;
const EVENTS: usize = 8192;
const REPLY: usize = 24 * 1024;
pub(super) const LARGE: &str = "The gateway reply exceeded the extension's size limit.";
const BAD: &str = "The gateway returned an invalid text response.";
const NO_TOOLS: &str = "The gateway requested a tool instead of a text reply. No tool was run.";
const READ_ERR: &str = "The gateway response was interrupted or timed out.";
const EMPTY: &str = "The gateway did not return a text answer.";
const TRUNCATED: &str = "\n\n[Reply stopped at the model token limit.]";

#[derive(Deserialize)]
struct Text {
    content: Option<String>,
    // An empty optional array advertises zero calls. Ignore only that case
    // (and absent/null); never deserialize or run a nonempty call in Chat.
    tool_calls: Option<Vec<IgnoredAny>>,
    function_call: Option<IgnoredAny>,
}
impl Text {
    fn content(self) -> Result<Option<String>, &'static str> {
        if self.tool_calls.is_some_and(|calls| !calls.is_empty()) || self.function_call.is_some() {
            return Err(NO_TOOLS);
        }
        Ok(self.content)
    }
}
#[derive(Deserialize)]
struct FullChoice {
    message: Text,
    finish_reason: Option<Finish>,
}
#[derive(Deserialize)]
struct Full {
    // Reject missing, multiple, or zero alternatives without allocating a vector.
    choices: [FullChoice; 1],
    error: Option<IgnoredAny>,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Finish {
    Stop,
    Length,
    ToolCalls,
    FunctionCall,
    #[serde(other)]
    Other,
}
pub(super) fn completed(mut s: String, why: Option<Finish>) -> Outcome {
    if s.len() > REPLY {
        return Err(LARGE);
    }
    match why {
        Some(Finish::ToolCalls | Finish::FunctionCall) => return Err(NO_TOOLS),
        Some(Finish::Other) => return Err(EMPTY),
        _ => {}
    }
    if s.trim().is_empty() {
        return Err(EMPTY);
    }
    if matches!(why, Some(Finish::Length)) {
        if TRUNCATED.len() > REPLY - s.len() {
            return Err(LARGE);
        }
        s.push_str(TRUNCATED);
    }
    Ok(s)
}
pub(super) fn json<R: Read>(r: R) -> Outcome {
    let mut buf = Vec::new();
    r.take((JSON_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|_| READ_ERR)?;
    if buf.len() > JSON_BYTES {
        return Err(LARGE);
    }
    let Full {
        choices: [choice],
        error,
    } = serde_json::from_slice::<Full>(&buf).map_err(|_| BAD)?;
    if error.is_some() {
        return Err(BAD);
    }
    completed(
        choice.message.content()?.unwrap_or_default(),
        choice.finish_reason,
    )
}

#[derive(Default)]
struct Assembler {
    text: String,
    finish: Option<Finish>,
}
#[derive(Deserialize)]
struct Chunk {
    choices: Vec<Delta>,
    error: Option<IgnoredAny>,
}
#[derive(Deserialize)]
struct Delta {
    index: Option<u32>,
    delta: Text,
    finish_reason: Option<Finish>,
}
impl Assembler {
    fn event(&mut self, b: &[u8]) -> Result<bool, &'static str> {
        if b == b"[DONE]" {
            return Ok(true);
        }
        let chunk = serde_json::from_slice::<Chunk>(b).map_err(|_| BAD)?;
        if chunk.error.is_some() || chunk.choices.len() > 1 {
            return Err(BAD);
        }
        // An empty choices array is valid for a final usage-only chunk.
        if let Some(d) = chunk.choices.into_iter().next() {
            if d.index.is_some_and(|n| n != 0) {
                return Err(BAD);
            }
            let text = d.delta.content()?.unwrap_or_default();
            if self.finish.is_some() && (!text.is_empty() || d.finish_reason.is_some()) {
                return Err(BAD);
            }
            if text.len() > REPLY - self.text.len() {
                return Err(LARGE);
            }
            self.text.push_str(&text);
            if let Some(reason) = d.finish_reason {
                self.finish = Some(reason);
            }
        }
        Ok(false)
    }
}
#[cfg(test)]
pub(super) fn stream<R: Read>(r: R) -> Outcome {
    stream_with(r, |_| Ok(()))
}
pub(super) fn stream_with<R: Read, F: FnMut(&str) -> Result<(), &'static str>>(
    r: R,
    mut on_text: F,
) -> Outcome {
    let mut state = Assembler::default();
    let done = events(r, |event| {
        let old_size = state.text.len();
        let done = state.event(event)?;
        match state.finish {
            Some(Finish::ToolCalls | Finish::FunctionCall) => return Err(NO_TOOLS),
            Some(Finish::Other) => return Err(EMPTY),
            _ => {}
        }
        if state.text.len() != old_size {
            on_text(&state.text)?;
        }
        Ok(done)
    })?;
    if !done && state.finish.is_none() {
        return Err(READ_ERR);
    }
    completed(state.text, state.finish)
}

// The caller validates each complete bounded SSE data event and decides when the
// explicit completion marker was present. The buffer never grows past LINE.
pub(super) fn events<R: Read, F: FnMut(&[u8]) -> Result<bool, &'static str>>(
    r: R,
    mut visit: F,
) -> Result<bool, &'static str> {
    let mut r = BufReader::with_capacity(8192, r);
    let mut bytes = 0usize;
    let mut line = Vec::new();
    let mut event = Vec::new();
    let mut count = 0;
    loop {
        line.clear();
        let n = r
            .by_ref()
            .take((LINE + 1) as u64)
            .read_until(b'\n', &mut line)
            .map_err(|_| READ_ERR)?;
        bytes += n;
        if bytes > STREAM_BYTES || n > LINE {
            return Err(LARGE);
        }
        if n == 0 {
            // Do not commit partial output from a dropped network connection.
            if !event.is_empty() {
                return Err(READ_ERR);
            }
            return Ok(false);
        }
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        if line.is_empty() {
            if !event.is_empty() {
                count += 1;
                if count > EVENTS {
                    return Err(LARGE);
                }
                let done = visit(&event)?;
                event.clear();
                if done {
                    return Ok(true);
                }
            }
        } else if let Some(data) = line.strip_prefix(b"data:") {
            let data = data.strip_prefix(b" ").unwrap_or(data);
            if data.len() + usize::from(!event.is_empty()) > LINE - event.len() {
                return Err(LARGE);
            }
            if !event.is_empty() {
                event.push(b'\n');
            }
            event.extend_from_slice(data);
        }
        // Keepalives, event names, and ids are metadata, never printed.
    }
}
