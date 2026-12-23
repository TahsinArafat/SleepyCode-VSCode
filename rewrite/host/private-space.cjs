'use strict';
// Account-scoped, local extension storage. This is namespace isolation, not
// encryption or a sandbox against the same OS user. The workspace storage
// location is supplied by VS Code, never by the webview/account service.
// Node path checks cannot hold the downstream store's mkdir/open calls
// relative to these handles. Check immediately before use; the actual stores
// must independently reject links at their own data-file boundaries. Neither
// Windows ACLs nor custom/reparse filesystem behavior is attested here.
const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');

const FALLBACK = 'Private local conversation storage is unavailable.';
const SCOPE_ERROR = 'The local account storage identity is invalid.';
const NAMESPACE = 'sleepycoderust-private-v1';
const MARKER_PREFIX = 'sleepycoderust.private.activeThread.v1.';
const WINDOWS = process.platform === 'win32';
const OWNER = typeof process.getuid === 'function' ? BigInt(process.getuid()) : null;
const OPEN_DIRECTORY = !WINDOWS && constants.O_DIRECTORY && constants.O_NOFOLLOW
  ? constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW : null;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

class PrivateSpaceError extends Error {
  constructor(code = 'storage') {
    super(code === 'invalid_scope' ? SCOPE_ERROR : FALLBACK);
    this.name = 'PrivateSpaceError';
    this.code = code === 'invalid_scope' ? code : 'storage';
  }
}
const unavailable = () => new PrivateSpaceError();
function validScopeId(id) {
  return typeof id === 'string' && id.length === 36 && UUID4.test(id);
}
function exactRoot(raw) {
  if (typeof raw !== 'string' || raw.length > 4000 || Buffer.byteLength(raw) > 4000 || /[\x00-\x1f\x7f]/u.test(raw))
    throw unavailable();
  const p = WINDOWS ? raw.replace(/\//g, '\\') : raw;
  const root = path.parse(p).root;
  if (!path.isAbsolute(p) || p === root || p.endsWith(path.sep) || path.normalize(p) !== p)
    throw unavailable();
  if (WINDOWS) {
    // No UNC, Win32 device namespaces, ADS, or implicit Windows filename aliases.
    if (!/^[a-z]:\\$/iu.test(root) || p.slice(root.length).split('\\').some(
      name => /[<>:"|?*]/u.test(name) || /[ .]$/u.test(name) || DEVICE.test(name)
    )) throw unavailable();
  }
  return p;
}
function pathKey(p) {
  // VS Code can lowercase the drive letter. Do not fold actual directory
  // names: Windows can host directories with case-sensitive entries.
  return WINDOWS ? p[0].toUpperCase() + p.slice(1) : p;
}
async function exactExisting(p) {
  if (pathKey(await fs.realpath(p)) !== pathKey(p)) throw unavailable();
}
async function maybeStat(p) {
  try { return await fs.lstat(p, {bigint:true}); }
  catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
}
function directory(s, strict) {
  if (!s?.isDirectory() || s.isSymbolicLink() || s.ino <= 0n || s.nlink <= 0n)
    throw unavailable();
  // Existing VS Code workspace storage can legitimately have normal read/
  // traverse bits. Neither it nor its anchor may be writable by other users;
  // the two extension-owned directories have owner-only bits.
  if (OWNER !== null && (s.uid !== OWNER || (s.mode & (strict ? 0o077n : 0o022n)) !== 0n))
    throw unavailable();
  return {dev:s.dev, ino:s.ino, mode:s.mode, uid:s.uid, gid:s.gid};
}
const same = (a,b) => a.dev===b.dev && a.ino===b.ino && a.mode===b.mode && a.uid===b.uid && a.gid===b.gid;

class PrivateSpace {
  #chain;
  #known = [];

  constructor(storageFsPath, scopeId) {
    if (!validScopeId(scopeId)) throw new PrivateSpaceError('invalid_scope');
    this.markerKey = MARKER_PREFIX + scopeId;
    this.path = undefined;
    if (storageFsPath !== undefined) {
      const storage = exactRoot(storageFsPath);
      const parent = path.join(storage, NAMESPACE);
      this.path = path.join(parent, scopeId);
      this.#chain = [path.dirname(storage), storage, parent, this.path];
    }
    Object.freeze(this);
  }

  #pin(observed) {
    // Check all before updating any. Two overlapping calls must agree when
    // either sees an identity already pinned by the other.
    for (const [i, id] of observed.entries())
      if (this.#known[i] && !same(this.#known[i], id)) throw unavailable();
    for (const [i, id] of observed.entries()) this.#known[i] = id;
  }

  async #again(observed) {
    if (!observed.length) return;
    await exactExisting(this.#chain[observed.length-1]);
    for (const [i, expected] of observed.entries()) {
      if (!same(expected, directory(await maybeStat(this.#chain[i]), i>=2))) throw unavailable();
    }
    this.#pin(observed);
  }

  async prepare({create=false} = {}) {
    if (typeof create !== 'boolean') throw unavailable();
    if (!this.#chain) {
      if (create) throw unavailable();
      return false;
    }
    const observed = [], handles = [];
    try {
      for (const [i, name] of this.#chain.entries()) {
        let s = await maybeStat(name);
        if (!s) {
          // Never silently replace a directory this instance had already seen.
          if (this.#known[i]) throw unavailable();
          await this.#again(observed);
          if (!create) return false;
          // The location immediately above VS Code's extension storage is
          // outside this feature's ownership. Do not make missing ancestors.
          if (i === 0) throw unavailable();
          try { await fs.mkdir(name, {mode:0o700}); }
          catch (e) { if (e?.code !== 'EEXIST') throw e; }
          s = await maybeStat(name);
        }
        const id = directory(s, i>=2);
        if (this.#known[i] && !same(this.#known[i], id)) throw unavailable();
        if (i && (id.dev !== observed[i-1].dev || observed.some(prior => prior.ino === id.ino)))
          throw unavailable();
        await exactExisting(name);
        if (OPEN_DIRECTORY !== null) {
          const handle = await fs.open(name, OPEN_DIRECTORY);
          handles.push(handle);
          if (!same(id, directory(await handle.stat({bigint:true}), i>=2))) throw unavailable();
        }
        observed.push(id);
      }
      await this.#again(observed);
      return true;
    } catch {
      // Do not forward absolute paths or operating-system messages to the UI.
      throw unavailable();
    } finally {
      await Promise.allSettled(handles.map(handle => handle.close()));
    }
  }
}

module.exports = {PrivateSpace, PrivateSpaceError, validScopeId};
