//! Supported local agent file input through a descriptor chain. Only adjacent pinned
//! directory identities and the exact saved small UTF-8 file may be opened.
//! No shell, network, subprocess or workspace storage access here.
use serde::Deserialize;
use std::io::{self, BufRead, Read, Write};

const MAX_FRAME: usize = 16 * 1024;
const MAX_FILE: u64 = 16 * 1024;
const ERROR: &str = "unavailable";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Job {
    path: String,
    parents: Vec<Parent>,
    file: Expected,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Parent {
    depth: usize,
    dev: String,
    ino: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expected {
    dev: String,
    ino: String,
    nlink: String,
    size: String,
    mode: String,
    mtime: String,
    ctime: String,
}

fn uint(s: &str) -> Result<u64, &'static str> {
    if s.is_empty() || s.len() > 20 || !s.bytes().all(|x| x.is_ascii_digit()) {
        return Err(ERROR);
    }
    s.parse().map_err(|_| ERROR)
}

fn nanos(s: &str) -> Result<i128, &'static str> {
    let value = s.strip_prefix('-').unwrap_or(s);
    if value.is_empty() || value.len() > 24 || !value.bytes().all(|x| x.is_ascii_digit()) {
        return Err(ERROR);
    }
    s.parse().map_err(|_| ERROR)
}

fn parse<R: BufRead>(mut r: R) -> Result<Job, &'static str> {
    let mut frame = Vec::new();
    r.by_ref().take((MAX_FRAME + 1) as u64)
        .read_until(b'\n', &mut frame).map_err(|_| ERROR)?;
    if frame.len() > MAX_FRAME || frame.last() != Some(&b'\n')
        || !r.fill_buf().map_err(|_| ERROR)?.is_empty()
    {
        return Err(ERROR);
    }
    let q: Job = serde_json::from_slice(&frame).map_err(|_| ERROR)?;
    if !q.path.starts_with('/') || q.path.starts_with("//") || q.path.len() > 4096
        || q.path.contains('\0') || q.path.split('/').skip(1).any(|s|s.is_empty()||s=="."||s=="..")
    {
        return Err(ERROR);
    }
    let count = q.path.split('/').count() - 1;
    if !(2..=64).contains(&count) || q.parents.is_empty() || q.parents.len() > 25
        || q.parents[0].depth == 0 || q.parents.last().map(|x|x.depth)!=Some(count-1)
        || q.parents.windows(2).any(|x|x[0].depth.checked_add(1)!=Some(x[1].depth))
    {
        return Err(ERROR);
    }
    for p in &q.parents {
        uint(&p.dev)?;
        if uint(&p.ino)? == 0 { return Err(ERROR); }
    }
    uint(&q.file.dev)?;
    if uint(&q.file.ino)?==0 || uint(&q.file.nlink)?!=1
        || uint(&q.file.size)?>MAX_FILE || uint(&q.file.mode)?>65535
    {
        return Err(ERROR);
    }
    nanos(&q.file.mtime)?;
    nanos(&q.file.ctime)?;
    Ok(q)
}

#[cfg(any(target_os="macos",all(target_os="linux",target_env="gnu",target_arch="x86_64")))]
mod pinned {
    use super::*;
    use std::{
        ffi::{CStr, CString},
        fs::File,
        mem::MaybeUninit,
        os::fd::{AsRawFd, FromRawFd},
    };
    const DIR_FLAGS: libc::c_int = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_DIRECTORY | libc::O_NOFOLLOW;
    const FILE_FLAGS: libc::c_int = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;

    fn open(parent: &File, leaf: &CStr, flags: libc::c_int) -> Result<File, &'static str> {
        // SAFETY: parent owns a live descriptor, leaf is a NUL-terminated single
        // path component, flags don't create files or take a mode argument.
        let fd = unsafe { libc::openat(parent.as_raw_fd(), leaf.as_ptr(), flags) };
        if fd < 0 { return Err(ERROR); }
        // SAFETY: the just-returned descriptor is owned here exactly once.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn inspect(file: &File) -> Result<libc::stat, &'static str> {
        let mut st = MaybeUninit::uninit();
        // SAFETY: valid descriptor; successful fstat fills the allocated stat.
        if unsafe { libc::fstat(file.as_raw_fd(), st.as_mut_ptr()) } != 0 { return Err(ERROR); }
        Ok(unsafe { st.assume_init() })
    }

    fn inspect_leaf(parent: &File, leaf: &CStr) -> Result<libc::stat, &'static str> {
        let mut st = MaybeUninit::uninit();
        // SAFETY: no leaf link is followed; successful fstatat fills the stat.
        if unsafe { libc::fstatat(parent.as_raw_fd(), leaf.as_ptr(), st.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW) } != 0 {
            return Err(ERROR);
        }
        Ok(unsafe { st.assume_init() })
    }

    fn device_id(s: &libc::stat) -> u64 {
        #[cfg(target_os = "macos")]
        { s.st_dev as u64 }
        #[cfg(target_os = "linux")]
        { s.st_dev }
    }
    #[derive(PartialEq, Eq)]
    struct Fingerprint {
        dev: u64, ino: u64, nlink: u64, size: u64, mode: u64,
        mtime: i128, ctime: i128,
    }
    impl Fingerprint {
        fn expected(e: &Expected) -> Result<Self, &'static str> {
            Ok(Self { dev:uint(&e.dev)?, ino:uint(&e.ino)?, nlink:uint(&e.nlink)?,
                size:uint(&e.size)?, mode:uint(&e.mode)?, mtime:nanos(&e.mtime)?, ctime:nanos(&e.ctime)? })
        }
        fn scanned(s: libc::stat) -> Result<Self, &'static str> {
            if s.st_mode & libc::S_IFMT != libc::S_IFREG || s.st_nlink != 1 || s.st_size < 0 || s.st_size as u64 > MAX_FILE {
                return Err(ERROR);
            }
            Ok(Self { dev:device_id(&s), ino:s.st_ino, nlink:1,
                size:s.st_size as u64, mode:u64::from(s.st_mode),
                mtime:i128::from(s.st_mtime)*1_000_000_000+i128::from(s.st_mtime_nsec),
                ctime:i128::from(s.st_ctime)*1_000_000_000+i128::from(s.st_ctime_nsec) })
        }
    }

    pub(super) fn read(q: Job) -> Result<String, &'static str> {
        let mut parts = q.path.split('/').skip(1).collect::<Vec<_>>();
        let leaf = CString::new(parts.pop().ok_or(ERROR)?).map_err(|_| ERROR)?;
        let mut parent = File::open("/").map_err(|_| ERROR)?;
        let mut expected_dirs = q.parents.iter().peekable();
        for (i, name) in parts.into_iter().enumerate() {
            let name = CString::new(name).map_err(|_| ERROR)?;
            parent = open(&parent, &name, DIR_FLAGS)?;
            if expected_dirs.peek().is_some_and(|d| d.depth == i + 1) {
                let d = expected_dirs.next().ok_or(ERROR)?;
                let stat = inspect(&parent)?;
                if (device_id(&stat), stat.st_ino) != (uint(&d.dev)?, uint(&d.ino)?) {
                    return Err(ERROR);
                }
            }
        }
        if expected_dirs.next().is_some() { return Err(ERROR); }
        let expected = Fingerprint::expected(&q.file)?;
        if Fingerprint::scanned(inspect_leaf(&parent, &leaf)?)? != expected { return Err(ERROR); }
        let f = open(&parent, &leaf, FILE_FLAGS)?;
        if Fingerprint::scanned(inspect(&f)?)? != expected { return Err(ERROR); }
        let mut data = Vec::with_capacity(expected.size as usize);
        (&f).take(expected.size + 1).read_to_end(&mut data).map_err(|_| ERROR)?;
        if data.len() != expected.size as usize || Fingerprint::scanned(inspect(&f)?)? != expected
            || Fingerprint::scanned(inspect_leaf(&parent, &leaf)?)? != expected
        {
            return Err(ERROR);
        }
        String::from_utf8(data).map_err(|_| "not_text")
    }
}

fn serve<R: BufRead,W: Write>(r:R,mut w:W)->io::Result<()>{
    #[cfg(any(target_os="macos",all(target_os="linux",target_env="gnu",target_arch="x86_64")))]
    let result = parse(r).and_then(pinned::read);
    #[cfg(not(any(target_os="macos",all(target_os="linux",target_env="gnu",target_arch="x86_64"))))]
    let result = parse(r).and(Err::<String,_>(ERROR));
    let v = match result {
        Ok(text)=>serde_json::json!({"ok":true,"text":text}),
        Err(error)=>serde_json::json!({"ok":false,"error":error}),
    };
    serde_json::to_writer(&mut w,&v)?;
    w.write_all(b"\n")?;
    w.flush()
}

pub(crate) fn run()->i32 {
    if serve(io::stdin().lock(),io::stdout().lock()).is_ok(){0}else{2}
}

#[cfg(all(test,any(target_os="macos",all(target_os="linux",target_env="gnu",target_arch="x86_64"))))]
mod tests {
    use super::*;
    use serde_json::{json,Value};
    use std::{fs,os::unix::fs::{symlink,MetadataExt},path::{Path,PathBuf},time::{SystemTime,UNIX_EPOCH}};

    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) { let _=fs::remove_dir_all(&self.0); }
    }
    fn fixture()->Fixture {
        let t=SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let folder=std::env::temp_dir().canonicalize().unwrap().join(format!("sleepy-pinned-read-{}-{t}",std::process::id()));
        fs::create_dir(&folder).unwrap();
        Fixture(folder)
    }
    fn attestation(root:&Path,file:&Path)->Value {
        let stat=fs::metadata(file).unwrap();
        let parent=fs::metadata(root).unwrap();
        json!({"path":file,"parents":[{"depth":root.components().count()-1,"dev":parent.dev().to_string(),"ino":parent.ino().to_string()}],
            "file":{"dev":stat.dev().to_string(),"ino":stat.ino().to_string(),"nlink":stat.nlink().to_string(),
                "mode":stat.mode().to_string(),"size":stat.size().to_string(),
                "mtime":(i128::from(stat.mtime())*1_000_000_000+i128::from(stat.mtime_nsec())).to_string(),
                "ctime":(i128::from(stat.ctime())*1_000_000_000+i128::from(stat.ctime_nsec())).to_string()}})
    }
    fn request(q:Value)->Value {
        let mut data=Vec::new();
        let q=q.to_string()+"\n";
        serve(q.as_bytes(),&mut data).unwrap();
        serde_json::from_slice(&data).unwrap()
    }
    #[test]
    fn exact_unicode_and_empty_files_then_stale_facts_refuse() {
        let f=fixture();let sample=f.0.join("basic.txt");
        fs::write(&sample,"বাংলা\r\nfixture").unwrap();
        let a=attestation(&f.0,&sample);
        assert_eq!(request(a.clone())["text"],"বাংলা\r\nfixture");
        let mut stale=a.clone();stale["parents"][0]["ino"]=json!("1");
        assert_eq!(request(stale)["ok"],false);
        fs::write(&sample,"x").unwrap();
        assert_eq!(request(a)["ok"],false);
        fs::write(&sample,"").unwrap();
        assert_eq!(request(attestation(&f.0,&sample))["text"],"");
    }
    #[test]
    fn leaf_and_ancestor_aliases_and_linked_files_refuse() {
        let f=fixture();let d=f.0.join("folder");fs::create_dir(&d).unwrap();
        let sample=d.join("basic.txt");fs::write(&sample,"fixture").unwrap();
        let a=attestation(&d,&sample);
        let symlink_dir=f.0.join("alias");symlink(&d,&symlink_dir).unwrap();
        let mut b=a.clone();b["path"]=json!(symlink_dir.join("basic.txt"));
        assert_eq!(request(b)["ok"],false);
        let leaf=d.join("alias.txt");symlink(&sample,&leaf).unwrap();
        let mut b=a.clone();b["path"]=json!(leaf);
        assert_eq!(request(b)["ok"],false);
        fs::hard_link(&sample,d.join("hard.txt")).unwrap();
        assert_eq!(request(a)["ok"],false);
    }
}
