//! Dedicated, versioned storage owned only by this native subcommand. The app's
//! OS file lock is held across each operation and released by the OS on exit.
//! The checksums detect torn/accidentally modified files, not a hostile user with
//! write access to their own extension storage. Do not store this DB on shares.
use super::*;
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions, TryLockError};
use std::io::Read;
use std::path::{Component, PathBuf};
use std::thread;
use std::time::Duration;

const HOME: &str = "rust-named-threads-v1";
const LOCK: &str = ".rust-named-threads-v1.lock";
const INIT: &str = ".rust-named-threads-v1.init";
const INDEX: &str = "index.bin";
const INDEX_NEXT: &str = ".index.next";
const JOURNAL: &str = "append.bin";
const JOURNAL_NEXT: &str = ".append.next";
const PAIR_NEXT: &str = ".pair.next";
const INDEX_CAP: usize = 64 * 1024;
const JOURNAL_CAP: usize = 256;
const PAIR_HEAD: usize = 32;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Garbage {
    id: u64,
    first: u64,
    count: u64,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Index {
    pub(super) threads: Vec<Thread>,
    clear: Option<Garbage>,
}
impl Index {
    pub(super) fn totals(&self) -> (u64, u64) {
        self.threads.iter().fold((0, 0), |(count, bytes), t| {
            (count + t.count, bytes + t.bytes)
        })
    }
    fn valid(&self) -> bool {
        if self.threads.len() > MAX_ROOMS
            || self
                .threads
                .iter()
                .enumerate()
                .any(|(i, t)| t.id != (i + 1) as u64 || !t.valid())
        {
            return false;
        }
        let (count, bytes) = self.totals();
        if count > MAX_RECORDS || bytes > MAX_BYTES {
            return false;
        }
        if let Some(g) = &self.clear {
            if !positive(g.id)
                || !positive(g.first)
                || g.first % 2 != 1
                || g.count == 0
                || g.count % 2 != 0
                || g.count > MAX_RECORDS
            {
                return false;
            }
            return self.threads.get((g.id - 1) as usize).is_some_and(|t| {
                t.id == g.id && t.count == 0 && g.first.checked_add(g.count) == Some(t.first)
            });
        }
        true
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Append {
    id: u64,
    seq: u64,
    revision: u64,
    bytes: u64,
}
impl Append {
    fn valid(&self) -> bool {
        positive(self.id)
            && positive(self.seq)
            && self.seq % 2 == 1
            && positive(self.revision)
            && self.bytes >= 2
            && self.bytes <= (PROMPT_BYTES + REPLY_BYTES) as u64
    }
}

pub(super) struct Store {
    home: PathBuf,
    _lock: File,
    pub(super) index: Index,
}
impl Store {
    pub(super) fn open(root: &Path, create: bool) -> Result<Option<Self>> {
        if !root.is_absolute()
            || !root.components().any(|x| matches!(x, Component::Normal(_)))
            || root.components().any(|x| matches!(x, Component::ParentDir))
        {
            return Err("storage");
        }
        #[cfg(windows)]
        {
            use std::path::Prefix;
            let Some(Component::Prefix(p)) = root.components().next() else {
                return Err("storage");
            };
            if !matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
                return Err("storage");
            }
        }
        if !directory(root)? {
            if !create {
                return Ok(None);
            }
            mkdir(root, true)?;
        }
        if !directory(root)? {
            return Err("storage");
        }
        let root = fs::canonicalize(root).map_err(|_| "storage")?;
        let home = root.join(HOME);
        let present = directory(&home)?;
        if !present && !create {
            return Ok(None);
        }
        let lock = take_lock(&root.join(LOCK), !present && create)?;
        if !directory(&home)? {
            if !create {
                return Ok(None);
            }
            initialize(&root, &home)?;
        }
        let index: Index = decode_envelope(&read_file(&home.join(INDEX), INDEX_CAP)?, b"SLI1")?;
        if !index.valid() {
            return Err("damaged");
        }
        Ok(Some(Self {
            home,
            _lock: lock,
            index,
        }))
    }
    fn index_of(&self, id: u64) -> Result<usize> {
        let i = id
            .checked_sub(1)
            .and_then(|n| usize::try_from(n).ok())
            .ok_or("not_found")?;
        if self.index.threads.get(i).is_none_or(|t| t.id != id) {
            return Err("not_found");
        }
        Ok(i)
    }
    pub(super) fn thread(&self, id: u64) -> Result<&Thread> {
        Ok(&self.index.threads[self.index_of(id)?])
    }
    pub(super) fn thread_mut(&mut self, id: u64) -> Result<&mut Thread> {
        let i = self.index_of(id)?;
        Ok(&mut self.index.threads[i])
    }
    fn pair_path(&self, id: u64, seq: u64) -> PathBuf {
        self.home.join(format!("t-{id:04x}-p-{seq:016x}.bin"))
    }
    pub(super) fn pair(&self, id: u64, seq: u64) -> Result<Pair> {
        let b = read_file(
            &self.pair_path(id, seq),
            PAIR_HEAD + PROMPT_BYTES + REPLY_BYTES,
        )?;
        decode_pair(&b, id, seq)
    }
    pub(super) fn save(&self) -> Result<()> {
        if !self.index.valid() {
            return Err("damaged");
        }
        let b = envelope(&self.index, b"SLI1", INDEX_CAP)?;
        replace(&self.home, INDEX, INDEX_NEXT, &b)
    }
    pub(super) fn recover(&mut self) -> Result<()> {
        // Do not browse or rebuild active conversations. Only recover the
        // bounded append receipt / an already confirmed clear before mutation.
        let j = self.home.join(JOURNAL);
        if metadata(&j)?.is_some() {
            if self.index.clear.is_some() {
                return Err("damaged");
            }
            let receipt: Append = decode_envelope(&read_file(&j, JOURNAL_CAP)?, b"SLJ1")?;
            if !receipt.valid() {
                return Err("damaged");
            }
            let thread = self.thread(receipt.id).map_err(|_| "damaged")?;
            let p = self.pair_path(receipt.id, receipt.seq);
            let committed = thread.revision == receipt.revision + 1
                && thread.count >= 2
                && thread.next() == receipt.seq + 2;
            let uncommitted = thread.revision == receipt.revision && thread.next() == receipt.seq;
            if !committed && !uncommitted {
                return Err("damaged");
            }
            if committed || metadata(&p)?.is_some() {
                if self.pair(receipt.id, receipt.seq)?.bytes() != receipt.bytes {
                    return Err("damaged");
                }
                // An orphan outside the index was never made visible.
                if uncommitted {
                    unlink(&p)?;
                }
            }
            unlink(&self.home.join(PAIR_NEXT))?;
            unlink(&j)?;
            directory_sync(&self.home)?;
        } else if metadata(&self.home.join(PAIR_NEXT))?.is_some() {
            // A pair staging file can only exist after the durable receipt.
            return Err("damaged");
        }
        self.finish_clear()
    }
    pub(super) fn complete(&mut self, t: Thread, seq: u64, revision: u64, b: &[u8]) -> Result<()> {
        let p = self.pair_path(t.id, seq);
        if metadata(&p)?.is_some() || metadata(&self.home.join(JOURNAL))?.is_some() {
            return Err("damaged");
        }
        let receipt = Append {
            id: t.id,
            seq,
            revision,
            bytes: (b.len() - PAIR_HEAD) as u64,
        };
        let j = envelope(&receipt, b"SLJ1", JOURNAL_CAP)?;
        replace(&self.home, JOURNAL, JOURNAL_NEXT, &j)?;
        let staging = self.home.join(PAIR_NEXT);
        write_new(&staging, b)?;
        fs::rename(&staging, p).map_err(|_| "storage")?;
        directory_sync(&self.home)?;
        let id = t.id;
        *self.thread_mut(id)? = t;
        // Publishing the synced index is the sole transaction commit point.
        self.save()?;
        // A later writer may reconcile the durable receipt if a crash (or an
        // antivirus file lock) prevented cleanup. Do not report an already
        // acknowledged pair as unwritten because cleanup failed.
        if unlink(&self.home.join(JOURNAL)).is_ok() {
            let _ = directory_sync(&self.home);
        }
        Ok(())
    }
    pub(super) fn clear(&mut self, requested: &Thread) -> Result<()> {
        let mut new = requested.clone();
        if new.count != 0 {
            let garbage = Garbage {
                id: new.id,
                first: new.first,
                count: new.count,
            };
            // Check every target before the deletion is committed, without
            // reading any document or arbitrary child name.
            for seq in (new.first..new.next()).step_by(2) {
                plain_file(metadata(&self.pair_path(new.id, seq))?.ok_or("damaged")?)?;
            }
            new.first = new.next();
            new.count = 0;
            new.bytes = 0;
            self.index.clear = Some(garbage);
        }
        let id = new.id;
        *self.thread_mut(id)? = new;
        self.save()?;
        self.finish_clear()
    }
    fn finish_clear(&mut self) -> Result<()> {
        if let Some(g) = self.index.clear.clone() {
            // Only continue the exact previously confirmed clear range. The
            // index already hides it and no sequence in this range can recur.
            for seq in (g.first..g.first + g.count).step_by(2) {
                unlink(&self.pair_path(g.id, seq))?;
            }
            directory_sync(&self.home)?;
            self.index.clear = None;
            self.save()?;
        }
        Ok(())
    }
}

fn mkdir(p: &Path, recursive: bool) -> Result<()> {
    let mut b = DirBuilder::new();
    b.recursive(recursive);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(p).map_err(|_| "storage")
}
fn metadata(p: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(p) {
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("storage"),
    }
}
fn reparse(m: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return true;
        } // FILE_ATTRIBUTE_REPARSE_POINT
    }
    m.file_type().is_symlink()
}
fn directory(p: &Path) -> Result<bool> {
    match metadata(p)? {
        None => Ok(false),
        Some(m) if m.is_dir() && !reparse(&m) => Ok(true),
        _ => Err("damaged"),
    }
}
fn plain_file(m: Metadata) -> Result<Metadata> {
    if !m.is_file() || reparse(&m) {
        return Err("damaged");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.nlink() != 1 {
            return Err("damaged");
        }
    }
    Ok(m)
}
fn same_file(a: &Metadata, b: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if a.ino() != b.ino() || a.dev() != b.dev() {
            return false;
        }
    }
    a.len() == b.len()
}
fn options() -> OpenOptions {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Open a reparse point itself rather than following it. The metadata
        // checks below then reject its attributes before reading any bytes.
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    options
}
fn open_file(p: &Path, write: bool, stat: &Metadata) -> Result<File> {
    let f = options()
        .read(true)
        .write(write)
        .open(p)
        .map_err(|_| "storage")?;
    let opened = plain_file(f.metadata().map_err(|_| "storage")?)?;
    let after = plain_file(metadata(p)?.ok_or("damaged")?)?;
    if !same_file(stat, &opened) || !same_file(&after, &opened) {
        return Err("damaged");
    }
    Ok(f)
}
fn read_file(p: &Path, cap: usize) -> Result<Vec<u8>> {
    let m = plain_file(metadata(p)?.ok_or("damaged")?)?;
    if m.len() > cap as u64 {
        return Err("damaged");
    }
    let f = open_file(p, false, &m)?;
    let mut b = Vec::with_capacity(m.len() as usize);
    f.take(cap as u64 + 1)
        .read_to_end(&mut b)
        .map_err(|_| "storage")?;
    if b.len() as u64 != m.len() {
        return Err("damaged");
    }
    Ok(b)
}
fn write_new(p: &Path, b: &[u8]) -> Result<()> {
    let mut f = options()
        .write(true)
        .create_new(true)
        .open(p)
        .map_err(|_| "storage")?;
    f.write_all(b)
        .and_then(|_| f.sync_all())
        .map_err(|_| "storage")
}
fn unlink(p: &Path) -> Result<()> {
    if let Some(m) = metadata(p)? {
        plain_file(m)?;
        fs::remove_file(p).map_err(|_| "storage")?;
    }
    Ok(())
}
fn take_lock(p: &Path, create: bool) -> Result<File> {
    let opened = match metadata(p)? {
        Some(m) => open_file(p, true, &plain_file(m)?)?,
        None if create => match options().read(true).write(true).create_new(true).open(p) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                open_file(p, true, &plain_file(metadata(p)?.ok_or("damaged")?)?)?
            }
            Err(_) => return Err("storage"),
        },
        None => return Err("damaged"),
    };
    if opened.metadata().map_err(|_| "storage")?.len() != 0 {
        return Err("damaged");
    }
    for _ in 0..60 {
        match opened.try_lock() {
            Ok(()) => return Ok(opened),
            Err(TryLockError::WouldBlock) => thread::sleep(Duration::from_millis(10)),
            Err(TryLockError::Error(_)) => return Err("storage"),
        }
    }
    Err("busy")
}
fn directory_sync(p: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(p)
        .and_then(|d| d.sync_all())
        .map_err(|_| "storage")?;
    // Windows Rust has atomic ReplaceFile/MoveFileEx semantics, but no
    // portable std directory flush. All record and index files still sync_all.
    let _ = p;
    Ok(())
}
fn replace(d: &Path, name: &str, temp: &str, b: &[u8]) -> Result<()> {
    let t = d.join(temp);
    let dest = d.join(name);
    if let Some(m) = metadata(&dest)? {
        plain_file(m)?;
    }
    unlink(&t)?;
    write_new(&t, b)?;
    fs::rename(&t, dest).map_err(|_| "storage")?;
    directory_sync(d)
}
fn initialize(root: &Path, home: &Path) -> Result<()> {
    let stage = root.join(INIT);
    if directory(&stage)? {
        // The only legitimate interrupted stage can contain one disposable
        // empty index. Never traverse or delete unknown files.
        let mut it = fs::read_dir(&stage).map_err(|_| "storage")?;
        if let Some(e) = it.next() {
            let e = e.map_err(|_| "storage")?;
            if e.file_name() != INDEX || it.next().is_some() {
                return Err("damaged");
            }
            plain_file(metadata(&e.path())?.ok_or("damaged")?)?;
            unlink(&e.path())?;
        }
        fs::remove_dir(&stage).map_err(|_| "storage")?;
    }
    mkdir(&stage, false)?;
    let b = envelope(&Index::default(), b"SLI1", INDEX_CAP)?;
    write_new(&stage.join(INDEX), &b)?;
    directory_sync(&stage)?;
    fs::rename(stage, home).map_err(|_| "storage")?;
    directory_sync(root)
}

fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    for (i, value) in table.iter_mut().enumerate() {
        let mut n = i as u32;
        for _ in 0..8 {
            n = (n >> 1) ^ if n & 1 != 0 { 0xedb88320 } else { 0 };
        }
        *value = n;
    }
    table
}
fn checksum(parts: &[&[u8]]) -> u32 {
    use std::sync::OnceLock;
    static TABLE: OnceLock<[u32; 256]> = OnceLock::new();
    let table = TABLE.get_or_init(crc_table);
    let mut state = !0u32;
    for b in parts.iter().flat_map(|s| s.iter()) {
        state = table[((state ^ u32::from(*b)) & 255) as usize] ^ (state >> 8);
    }
    !state
}
fn envelope<T: Serialize>(x: &T, magic: &[u8; 4], cap: usize) -> Result<Vec<u8>> {
    let body = serde_json::to_vec(x).map_err(|_| "damaged")?;
    if body.len() + 8 > cap {
        return Err("quota");
    }
    let mut out = Vec::with_capacity(body.len() + 8);
    out.extend_from_slice(magic);
    out.extend_from_slice(&checksum(&[&body]).to_le_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}
fn decode_envelope<T: serde::de::DeserializeOwned>(b: &[u8], magic: &[u8; 4]) -> Result<T> {
    if b.len() < 8
        || &b[0..4] != magic
        || u32::from_le_bytes(b[4..8].try_into().unwrap()) != checksum(&[&b[8..]])
    {
        return Err("damaged");
    }
    serde_json::from_slice(&b[8..]).map_err(|_| "damaged")
}
pub(super) fn encode_pair(id: u64, seq: u64, p: &Pair) -> Vec<u8> {
    let mut b = Vec::with_capacity(PAIR_HEAD + p.bytes() as usize);
    b.extend_from_slice(b"SLP1");
    b.extend_from_slice(&id.to_le_bytes());
    b.extend_from_slice(&seq.to_le_bytes());
    b.extend_from_slice(&(p.user.len() as u32).to_le_bytes());
    b.extend_from_slice(&(p.assistant.len() as u32).to_le_bytes());
    b.extend_from_slice(&checksum(&[&b, p.user.as_bytes(), p.assistant.as_bytes()]).to_le_bytes());
    b.extend_from_slice(p.user.as_bytes());
    b.extend_from_slice(p.assistant.as_bytes());
    b
}
fn decode_pair(b: &[u8], id: u64, seq: u64) -> Result<Pair> {
    if b.len() <= PAIR_HEAD
        || &b[0..4] != b"SLP1"
        || u64::from_le_bytes(b[4..12].try_into().unwrap()) != id
        || u64::from_le_bytes(b[12..20].try_into().unwrap()) != seq
    {
        return Err("damaged");
    }
    let a = u32::from_le_bytes(b[20..24].try_into().unwrap()) as usize;
    let z = u32::from_le_bytes(b[24..28].try_into().unwrap()) as usize;
    if a > PROMPT_BYTES
        || z > REPLY_BYTES
        || a == 0
        || z == 0
        || b.len() != PAIR_HEAD + a + z
        || u32::from_le_bytes(b[28..32].try_into().unwrap())
            != checksum(&[&b[..28], &b[PAIR_HEAD..]])
    {
        return Err("damaged");
    }
    let p = Pair {
        user: std::str::from_utf8(&b[PAIR_HEAD..PAIR_HEAD + a])
            .map_err(|_| "damaged")?
            .to_owned(),
        assistant: std::str::from_utf8(&b[PAIR_HEAD + a..])
            .map_err(|_| "damaged")?
            .to_owned(),
    };
    if !p.valid() {
        return Err("damaged");
    }
    Ok(p)
}
#[cfg(test)]
pub(super) mod fixtures {
    use super::*;
    pub fn paths(root: &Path) -> (PathBuf, PathBuf) {
        let home = root.join(HOME);
        (home.join(INDEX), home.join("t-0001-p-0000000000000001.bin"))
    }
    pub fn place_append(root: &Path, committed: bool, contents: Option<Pair>) {
        let mut s = Store::open(root, false).unwrap().unwrap();
        let t = s.thread(1).unwrap().clone();
        let seq = t.next();
        let id = t.id;
        let bytes = contents.as_ref().map_or(2, Pair::bytes);
        let receipt = Append {
            id,
            seq,
            revision: t.revision,
            bytes,
        };
        replace(
            &s.home,
            JOURNAL,
            JOURNAL_NEXT,
            &envelope(&receipt, b"SLJ1", JOURNAL_CAP).unwrap(),
        )
        .unwrap();
        if let Some(p) = contents {
            write_new(&s.pair_path(id, seq), &encode_pair(id, seq, &p)).unwrap();
        } else {
            write_new(&s.home.join(PAIR_NEXT), b"interrupted").unwrap();
        }
        if committed {
            let t = s.thread_mut(1).unwrap();
            t.count += 2;
            t.revision += 1;
            t.bytes += bytes;
            s.save().unwrap();
        }
    }
    pub fn place_clear(root: &Path) {
        let mut s = Store::open(root, false).unwrap().unwrap();
        let t = s.thread_mut(1).unwrap();
        let g = Garbage {
            id: 1,
            first: t.first,
            count: t.count,
        };
        t.first = t.next();
        t.count = 0;
        t.bytes = 0;
        t.revision += 1;
        s.index.clear = Some(g);
        s.save().unwrap();
    }
    pub fn lock(root: &Path) -> File {
        take_lock(&root.join(LOCK), false).unwrap()
    }
    pub fn fill(root: &Path, count: u64, bytes: u64) {
        // Real, synthetically generated immutable records at the quotas, but
        // without four thousand redundant fsyncs in the fixture constructor.
        let mut s = Store::open(root, false).unwrap().unwrap();
        let old = s.thread(1).unwrap().clone();
        let mut remaining = bytes - old.bytes;
        let mut left = count - old.count;
        for seq in (old.next()..old.first + count).step_by(2) {
            left -= 2;
            let size = (remaining - left).min((PROMPT_BYTES + REPLY_BYTES) as u64) as usize;
            let user = (size - 1).min(PROMPT_BYTES);
            let pair = Pair {
                user: "u".repeat(user),
                assistant: "a".repeat(size - user),
            };
            Pair::check(&pair.user, &pair.assistant).unwrap();
            fs::write(s.pair_path(1, seq), encode_pair(1, seq, &pair)).unwrap();
            remaining -= size as u64;
        }
        assert_eq!((remaining, left), (0, 0));
        let t = s.thread_mut(1).unwrap();
        t.count = count;
        t.bytes = bytes;
        t.revision += (count - old.count) / 2;
        s.save().unwrap();
    }
}
