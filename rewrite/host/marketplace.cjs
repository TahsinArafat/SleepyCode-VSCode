'use strict';
// Bounded preview skill marketplace, modeled on stable's skills.ts:
//   - search the skillsmp.com catalog from the command (bounded, numeric-safe
//     projection) and install a picked result from its GitHub URL
//   - install from a GitHub reference into the preview's global skills folder
//     (<provider>/<skill>, vendor-namespaced) after modal confirmation
//   - list and uninstall installed preview skills
// Differences from stable, deliberately:
//   - preview storage only (globalStorageUri/skills with preview identity in
//     messages); stable's skill-source side table is not read
//   - with the opt-in `sleepycoderust.skillContext` setting, a bounded index
//     of installed skill names/descriptions (never SKILL.md bodies) is framed
//     as data by the Rust core on send, mirroring project-memory injection;
//     bodies themselves are never loaded into model context
//   - fetches are bounded (tree 25k entries, 200 files, 8 MiB total) with a
//     15s timeout; every written path is containment-checked before writing
const fs = require('node:fs/promises');
const path = require('node:path');

const SKILLS_DIR_NAME = 'skills';
const SKILL_FILE_NAMES = Object.freeze(['SKILL.md', 'skill.md', 'Skill.md']);
const SKILLSMP_API = 'https://skillsmp.com/api/v1';
const MAX_DOWNLOAD_FILES = 200;
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_TREE_ENTRIES = 25000;
const FETCH_TIMEOUT_MS = 15000;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const SKILL_INDEX_BYTES = 4 * 1024;
const MAX_INDEX_SKILLS = 20;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/;

function slug(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function sanitizeSkillName(name) {
  let safe = (name || 'skill')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/^[.-]+|[.-]+$/g, '');
  if (WINDOWS_RESERVED.test(safe)) safe = safe + '-skill';
  return safe || 'skill';
}

function skillKey(identity) {
  const owner = slug(identity.owner), repo = slug(identity.repo), name = slug(identity.name) || 'skill';
  if (!owner || !repo) return name;
  return owner + '/' + repo + ':' + name;
}

function skillInstallPath(identity) {
  const name = slug(identity.name) || 'skill';
  const owner = slug(identity.owner), repo = slug(identity.repo);
  return owner && repo ? owner + '--' + repo + '/' + name : name;
}

function parseFolderName(folder) {
  const p = String(folder ?? '').replace(/\\/g, '/');
  const [first, second] = p.split('/');
  if (first && second) {
    const provider = first.split('--').filter(Boolean);
    if (provider.length >= 2) return {name:second, key:provider[0] + '/' + provider[1] + ':' + second};
    return {name:second};
  }
  const parts = p.split('--').filter(Boolean);
  const name = parts[0] ?? '';
  if (parts.length >= 3) return {name, key:parts[1] + '/' + parts[2] + ':' + name};
  return {name};
}

function skillDisplayName(folder, declared) {
  const name = String(declared ?? '').trim();
  if (name) return name;
  return parseFolderName(folder).name || String(folder ?? '');
}

function findSkill(skills, query) {
  const wanted = String(query ?? '').trim();
  if (!wanted) return {kind:'missing'};
  const byFolder = skills.find(s => s.folder === wanted);
  if (byFolder) return {kind:'found', skill:byFolder};
  const byKey = skills.find(s => s.key && s.key.toLowerCase() === wanted.toLowerCase());
  if (byKey) return {kind:'found', skill:byKey};
  const wantedSlug = slug(wanted);
  const named = skills.filter(s => slug(s.name) === wantedSlug || slug(skillDisplayName(s.folder, s.name)) === wantedSlug);
  if (named.length === 1) return {kind:'found', skill:named[0]};
  if (named.length > 1) return {kind:'ambiguous', candidates:named};
  return {kind:'missing'};
}

function ambiguousMessage(query, candidates) {
  return "More than one installed skill is called '" + query + "'. Ask for one of: " +
    candidates.map(s => s.key || s.name).join(', ') + '.';
}

function parseGithubReference(source) {
  let value = String(source ?? '').trim().replace(/\/+$/, '');
  value = value.replace(/^https?:\/\/(www\.)?github\.com\//i, '');
  const parts = value.split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  const [owner, repo, third, fourth, ...rest] = parts;
  if (!owner || !repo) return undefined;
  let branch = 'main', skillPath = '';
  if (third === 'tree' || third === 'blob') {
    branch = fourth || 'main';
    skillPath = rest.join('/');
  } else if (third && parts.length >= 4) {
    branch = third;
    skillPath = parts.slice(3).join('/');
  }
  return {owner, repo, branch, path:skillPath};
}

function resolveInstallPath(source, skill, branch) {
  const reference = parseGithubReference(source);
  if (!reference) throw new Error("Invalid GitHub reference '" + String(source).slice(0, 120) + "'. Use 'owner/repo' or a github.com URL.");
  return {
    owner:reference.owner, repo:reference.repo,
    branch: branch || reference.branch || 'main',
    folderPath: reference.path || undefined,
    hintedName: skill || (reference.path ? sanitizeSkillName(reference.path.split('/').pop() ?? 'skill') : undefined),
  };
}

function parseSkillFrontmatter(markdown) {
  const result = {};
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(String(markdown ?? ''));
  if (!match) return result;
  const block = match[1] ?? '';
  const nameMatch = /^name:\s*(.+)$/m.exec(block);
  if (nameMatch?.[1]) result.name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
  const descMatch = /^description:\s*(.+)$/m.exec(block);
  if (descMatch?.[1]) {
    const first = descMatch[1].trim();
    if (first === '|' || first === '>-' || first === '>' || first === '|-') {
      const lines = [];
      const start = (descMatch[0] ? block.indexOf(descMatch[0]) + descMatch[0].length : 0);
      for (const line of block.slice(start).split(/\r?\n/)) {
        if (/^\s{2,}/.test(line)) lines.push(line.trim());
        else if (!line.trim()) lines.push('');
        else break;
      }
      result.description = lines.join(' ').trim();
    } else {
      result.description = first.replace(/^['"]|['"]$/g, '');
    }
  }
  return result;
}

async function fetchBounded(url, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {signal:controller.signal, headers:{accept:'application/json'}});
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES && !String(url).includes('/git/trees/'))
      throw new Error('response too large');
    return text;
  } finally { clearTimeout(timer); }
}

async function readJson(url, deps = {}) {
  const text = await fetchBounded(url, deps);
  try { return JSON.parse(text); }
  catch { throw new Error('invalid JSON from marketplace'); }
}

function numValue(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0; }
function strValue(v, cap = 300) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap) : '';
}

async function searchSkills(query, deps = {}) {
  const q = String(query ?? '').trim().slice(0, 120) || 'skill';
  const params = new URLSearchParams({q, page:'1', limit:'20', sortBy:'stars'});
  const payload = await readJson(SKILLSMP_API + '/skills/search?' + params.toString(), deps);
  const list = Array.isArray(payload?.data?.skills) ? payload.data.skills : [];
  const skills = list.slice(0, 20).map(s => ({
    name: strValue(s?.name, 120) || 'Unnamed',
    description: strValue(s?.description),
    author: strValue(s?.author, 80),
    stars: numValue(s?.stars),
    githubUrl: strValue(s?.githubUrl, 300),
    skillUrl: strValue(s?.skillUrl, 300),
  }));
  const total = numValue(payload?.data?.pagination?.total) || skills.length;
  return {skills, total};
}

async function fetchRepoTree(owner, repo, branch, deps = {}) {
  const candidates = [...new Set([branch, 'main', 'master'])].slice(0, 3);
  let lastError;
  for (const candidate of candidates) {
    try {
      const payload = await readJson('https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) + '/git/trees/' + encodeURIComponent(candidate) + '?recursive=1', deps);
      const entries = Array.isArray(payload?.tree) ? payload.tree.slice(0, MAX_TREE_ENTRIES) : [];
      return entries.map(entry => ({
        path:String(entry?.path ?? ''),
        type:String(entry?.type ?? 'blob'),
        size:typeof entry?.size === 'number' ? entry.size : undefined,
      }));
    } catch (e) { lastError = e; }
  }
  throw lastError ?? new Error('Could not fetch the repository tree.');
}

function isSkillFile(filePath) {
  const base = String(filePath).split('/').pop() ?? '';
  return SKILL_FILE_NAMES.includes(base);
}

async function listRepositorySkills(owner, repo, branch, deps = {}) {
  const entries = await fetchRepoTree(owner, repo, branch, deps);
  const skills = new Map();
  for (const entry of entries) {
    if (entry.type !== 'blob' || !isSkillFile(entry.path)) continue;
    const folder = entry.path.split('/').slice(0, -1).join('/');
    if (!folder || skills.has(folder)) continue;
    const name = sanitizeSkillName(folder.split('/').pop() ?? 'skill');
    skills.set(folder, {name, path:folder, key:skillKey({owner, repo, name})});
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

async function readRawFile(owner, repo, branch, filePath, deps = {}) {
  const url = 'https://raw.githubusercontent.com/' + [owner, repo, branch, ...String(filePath).split('/')].map(encodeURIComponent).join('/');
  return fetchBounded(url, deps);
}

function skillsRoot(context) {
  const base = context?.globalStorageUri?.fsPath;
  if (typeof base !== 'string' || !path.isAbsolute(base)) return null;
  return path.join(base, SKILLS_DIR_NAME);
}

async function listInstalledSkills(root, deps = {}) {
  const readdir = deps.readdir || fs.readdir;
  const stat = deps.stat || fs.stat;
  const readFile = deps.readFile || fs.readFile;
  const result = [];
  let top = [];
  try { top = await readdir(root, {withFileTypes:true}); } catch { return result; }
  const folders = [];
  for (const entry of top) {
    if (!entry.isDirectory()) continue;
    folders.push(entry.name);
    try {
      const nested = await readdir(path.join(root, entry.name), {withFileTypes:true});
      for (const child of nested) if (child.isDirectory()) folders.push(entry.name + '/' + child.name);
    } catch { /* a skill folder is not a provider folder */ }
  }
  for (const folder of folders.slice(0, 200)) {
    const dirPath = path.join(root, ...folder.split('/'));
    let skillMdPath = '', content = '';
    for (const fileName of SKILL_FILE_NAMES) {
      try {
        const st = await stat(path.join(dirPath, fileName));
        if (!st.isFile() || st.size > MAX_SKILL_FILE_BYTES) continue;
        skillMdPath = SKILLS_DIR_NAME + '/' + folder + '/' + fileName;
        content = (await readFile(path.join(dirPath, fileName))).toString('utf8');
        break;
      } catch { /* try next casing */ }
    }
    if (!skillMdPath) continue;
    const meta = parseSkillFrontmatter(content);
    const identity = parseFolderName(folder);
    result.push({
      name: skillDisplayName(folder, meta.name),
      description: strValue(meta.description),
      folder,
      skillMdPath,
      ...(identity.key ? {key:identity.key} : {}),
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

// Bounded skill index for opt-in context injection: names + short
// descriptions only, never bodies. UTF-8-safe truncation like memory.
// Returns '' when the setting is off or nothing is installed.
function skillContextEnabled(v) {
  try { return v?.workspace?.getConfiguration?.('sleepycoderust')?.get?.('skillContext', false) === true; }
  catch { return false; }
}

function buildSkillIndex(installed) {
  const lines = [];
  for (const s of (installed || []).slice(0, MAX_INDEX_SKILLS)) {
    const name = strValue(s?.name, 80);
    if (!name) continue;
    const desc = strValue(s?.description, 180);
    lines.push('- ' + name + (desc ? ': ' + desc : ''));
  }
  if (!lines.length) return '';
  const text = 'Installed preview skills (index only; bodies are not loaded):\n' + lines.join('\n');
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= SKILL_INDEX_BYTES) return text;
  let end = SKILL_INDEX_BYTES;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

async function skillIndexForContext(v, context, deps = {}) {
  if (!skillContextEnabled(v)) return '';
  const root = skillsRoot(context);
  if (!root) return '';
  // Trusted-local only, mirroring project memory injection.
  const {trustedRoot} = require('./memory.cjs');
  if (!trustedRoot(v)) return '';
  try { return buildSkillIndex(await listInstalledSkills(root, deps)); }
  catch { return ''; }
}

function containedPath(root, ...segments) {
  const target = path.resolve(path.join(root, ...segments));
  const base = path.resolve(root);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error('Skill path escapes the skills directory.');
  return target;
}

async function installFromRepository(root, spec, deps = {}) {
  const entries = await fetchRepoTree(spec.owner, spec.repo, spec.branch, deps);
  const base = String(spec.folderPath || '').replace(/\/+$/, '');
  const prefix = base ? base + '/' : '';
  const files = entries
    .filter(entry => entry.type === 'blob' && (base ? entry.path.startsWith(prefix) : !entry.path.includes('/')))
    .slice(0, MAX_DOWNLOAD_FILES);
  if (!files.length) throw new Error("No files found for skill '" + spec.installName + "'.");
  let declared = 0;
  for (const entry of files) {
    declared += entry.size ?? 0;
    if (declared > MAX_DOWNLOAD_BYTES) throw new Error('Skill is too large to install (over 8 MB).');
  }
  const installPath = String(spec.installName).split('/').map(sanitizeSkillName).filter(Boolean).join('/') || sanitizeSkillName(spec.installName);
  const targetDir = containedPath(root, ...installPath.split('/'));
  const writeFile = deps.writeFile || fs.writeFile;
  const mkdir = deps.mkdir || fs.mkdir;
  await mkdir(targetDir, {recursive:true, mode:0o700});
  let writtenBytes = 0;
  for (const entry of files) {
    const relative = entry.path.slice(prefix.length);
    if (!relative || relative.split('/').some(seg => seg === '..' || seg === '.')) throw new Error('Skill file path is unsafe.');
    const content = await readRawFile(spec.owner, spec.repo, spec.branch, entry.path, deps);
    const bytes = Buffer.byteLength(content, 'utf8');
    writtenBytes += bytes;
    if (writtenBytes > MAX_DOWNLOAD_BYTES) throw new Error('Skill is too large to install (over 8 MB).');
    const target = containedPath(root, ...installPath.split('/'), ...relative.split('/'));
    await mkdir(path.dirname(target), {recursive:true, mode:0o700});
    await writeFile(target, content, {encoding:'utf8', mode:0o600});
    deps.onProgress?.(writtenBytes, files.length);
  }
  return {name:installPath, files:files.length, bytes:writtenBytes, skillMdPath:SKILLS_DIR_NAME + '/' + installPath + '/' + SKILL_FILE_NAMES[0]};
}

async function uninstallSkill(root, folder, deps = {}) {
  const raw = String(folder || '').trim();
  if (!raw) throw new Error('No skill specified.');
  const safeName = raw.split('/').map(sanitizeSkillName).filter(Boolean).join('/');
  if (!safeName) throw new Error('Invalid skill folder.');
  const target = containedPath(root, ...safeName.split('/'));
  const stat = deps.stat || fs.stat;
  let st;
  try { st = await stat(target); } catch { throw new Error("Skill '" + safeName + "' is not installed."); }
  if (!st.isDirectory()) throw new Error("'" + safeName + "' is not a skill folder.");
  if (target === path.resolve(root)) throw new Error('Refusing to remove the skills root.');
  await (deps.rm || fs.rm)(target, {recursive:true, force:true});
}

function marketplaceRows(installed) {
  return (installed || []).slice(0, 25).map(s => ({
    label: s.name,
    description: [s.key || s.folder, s.description].filter(Boolean).join(' · '),
    folder: s.folder,
    fence: true,
  }));
}

async function searchAndInstall(v, root, deps, {signal, active}) {
  const query = await v.window.showInputBox?.({
    title:'SleepyCode Rust: search skills',
    prompt:'Search skillsmp.com by keyword',
    placeHolder:'e.g. code review',
    ignoreFocusOut:true,
  });
  if (!active() || typeof query !== 'string' || !query.trim()) return;
  let results;
  try { results = await searchSkills(query, deps); }
  catch { if (active()) await v.window.showInformationMessage('Skill search could not be completed. Check your connection and try again.'); return; }
  if (!active()) return;
  if (!results.skills.length) { await v.window.showInformationMessage('No skills matched that search.'); return; }
  const {scopedPicker} = require('./threads.cjs');
  const rows = results.skills.map(s => ({
    label: s.name,
    description: [s.author, s.stars ? '★ ' + s.stars : '', s.description].filter(Boolean).join(' · ').slice(0, 240),
    githubUrl: s.githubUrl,
    fence: true,
  }));
  const pick = await scopedPicker(v, signal, 'showQuickPick', rows, {
    title:'SleepyCode Rust: skillsmp results',
    placeHolder:'Pick a skill to install it (asks first)',
    canPickMany:false, ignoreFocusOut:true, matchOnDetail:true,
  });
  if (!pick || !active() || !rows.includes(pick)) return;
  let resolved;
  try { resolved = resolveInstallPath(pick.githubUrl, '', ''); }
  catch { await v.window.showInformationMessage('That search result has no usable GitHub reference.'); return; }
  const skillName = sanitizeSkillName(resolved.hintedName ?? pick.label ?? 'skill');
  const installName = skillInstallPath({owner:resolved.owner, repo:resolved.repo, name:skillName});
  const confirm = await v.window.showWarningMessage(
    'Install skill "' + installName + '" from ' + resolved.owner + '/' + resolved.repo + '?',
    {modal:true, detail:'From skillsmp search. It will be installed into the preview skills folder. Only install skills from trusted authors.'},
    'Install');
  if (!active() || confirm !== 'Install') return;
  let folderPath = resolved.folderPath;
  if (!folderPath) {
    let repoSkills;
    try { repoSkills = await listRepositorySkills(resolved.owner, resolved.repo, resolved.branch, deps); }
    catch { if (active()) await v.window.showInformationMessage('Could not list skills in ' + resolved.owner + '/' + resolved.repo + '.'); return; }
    if (!active()) return;
    if (!repoSkills.length) { await v.window.showInformationMessage('No SKILL.md skills found in ' + resolved.owner + '/' + resolved.repo + '.'); return; }
    const skillChoices = repoSkills.slice(0, 25).map(s => ({label:s.name, description:s.path, folderPath:s.path, fence:true}));
    const picked = await scopedPicker(v, signal, 'showQuickPick', skillChoices, {
      title:'Choose a skill in ' + resolved.owner + '/' + resolved.repo,
      placeHolder:'Preview skills only',
      canPickMany:false, ignoreFocusOut:true, matchOnDetail:true,
    });
    if (!picked || !active() || !skillChoices.includes(picked)) return;
    folderPath = picked.folderPath;
  }
  try {
    const result = await installFromRepository(root, {owner:resolved.owner, repo:resolved.repo, branch:resolved.branch, folderPath, installName}, deps);
    if (!active()) return;
    await v.window.showInformationMessage("Installed '" + skillName + "' from " + resolved.owner + '/' + resolved.repo + ' (' + result.files + ' files).');
  } catch {
    if (active()) await v.window.showInformationMessage('Skill could not be installed. No complete install was confirmed.');
  }
}

async function showMarketplace(v, context, options = {}) {
  const signal = options.signal;
  const stillCurrent = options.stillCurrent || (() => true);
  const active = () => !signal?.aborted && stillCurrent() === true;
  if (!active()) return;
  const root = skillsRoot(context);
  if (!root) {
    await v.window.showInformationMessage?.('Preview skill storage is unavailable in this editor.');
    return;
  }
  const deps = {fetch:options.fetch};
  const installed = await listInstalledSkills(root, deps);
  if (!active()) return;
  const installRow = {label:'Install a skill from GitHub…', description:'owner/repo or github.com URL · asks before writing', action:'install', fence:true};
  const searchRow = {label:'Search skillsmp.com…', description:'Catalog search · picking a result asks before installing', action:'search', fence:true};
  const rows = [searchRow, installRow, ...marketplaceRows(installed)];
  const {scopedPicker} = require('./threads.cjs');
  const choice = await scopedPicker(v, signal, 'showQuickPick', rows, {
    title: 'SleepyCode Rust: Marketplace',
    placeHolder: 'Installed preview skills · installing asks first and never touches stable skills',
    canPickMany: false,
    ignoreFocusOut: true,
    matchOnDetail: true,
  });
  if (!choice || !active() || !rows.includes(choice)) return;
  if (choice.action === 'search') {
    await searchAndInstall(v, root, deps, {signal, active});
    return;
  }
  if (choice.folder) {
    const skill = installed.find(s => s.folder === choice.folder);
    if (!skill || !active()) return;
    const yes = await v.window.showWarningMessage(
      "Uninstall skill '" + skill.name + "'?",
      {modal:true, detail:"This removes '" + skill.name + "' from the preview skills folder. It will no longer be available in the preview."},
      'Uninstall');
    if (!active() || yes !== 'Uninstall') return;
    try {
      await uninstallSkill(root, skill.folder, deps);
      if (!active()) return;
      await v.window.showInformationMessage("Removed '" + skill.name + "'.");
    } catch {
      if (active()) await v.window.showInformationMessage('Skill could not be removed. No change was confirmed.');
    }
    return;
  }
  // Install flow: reference prompt → resolve → modal confirm → bounded download.
  const reference = await scopedPicker(v, signal, 'showInputBox', {
    title:'Install a preview skill',
    prompt:"GitHub reference: 'owner/repo', a github.com tree URL, or owner/repo plus a skill name below.",
    value:'',
    ignoreFocusOut:true,
    validateInput:s => {
      try { resolveInstallPath(s, '', ''); return undefined; }
      catch { return "Use 'owner/repo' or a github.com URL."; }
    },
  });
  if (!active() || typeof reference !== 'string' || !reference.trim()) return;
  let resolved;
  try { resolved = resolveInstallPath(reference, '', ''); }
  catch { await v.window.showInformationMessage('That GitHub reference could not be used.'); return; }
  let folderPath = resolved.folderPath;
  if (!folderPath) {
    let repoSkills;
    try { repoSkills = await listRepositorySkills(resolved.owner, resolved.repo, resolved.branch, deps); }
    catch { if (active()) await v.window.showInformationMessage('Could not list skills in ' + resolved.owner + '/' + resolved.repo + '. Check the reference and your connection.'); return; }
    if (!active()) return;
    if (!repoSkills.length) { await v.window.showInformationMessage('No SKILL.md skills found in ' + resolved.owner + '/' + resolved.repo + '.'); return; }
    const skillChoices = repoSkills.slice(0, 25).map(s => ({label:s.name, description:s.path, folderPath:s.path, fence:true}));
    const picked = await scopedPicker(v, signal, 'showQuickPick', skillChoices, {
      title:'Choose a skill in ' + resolved.owner + '/' + resolved.repo,
      placeHolder:'Preview skills only',
      canPickMany:false, ignoreFocusOut:true, matchOnDetail:true,
    });
    if (!picked || !active() || !skillChoices.includes(picked)) return;
    folderPath = picked.folderPath;
  }
  const skillName = sanitizeSkillName(resolved.hintedName ?? String(folderPath).split('/').pop() ?? 'skill');
  const installName = skillInstallPath({owner:resolved.owner, repo:resolved.repo, name:skillName});
  const confirm = await v.window.showWarningMessage(
    'Install skill "' + installName + '" from ' + resolved.owner + '/' + resolved.repo + '?',
    {modal:true, detail:'Source: ' + resolved.owner + '/' + resolved.repo + (folderPath ? ' (' + folderPath + ')' : '') + '\n\nIt will be installed into the preview skills folder as \'' + installName + '\'. Preview skills are not loaded into model context. Only install skills from trusted authors.'},
    'Install');
  if (!active() || confirm !== 'Install') return;
  try {
    const result = await installFromRepository(root, {owner:resolved.owner, repo:resolved.repo, branch:resolved.branch, folderPath, installName}, deps);
    if (!active()) return;
    await v.window.showInformationMessage("Installed '" + skillName + "' from " + resolved.owner + '/' + resolved.repo + ' (' + result.files + ' files).');
  } catch {
    if (active()) await v.window.showInformationMessage('Skill could not be installed. No complete install was confirmed.');
  }
}

module.exports = {
  SKILLS_DIR_NAME, SKILL_FILE_NAMES, SKILLSMP_API, MAX_DOWNLOAD_FILES, MAX_DOWNLOAD_BYTES,
  slug, sanitizeSkillName, skillKey, skillInstallPath, parseFolderName, skillDisplayName, findSkill, ambiguousMessage,
  parseGithubReference, resolveInstallPath, parseSkillFrontmatter, searchSkills, fetchRepoTree,
  listRepositorySkills, skillsRoot, listInstalledSkills, containedPath, installFromRepository, uninstallSkill,
  marketplaceRows, showMarketplace, skillContextEnabled, buildSkillIndex, skillIndexForContext, searchAndInstall,
  MAX_SKILL_FILE_BYTES, SKILL_INDEX_BYTES, MAX_INDEX_SKILLS,
};
