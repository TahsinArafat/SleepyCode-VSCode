//! Explicitly approved local directory listing. Traverse absolute directory
//! components without following links, pin the requested inode, and enumerate
//! that exact descriptor. The worker opens no file content.
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Read, Write};

const LIMIT: usize = 16 * 1024;
const MAX_VISITED: usize = 96;
const ERROR: &str = "unavailable";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    path: String,
    device: String,
    inode: String,
    // Only workspace search uses these two paired fields. Existing List
    // requests keep their older JSON shape and default traversal ceiling.
    limit: Option<usize>,
    parents: Option<Vec<Parent>>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Parent {
    depth: usize,
    dev: String,
    ino: String,
}
#[derive(Serialize)]
struct Listing {
    entries: Vec<Entry>,
    complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    visited: Option<usize>,
}
#[derive(Serialize)]
struct Entry {
    name: String,
    directory: bool,
}
fn parse<R: BufRead>(mut r: R) -> Result<Request, &'static str> {
    let mut data = Vec::new();
    r.by_ref()
        .take((LIMIT + 1) as u64)
        .read_until(b'\n', &mut data)
        .map_err(|_| ERROR)?;
    if data.len() > LIMIT
        || data.last() != Some(&b'\n')
        || !r.fill_buf().map_err(|_| ERROR)?.is_empty()
    {
        return Err(ERROR);
    }
    let q: Request = serde_json::from_slice(&data).map_err(|_| ERROR)?;
    let decimal = |s: &str| !s.is_empty() && s.len() <= 20 && s.bytes().all(|c| c.is_ascii_digit());
    match (&q.limit, &q.parents) {
        (None, None) => {}
        (Some(limit), Some(parents)) => {
            let depth = q.path.split('/').count().saturating_sub(1);
            if !(1..=MAX_VISITED).contains(limit)
                || !(1..=25).contains(&parents.len())
                || parents.first().is_none_or(|p| p.depth == 0)
                || parents
                    .last()
                    .is_none_or(|p| p.depth != depth || p.dev != q.device || p.ino != q.inode)
                || parents
                    .windows(2)
                    .any(|v| v[0].depth.checked_add(1) != Some(v[1].depth))
                || !parents.iter().all(|p| {
                    decimal(&p.dev) && decimal(&p.ino) && p.ino.parse::<u64>().is_ok_and(|i| i > 0)
                })
            {
                return Err(ERROR);
            }
        }
        _ => return Err(ERROR),
    }
    if q.path.is_empty()
        || q.path.len() > 4096
        || q.path.contains('\0')
        || q.device.is_empty()
        || q.device.len() > 20
        || q.inode.is_empty()
        || q.inode.len() > 20
    {
        return Err(ERROR);
    }
    Ok(q)
}

#[cfg(any(
    target_os = "macos",
    all(target_os = "linux", target_env = "gnu", target_arch = "x86_64")
))]
mod pinned {
    use super::{Entry, Listing, Request, ERROR, MAX_VISITED};
    use std::{
        ffi::CString,
        fs::File,
        mem::MaybeUninit,
        os::{
            fd::{AsRawFd, FromRawFd, IntoRawFd},
            unix::ffi::OsStrExt,
        },
        path::{Component, Path},
    };
    const NAME_LIMIT: usize = 240;
    const DIR_FLAGS: libc::c_int =
        libc::O_RDONLY | libc::O_CLOEXEC | libc::O_DIRECTORY | libc::O_NOFOLLOW;
    struct Dir(*mut libc::DIR);
    impl Drop for Dir {
        fn drop(&mut self) {
            // SAFETY: fdopendir succeeded and this owner closes it exactly once.
            unsafe {
                libc::closedir(self.0);
            }
        }
    }
    // All callers are synchronous in this single-threaded helper.
    #[cfg(target_os = "macos")]
    fn errno_ptr() -> *mut libc::c_int {
        unsafe { libc::__error() }
    }
    #[cfg(target_os = "linux")]
    fn errno_ptr() -> *mut libc::c_int {
        unsafe { libc::__errno_location() }
    }
    // A dirent can be shorter than size_of::<dirent>(). Do not turn the whole
    // Linux record or fixed-length d_name declaration into a reference.
    // SAFETY: entry is non-null and was just returned by readdir on this thread.
    unsafe fn entry_name(entry: *const libc::dirent) -> Option<CString> {
        #[cfg(target_os = "macos")]
        let (p, n) = {
            let n = usize::from(unsafe { (*entry).d_namlen });
            let p = unsafe { std::ptr::addr_of!((*entry).d_name).cast::<u8>() };
            if n == 0 || n > NAME_LIMIT || unsafe { *p.add(n) } != 0 {
                return None;
            }
            (p, n)
        };
        #[cfg(target_os = "linux")]
        let (p, n) = {
            let p = unsafe { std::ptr::addr_of!((*entry).d_name).cast::<u8>() };
            let available = usize::from(unsafe { (*entry).d_reclen })
                .checked_sub(std::mem::offset_of!(libc::dirent, d_name))?;
            // Only d_name through its first NUL is initialized; the record
            // length may also include alignment padding after that NUL.
            let n = (0..available.min(NAME_LIMIT + 1)).find(|&i| unsafe { *p.add(i) } == 0)?;
            if n == 0 {
                return None;
            }
            (p, n)
        };
        CString::new(unsafe { std::slice::from_raw_parts(p, n) }).ok()
    }
    fn identity(dir: &File) -> Result<(u64, u64), &'static str> {
        let mut st = MaybeUninit::<libc::stat>::uninit();
        // SAFETY: libc writes a stat value on success, dir remains open.
        if unsafe { libc::fstat(dir.as_raw_fd(), st.as_mut_ptr()) } != 0 {
            return Err(ERROR);
        }
        let st = unsafe { st.assume_init() };
        #[cfg(target_os = "macos")]
        let dev = st.st_dev as u64;
        #[cfg(target_os = "linux")]
        let dev = st.st_dev;
        Ok((dev, st.st_ino))
    }
    pub(super) fn list(q: Request) -> Result<Listing, &'static str> {
        if !q.path.starts_with('/')
            || q.path.starts_with("//")
            || q.path
                .split('/')
                .skip(1)
                .any(|x| x.is_empty() || x == "." || x == "..")
        {
            return Err(ERROR);
        }
        let expected = (
            q.device.parse::<u64>().map_err(|_| ERROR)?,
            q.inode.parse::<u64>().map_err(|_| ERROR)?,
        );
        if expected.1 == 0 {
            return Err(ERROR);
        }
        let mut dir = File::open("/").map_err(|_| ERROR)?;
        let mut count = 0;
        let mut parents = q.parents.iter().flatten().peekable();
        for component in Path::new(&q.path).components() {
            let Component::Normal(value) = component else {
                if component == Component::RootDir {
                    continue;
                }
                return Err(ERROR);
            };
            count += 1;
            if count > 64 {
                return Err(ERROR);
            }
            let name = CString::new(value.as_bytes()).map_err(|_| ERROR)?;
            // SAFETY: current directory is an owned descriptor; the CString is a
            // live NUL-terminated single component, flags require a real directory.
            let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), DIR_FLAGS) };
            if fd < 0 {
                return Err(ERROR);
            }
            // SAFETY: from_raw_fd exclusively adopts the descriptor just returned.
            dir = unsafe { File::from_raw_fd(fd) };
            if parents.peek().is_some_and(|p| p.depth == count) {
                let pin = parents.next().ok_or(ERROR)?;
                let expected = (
                    pin.dev.parse::<u64>().map_err(|_| ERROR)?,
                    pin.ino.parse::<u64>().map_err(|_| ERROR)?,
                );
                if identity(&dir)? != expected {
                    return Err(ERROR);
                }
            }
        }
        if parents.next().is_some() || identity(&dir)? != expected {
            return Err(ERROR);
        }
        let dup = dir.try_clone().map_err(|_| ERROR)?.into_raw_fd();
        // SAFETY: dup is a valid owned directory descriptor. fdopendir takes
        // ownership only on success. The original remains open for fstatat.
        let raw = unsafe { libc::fdopendir(dup) };
        if raw.is_null() {
            unsafe { libc::close(dup) };
            return Err(ERROR);
        }
        let stream = Dir(raw);
        let mut entries = Vec::new();
        let limit = q.limit.unwrap_or(MAX_VISITED);
        for visited in 0..limit {
            // SAFETY: the OS provides thread-local errno and the DIR is owned by
            // this thread. Each dirent is used only before the next readdir.
            let e = unsafe {
                *errno_ptr() = 0;
                libc::readdir(stream.0)
            };
            if e.is_null() {
                if unsafe { *errno_ptr() } != 0 {
                    return Err(ERROR);
                }
                return Ok(Listing {
                    entries,
                    complete: true,
                    visited: q.limit.map(|_| visited),
                });
            }
            let Some(leaf) = (unsafe { entry_name(e) }) else {
                continue;
            };
            let Ok(name) = leaf.to_str() else {
                continue;
            };
            if name.starts_with('.')
                || name
                    .chars()
                    .any(|c| c.is_control() || "/\\<>:\"|?*%".contains(c))
            {
                continue;
            }
            let mut info = MaybeUninit::<libc::stat>::uninit();
            // SAFETY: the d_name ends at a checked NUL, the parent descriptor
            // pins the listed directory, and this reads metadata without following a link.
            if unsafe {
                libc::fstatat(
                    dir.as_raw_fd(),
                    leaf.as_ptr(),
                    info.as_mut_ptr(),
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } != 0
            {
                continue;
            }
            let info = unsafe { info.assume_init() };
            let kind = info.st_mode & libc::S_IFMT;
            let directory = kind == libc::S_IFDIR;
            if !directory && (kind != libc::S_IFREG || info.st_nlink != 1) {
                continue;
            }
            entries.push(Entry {
                name: name.to_owned(),
                directory,
            });
        }
        Ok(Listing {
            entries,
            complete: false,
            visited: q.limit,
        })
    }
}

fn serve<R: BufRead, W: Write>(r: R, mut w: W) -> io::Result<()> {
    #[cfg(any(
        target_os = "macos",
        all(target_os = "linux", target_env = "gnu", target_arch = "x86_64")
    ))]
    let result = parse(r).and_then(pinned::list);
    #[cfg(not(any(
        target_os = "macos",
        all(target_os = "linux", target_env = "gnu", target_arch = "x86_64")
    )))]
    let result = parse(r).and(Err::<Listing, _>(ERROR));
    match result {
        Ok(x) => {
            let mut response = serde_json::to_value(x)?;
            response["ok"] = serde_json::Value::Bool(true);
            serde_json::to_writer(&mut w, &response)?;
        }
        Err(e) => serde_json::to_writer(&mut w, &serde_json::json!({"ok":false,"error":e}))?,
    }
    w.write_all(b"\n")?;
    w.flush()
}
pub(crate) fn run() -> i32 {
    if serve(io::stdin().lock(), io::stdout().lock()).is_ok() {
        0
    } else {
        2
    }
}

#[cfg(all(
    test,
    any(
        target_os = "macos",
        all(target_os = "linux", target_env = "gnu", target_arch = "x86_64")
    )
))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{symlink, MetadataExt},
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };
    struct Temp(PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn fixture() -> Temp {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let t = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("sleepy-dir-fixture-{}-{now}", std::process::id()));
        fs::create_dir(&t).unwrap();
        Temp(t)
    }
    fn request(p: &std::path::Path, device: u64, inode: u64) -> serde_json::Value {
        let mut out = Vec::new();
        let raw =
            serde_json::json!({"path":p,"device":device.to_string(),"inode":inode.to_string()})
                .to_string()
                + "\n";
        serve(raw.as_bytes(), &mut out).unwrap();
        serde_json::from_slice(&out).unwrap()
    }
    #[test]
    fn enumerate_pinned_directory_skip_links_and_hidden_and_cap_work() {
        let root = fixture();
        let p = root.0.join("src");
        fs::create_dir(&p).unwrap();
        fs::write(p.join("readme.txt"), "disposable").unwrap();
        fs::create_dir(p.join("sub")).unwrap();
        fs::write(p.join(".credential"), "no").unwrap();
        fs::write(root.0.join("other.txt"), "no").unwrap();
        symlink(root.0.join("other.txt"), p.join("link.txt")).unwrap();
        fs::hard_link(root.0.join("other.txt"), p.join("hard.txt")).unwrap();
        let m = fs::metadata(&p).unwrap();
        let r = request(&p, m.dev(), m.ino());
        assert_eq!(r["complete"], true);
        let names = r["entries"].as_array().unwrap();
        assert_eq!(names.len(), 2);
        assert!(names.contains(&serde_json::json!({"name":"sub","directory":true})));
        assert!(names.contains(&serde_json::json!({"name":"readme.txt","directory":false})));
        for i in 0..103 {
            fs::write(p.join(format!("{i}.txt")), "x").unwrap();
        }
        let r = request(&p, m.dev(), m.ino());
        assert_eq!(r["complete"], false);
        assert!(r["entries"].as_array().unwrap().len() <= 96);
    }
    #[test]
    fn rejects_path_aliases_and_wrong_identity_before_enumeration() {
        let root = fixture();
        let p = root.0.join("src");
        fs::create_dir(&p).unwrap();
        fs::create_dir(p.join("docs")).unwrap();
        let m = fs::metadata(p.join("docs")).unwrap();
        let alias = root.0.join("alias");
        symlink(&p, &alias).unwrap();
        assert_eq!(request(&alias.join("docs"), m.dev(), m.ino())["ok"], false);
        assert_eq!(request(&p.join("docs"), m.dev(), m.ino() + 1)["ok"], false);
        assert_eq!(
            request(&p.join("../src/docs"), m.dev(), m.ino())["ok"],
            false
        );
    }
}
