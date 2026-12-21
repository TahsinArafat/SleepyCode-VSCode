//! A bounded, transient editor preview; only the final reply is authoritative.
use std::{
    io,
    time::{Duration, Instant},
};

pub(super) type Emit<'a> = dyn FnMut(&str) -> io::Result<()> + 'a;
pub(super) const CREDENTIAL: &str = "The gateway returned an unexpected credential echo.";
const DISCONNECTED: &str = "The editor stopped receiving this reply.";
const MAX_DELTAS: usize = 64;
const MIN_BYTES: usize = 512;
const INTERVAL: Duration = Duration::from_millis(80);

pub(super) struct Preview<'a> {
    // A prefix table lets us guard a credential split across arbitrarily many
    // SSE events in O(total bytes + key bytes), not repeated full-output scans.
    key: &'a [u8],
    prefix: Vec<usize>,
    matched: usize,
    scanned: usize,
    emitted: usize,
    frames: usize,
    last: Instant,
}
impl<'a> Preview<'a> {
    pub(super) fn new(key: &'a str) -> Self {
        let key = key.as_bytes();
        debug_assert!(!key.is_empty() && key.is_ascii());
        let mut prefix = vec![0; key.len()];
        for i in 1..key.len() {
            let mut j = prefix[i - 1];
            while j > 0 && key[i] != key[j] {
                j = prefix[j - 1];
            }
            if key[i] == key[j] {
                j += 1;
            }
            prefix[i] = j;
        }
        Self {
            key,
            prefix,
            matched: 0,
            scanned: 0,
            emitted: 0,
            frames: 0,
            last: Instant::now(),
        }
    }
    pub(super) fn update(&mut self, full: &str, emit: &mut Emit<'_>) -> Result<(), &'static str> {
        self.update_at(full, emit, Instant::now())
    }
    // The assembler owns the 24 KiB cap; this layer just references its current
    // UTF-8 text. Because access tokens are ASCII, a retained matching suffix
    // always begins on a UTF-8 character boundary.
    pub(super) fn update_at(
        &mut self,
        full: &str,
        emit: &mut Emit<'_>,
        now: Instant,
    ) -> Result<(), &'static str> {
        for &b in &full.as_bytes()[self.scanned..] {
            while self.matched > 0 && self.key[self.matched] != b {
                self.matched = self.prefix[self.matched - 1];
            }
            if self.key[self.matched] == b {
                self.matched += 1;
                if self.matched == self.key.len() {
                    return Err(CREDENTIAL);
                }
            }
        }
        self.scanned = full.len();
        let end = self.scanned - self.matched;
        let pending = &full[self.emitted..end];
        if pending.is_empty() || self.frames >= MAX_DELTAS {
            return Ok(());
        }
        if self.frames == 0
            || pending.len() >= MIN_BYTES
            || now.saturating_duration_since(self.last) >= INTERVAL
        {
            // No more is read from the network if the editor closes the pipe.
            emit(pending).map_err(|_| DISCONNECTED)?;
            self.frames += 1;
            self.last = now;
            self.emitted = end;
        }
        Ok(())
    }
}
