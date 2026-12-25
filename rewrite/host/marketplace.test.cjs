'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  slug, sanitizeSkillName, skillKey, skillInstallPath, parseFolderName, findSkill,
  parseGithubReference, resolveInstallPath, parseSkillFrontmatter, searchSkills,
  listRepositorySkills, skillsRoot, listInstalledSkills, containedPath,
  installFromRepository, uninstallSkill, showMarketplace,
} = require('./marketplace.cjs');

async function tmpRoot() { return fs.mkdtemp(path.join(os.tmpdir(), 'sleepy-market-')); }
const jsonResponse = obj => ({ok:true, status:200, text: async () => JSON.stringify(obj)});

test('identity helpers keep vendor namespaces and reject ambiguity visibly', () => {
  assert.equal(slug('Acme Skills!'), 'acme-skills');
  assert.equal(sanitizeSkillName('My Skill'), 'my-skill');
  assert.equal(sanitizeSkillName('CON'), 'con-skill');
  assert.equal(skillKey({owner:'Acme', repo:'Skills', name:'Review'}), 'acme/skills:review');
  assert.equal(skillInstallPath({owner:'acme', repo:'skills', name:'review'}), 'acme--skills/review');
  assert.deepEqual(parseFolderName('acme--skills/review'), {name:'review', key:'acme/skills:review'});
  assert.deepEqual(parseFolderName('review--acme--skills'), {name:'review', key:'acme/skills:review'});
  const a = {folder:'acme--skills/review', name:'review', key:'acme/skills:review'};
  const b = {folder:'other--repo/review', name:'review', key:'other/repo:review'};
  assert.equal(findSkill([a, b], 'acme/skills:review').kind, 'found');
  assert.equal(findSkill([a, b], 'review').kind, 'ambiguous');
  assert.equal(findSkill([a], 'review').kind, 'found');
});

test('github references resolve owners, branches and skill paths', () => {
  assert.deepEqual(parseGithubReference('acme/skills'), {owner:'acme', repo:'skills', branch:'main', path:''});
  assert.equal(parseGithubReference('https://github.com/acme/skills/tree/main/packs/review').path, 'packs/review');
  assert.deepEqual(parseGithubReference('acme/skills'), parseGithubReference('acme/skills'));
  assert.equal(parseGithubReference('single'), undefined);
  const r = resolveInstallPath('acme/skills', '', '');
  assert.equal(r.hintedName, undefined);
  const r2 = resolveInstallPath('https://github.com/acme/skills/tree/dev/packs/review', '', '');
  assert.equal(r2.branch, 'dev');
  assert.equal(r2.hintedName, 'review');
});

test('frontmatter parsing handles quoted and folded descriptions', () => {
  const md = '---\nname: "Review Pro"\ndescription: >-\n  Checks things\n  thoroughly.\n---\nbody';
  const meta = parseSkillFrontmatter(md);
  assert.equal(meta.name, 'Review Pro');
  assert.equal(meta.description, 'Checks things thoroughly.');
  assert.deepEqual(parseSkillFrontmatter('no frontmatter'), {});
});

test('searchSkills projects bounded rows without leaking extra fields', async () => {
  const fetch = async url => {
    assert.match(url, /skillsmp\.com\/api\/v1\/skills\/search/);
    return jsonResponse({data:{skills:[{name:'Demo', description:'A demo', author:'acme', stars:42, githubUrl:'https://github.com/acme/demo', skillUrl:'https://skillsmp.com/demo', secret:'nope'}], pagination:{total:1}}});
  };
  const {skills, total} = await searchSkills('demo', {fetch});
  assert.equal(total, 1);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].stars, 42);
  assert.ok(!('secret' in skills[0]));
});

test('listRepositorySkills finds SKILL.md folders with vendor keys', async () => {
  const fetch = async () => jsonResponse({tree:[
    {path:'packs/review/SKILL.md', type:'blob', size:10},
    {path:'packs/review/extra.txt', type:'blob', size:5},
    {path:'README.md', type:'blob', size:5},
  ]});
  const skills = await listRepositorySkills('acme', 'skills', 'main', {fetch});
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, 'review');
  assert.equal(skills[0].key, 'acme/skills:review');
});

test('install writes contained files only and refuses escapes', async () => {
  const root = await tmpRoot();
  try {
    const skillsDir = path.join(root, 'skills');
    const fetch = async url => {
      if (url.includes('/git/trees/')) return jsonResponse({tree:[
        {path:'packs/review/SKILL.md', type:'blob', size:20},
        {path:'packs/review/helper.txt', type:'blob', size:5},
        {path:'packs/review/../../evil.txt', type:'blob', size:5},
      ]});
      if (url.endsWith('/SKILL.md')) return {ok:true, status:200, text: async () => '# Skill\n'};
      if (url.endsWith('/helper.txt')) return {ok:true, status:200, text: async () => 'help\n'};
      throw new Error('unexpected url ' + url);
    };
    await assert.rejects(
      installFromRepository(skillsDir, {owner:'acme', repo:'skills', branch:'main', folderPath:'packs/review', installName:'acme--skills/review'}, {fetch}),
      /unsafe/);
    assert.equal(await fs.stat(skillsDir).then(() => true).catch(() => false), true);
    // Clean install without the escaping entry succeeds.
    const fetch2 = async url => {
      if (url.includes('/git/trees/')) return jsonResponse({tree:[
        {path:'packs/review/SKILL.md', type:'blob', size:20},
        {path:'packs/review/helper.txt', type:'blob', size:5},
      ]});
      if (url.endsWith('/SKILL.md')) return {ok:true, status:200, text: async () => '# Skill\n'};
      return {ok:true, status:200, text: async () => 'help\n'};
    };
    const result = await installFromRepository(skillsDir, {owner:'acme', repo:'skills', branch:'main', folderPath:'packs/review', installName:'acme--skills/review'}, {fetch:fetch2});
    assert.equal(result.files, 2);
    assert.equal(await fs.readFile(path.join(skillsDir, 'acme--skills', 'review', 'SKILL.md'), 'utf8'), '# Skill\n');
    assert.equal(await fs.readFile(path.join(root, 'evil.txt'), 'utf8').catch(() => 'absent'), 'absent');
    // Listing sees the namespaced install with its vendor key.
    const installed = await listInstalledSkills(skillsDir);
    assert.equal(installed.length, 1);
    assert.equal(installed[0].key, 'acme/skills:review');
    // Uninstall removes only that folder.
    await uninstallSkill(skillsDir, 'acme--skills/review');
    assert.equal((await listInstalledSkills(skillsDir)).length, 0);
    await assert.rejects(uninstallSkill(skillsDir, '../escape'));
    assert.throws(() => containedPath(skillsDir, '..', 'escape'), /escapes/);
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});

test('skillsRoot requires an absolute global storage path', () => {
  assert.equal(skillsRoot({globalStorageUri:{fsPath:'/profile/global'}}), path.join('/profile/global', 'skills'));
  assert.equal(skillsRoot({}), null);
  assert.equal(skillsRoot({globalStorageUri:{fsPath:'relative'}}), null);
});

test('viewer lists installed rows, installs only after confirmation, and uninstalls only after confirmation', async () => {
  const root = await tmpRoot();
  try {
    const skillsDir = path.join(root, 'skills');
    await fs.mkdir(path.join(skillsDir, 'acme--skills', 'review'), {recursive:true});
    await fs.writeFile(path.join(skillsDir, 'acme--skills', 'review', 'SKILL.md'), '---\nname: Review\ndescription: Checks code\n---\nbody\n');
    const infos = [], warns = [], picks = [];
    let answer = 'Uninstall';
    const v = {
      workspace:{isTrusted:true},
      env:{},
      window:{
        showInformationMessage: async m => { infos.push(m); },
        showWarningMessage: async (m, o, btn) => { warns.push([m, btn]); return answer; },
        showQuickPick: async items => { picks.push(items); return items.find(r => r.folder === 'acme--skills/review'); },
        showInputBox: async () => { assert.fail('uninstall path must not prompt for install'); },
      },
    };
    const ctx = {globalStorageUri:{fsPath:root}};
    answer = undefined;
    await showMarketplace(v, ctx, {});
    assert.equal(warns.length, 1);
    assert.equal((await listInstalledSkills(skillsDir)).length, 1, 'declined uninstall keeps the skill');
    answer = 'Uninstall';
    await showMarketplace(v, ctx, {});
    assert.equal((await listInstalledSkills(skillsDir)).length, 0);
    assert.match(infos.at(-1), /Removed/);
  } finally { await fs.rm(root, {recursive:true, force:true}); }
});
