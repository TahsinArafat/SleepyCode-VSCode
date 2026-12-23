//! No filesystem/network on serve startup. One workspace client per child.
use std::io::{self, BufRead, Write};
mod account;
mod infer;
mod local_directory;
mod local_read;
mod session;
mod threads;

const MAX_FRAME: usize = 384 * 1024;
enum Frame {
    End,
    Invalid,
    Request(Vec<u8>),
}
// read_line/read_until can allocate unbounded memory before finding a delimiter.
fn frame<R: BufRead>(r: &mut R) -> io::Result<Frame> {
    let mut data = Vec::new();
    let mut invalid = false;
    loop {
        let b = r.fill_buf()?;
        if b.is_empty() {
            return Ok(if !invalid && data.is_empty() {
                Frame::End
            } else {
                Frame::Invalid
            });
        }
        let end = b.iter().position(|&v| v == b'\n');
        let n = end.unwrap_or(b.len());
        if !invalid {
            if n > MAX_FRAME.saturating_sub(data.len()) {
                invalid = true;
                data.clear();
            } else {
                data.extend_from_slice(&b[..n]);
            }
        }
        r.consume(n + usize::from(end.is_some()));
        if end.is_some() {
            return Ok(if invalid {
                Frame::Invalid
            } else {
                Frame::Request(data)
            });
        }
    }
}
fn serve<R: BufRead, W: Write>(mut r: R, mut w: W) -> io::Result<()> {
    let mut s = session::Session::default();
    loop {
        let decoded = match frame(&mut r)? {
            Frame::End => return Ok(()),
            Frame::Invalid => None,
            Frame::Request(raw) => serde_json::from_slice::<session::Request>(&raw).ok(),
        };
        let reply = match decoded {
            Some(request) => s.dispatch(request),
            None => serde_json::json!({"v": 1, "id": 0, "ok": false, "error": "invalid_frame"}),
        };
        serde_json::to_writer(&mut w, &reply)?;
        w.write_all(b"\n")?;
        w.flush()?;
    }
}
fn main() {
    let arg = std::env::args().nth(1);
    match arg.as_deref() {
        Some("serve") => {
            if serve(io::stdin().lock(), io::stdout().lock()).is_err() {
                std::process::exit(2);
            }
        }
        Some("account") if std::env::args_os().len() == 2 => std::process::exit(account::run()),
        Some("infer") => std::process::exit(infer::run()),
        Some("infer-agent") if std::env::args_os().len() == 2 => {
            std::process::exit(infer::agent::run())
        }
        Some("list-local") if std::env::args_os().len() == 2 => {
            std::process::exit(local_directory::run())
        }
        Some("read-local") if std::env::args_os().len() == 2 => std::process::exit(local_read::run()),
        Some("threads") => {
            let mut args = std::env::args_os().skip(2);
            let Some(root) = args.next() else {
                std::process::exit(2)
            };
            if args.next().is_some() {
                std::process::exit(2);
            }
            std::process::exit(threads::run(std::path::Path::new(&root)));
        }
        Some("--version") => println!("sleepycore {} protocol=1", env!("CARGO_PKG_VERSION")),
        _ => {
            eprintln!("Usage: sleepycore serve|infer|infer-agent|list-local|read-local|account|threads ROOT|--version");
            std::process::exit(2);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn oversized_frame_resynchronizes() {
        let mut b = vec![b'a'; MAX_FRAME + 15];
        b.extend_from_slice(b"\n{\"v\":1,\"id\":3,\"op\":\"state\"}\n");
        let mut o = Vec::new();
        serve(&b[..], &mut o).unwrap();
        let s = String::from_utf8(o).unwrap();
        assert!(s.lines().next().unwrap().contains("invalid_frame"));
        assert!(s.lines().nth(1).unwrap().contains("\"ok\":true"));
    }
    #[test]
    fn unterminated_and_malformed_do_not_execute() {
        let mut o = Vec::new();
        serve(
            &b"{}not a frame\n{\"v\":1,\"id\":1,\"op\":\"clear\"}"[..],
            &mut o,
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(o)
                .unwrap()
                .matches("invalid_frame")
                .count(),
            2
        )
    }
}
