#!/usr/bin/env python3
"""Create a VS Code VSIX from a strict allowlist and a local platform Rust build.
No uploads, installation, package-manager scripts or signing are performed.
"""
import argparse, hashlib, json, os, platform, re, shutil, stat, subprocess, sys
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
ROOT=Path(__file__).resolve().parents[2]
CARGO=ROOT/'rewrite/core/Cargo.toml'
TARGETS={'aarch64-apple-darwin':'darwin-arm64','x86_64-apple-darwin':'darwin-x64','x86_64-unknown-linux-gnu':'linux-x64','aarch64-unknown-linux-gnu':'linux-arm64','x86_64-unknown-linux-musl':'alpine-x64','aarch64-unknown-linux-musl':'alpine-arm64','x86_64-pc-windows-msvc':'win32-x64','aarch64-pc-windows-msvc':'win32-arm64'}
def command(args): return subprocess.check_output([str(x) for x in args],cwd=ROOT,text=True)
def data_xml(node): return ET.tostring(node,encoding='utf-8',xml_declaration=True)
def manifests(p,target):
    xml=ET.Element('PackageManifest',{'Version':'2.0.0','xmlns':'http://schemas.microsoft.com/developer/vsx-schema/2011'}); md=ET.SubElement(xml,'Metadata')
    ET.SubElement(md,'Identity',{'Language':'en-US','Id':p['name'],'Version':p['version'],'Publisher':p['publisher'],'TargetPlatform':target})
    ET.SubElement(md,'DisplayName').text=p['displayName'];ET.SubElement(md,'Description').text=p['description']
    ET.SubElement(md,'Categories').text=','.join(p['categories'])
    props=ET.SubElement(md,'Properties')
    for prop,value in [('Microsoft.VisualStudio.Code.Engine',p['engines']['vscode']),('Microsoft.VisualStudio.Code.ExtensionKind','workspace'),('Microsoft.VisualStudio.Code.ExecutesCode','true'),('Microsoft.VisualStudio.Code.PreRelease','true')]:ET.SubElement(props,'Property',{'Id':prop,'Value':value})
    ET.SubElement(md,'License').text='extension/LICENSE.txt';ET.SubElement(md,'Icon').text='extension/media/icon.png'
    ET.SubElement(ET.SubElement(xml,'Installation'),'InstallationTarget',{'Id':'Microsoft.VisualStudio.Code'});ET.SubElement(xml,'Dependencies')
    assets=ET.SubElement(xml,'Assets')
    for name,f in [('Microsoft.VisualStudio.Code.Manifest','extension/package.json'),('Microsoft.VisualStudio.Services.Content.Details','extension/readme.md'),('Microsoft.VisualStudio.Services.Content.License','extension/LICENSE.txt'),('Microsoft.VisualStudio.Services.Icons.Default','extension/media/icon.png')]:
        ET.SubElement(assets,'Asset',{'Type':name,'Path':f,'Addressable':'true'})
    types=ET.Element('Types',{'xmlns':'http://schemas.openxmlformats.org/package/2006/content-types'})
    for ext,ct in [('vsixmanifest','text/xml'),('json','application/json'),('svg','image/svg+xml'),('png','image/png'),('txt','text/plain'),('md','text/markdown'),('js','application/javascript'),('cjs','application/javascript'),('css','text/css'),('exe','application/octet-stream')]:
        ET.SubElement(types,'Default',{'Extension':ext,'ContentType':ct})
    exe='sleepycore.exe' if target.startswith('win32') else 'sleepycore'
    ET.SubElement(types,'Override',{'PartName':'/extension/rewrite/bin/'+target+'/'+exe,'ContentType':'application/octet-stream'})
    return data_xml(xml),data_xml(types)
def notices(meta):
    # Only the locked, resolved target packages. Include complete distribution
    # notices, not path-bearing Cargo metadata, developer profiles or the source tree.
    resolved={entry['id'] for entry in meta['resolve']['nodes']}
    parts=['Third-party notices for the SleepyCode native core.\n']
    missing=[]
    for p in sorted(meta['packages'],key=lambda x:(x['name'],x['version'])):
        if p['id'] not in resolved or not p.get('source'):continue
        base=Path(p['manifest_path']).parent
        files={f for f in base.iterdir() if f.is_file() and re.match(r'^(licen[sc]e|copying|copyright|notice)([._-]|$)',f.name,re.I)}
        if p.get('license_file'):files.add(base/p['license_file'])
        for dirname in ['LICENSE','LICENSES','licenses']:
            ld=base/dirname
            if ld.is_dir():files.update(f for f in ld.rglob('*') if f.is_file() and not f.is_symlink())
        if not files:missing.append(p['name']+' '+p['version'])
        parts.append('\n=== '+p['name']+' '+p['version']+' · '+(p.get('license') or 'license file')+' ===\n')
        for f in sorted(files):
            if f.is_file() and f.stat().st_size<=1024*1024:
                parts.append(f.relative_to(base).as_posix()+'\n'+f.read_text(encoding='utf-8',errors='replace')+'\n')
    if missing:print('Review license text not present in crate top-level:',', '.join(missing),file=sys.stderr)
    return '\n'.join(parts).encode()
def main():
    args=argparse.ArgumentParser();args.add_argument('--target',choices=list(TARGETS));args.add_argument('--offline',action='store_true');a=args.parse_args()
    host=next(x.partition(': ')[2] for x in command(['rustc','-vV']).splitlines() if x.startswith('host: '))
    t=a.target or host
    if t not in TARGETS:raise SystemExit(f'Unsupported native target: {t}')
    target=TARGETS[t];common=['--manifest-path',str(CARGO),'--locked']+(['--offline'] if a.offline else [])
    build=['cargo','build','--release']+common+(['--target',t] if a.target else [])
    # Compiler panic locations can retain a developer's absolute Cargo cache paths
    # even with stripped symbols. Remap before linking, and reject any leftovers.
    env=dict(os.environ)
    flags=env.get('CARGO_ENCODED_RUSTFLAGS','')
    prefixes={Path.home():'/build/home',ROOT:'/build/sleepycode'}
    for variable,label in [('CARGO_HOME','cargo'),('CARGO_TARGET_DIR','target')]:
        if not env.get(variable):continue
        p=ROOT/Path(env[variable]).expanduser()
        if p==p.parent or p.resolve()==p.resolve().parent:raise SystemExit('Cargo directories must not be filesystem roots')
        # Resolve symlink aliases, since compiler diagnostics can reference the
        # real location. Do not replace a preceding more useful canonical label.
        for alias in (p,p.resolve()):prefixes.setdefault(alias,'/build/'+label)
    remaps=['--remap-path-prefix='+str(p)+'='+label for p,label in sorted(prefixes.items(),key=lambda item:len(str(item[0])))]
    secrets=[str(p).encode() for p in prefixes]
    env['CARGO_ENCODED_RUSTFLAGS']='\x1f'.join([*([flags] if flags else []),*remaps])
    subprocess.check_call(build,cwd=ROOT,env=env)
    meta=json.loads(command(['cargo','metadata','--format-version','1','--filter-platform',t]+common))
    exe='sleepycore.exe' if target.startswith('win32') else 'sleepycore'
    binary=Path(meta['target_directory']);binary=(binary/t if a.target else binary)/'release'/exe
    if t==host:
        version=command([binary,'--version']).strip()
        if version!='sleepycore '+json.loads((ROOT/'package.json').read_text())['version']+' protocol=1':raise SystemExit('Unexpected native core version')
    p=json.loads((ROOT/'package.json').read_text());p.pop('scripts',None)
    known=['rewrite/host/extension.cjs','rewrite/host/store.cjs','rewrite/host/bridge.cjs','rewrite/host/archive.cjs','rewrite/host/threads.cjs','rewrite/host/account.cjs','rewrite/host/attachments.cjs','rewrite/host/agent-turn.cjs','rewrite/host/workspace-call.cjs','rewrite/host/workspace-query.cjs','rewrite/host/agent-profiles.cjs','rewrite/host/profile-child.cjs','rewrite/host/profile-runner.cjs','rewrite/host/file-controls.cjs','rewrite/host/file-proposals.cjs','rewrite/host/review-edits.cjs','rewrite/host/search-thread.cjs','rewrite/host/private-space.cjs','rewrite/host/export-thread.cjs','rewrite/docs/PARITY-ACCEPTANCE.md','rewrite/docs/REAL-EDITOR-GATES.md','rewrite/docs/HISTORY-SCOPE.md','rewrite/docs/AGENT-TOOLS.md','rewrite/docs/SPECIALISTS-DRAFT.md','rewrite/qa/RESULTS.md','rewrite/qa/ACCOUNT-JOURNEY.md','rewrite/qa/ATTACHMENTS-JOURNEY.md','rewrite/qa/FILE-EDITS-JOURNEY.md','rewrite/qa/HISTORY-JOURNEY.md','rewrite/qa/PRIVATE-HISTORY-JOURNEY.md','rewrite/legacy-import/README.md','rewrite/legacy-import/bridge.cjs','rewrite/ui/template.cjs','rewrite/ui/panel.js','rewrite/ui/panel.css','media/icon.png','media/sleepycode-o.svg']
    files={'extension/'+name:(ROOT/name).read_bytes() for name in known}
    files['extension/package.json']=(json.dumps(p,separators=(',',':'),ensure_ascii=False)+'\n').encode()
    files['extension/readme.md']=(ROOT/'README.md').read_bytes();files['extension/LICENSE.txt']=(ROOT/'LICENSE').read_bytes()
    files['extension/THIRD-PARTY-NOTICES.txt']=notices(meta)
    bin_path='extension/rewrite/bin/'+target+'/'+exe
    files[bin_path]=binary.read_bytes()
    if any(secret in files[bin_path] for secret in secrets):
        raise SystemExit('Private build path in native binary; not packaging')
    tag={'target':target}
    if t=='x86_64-unknown-linux-gnu':tag['workspaceReader']=2
    label=(json.dumps(tag,separators=(',',':'))+'\n').encode()
    files['extension/rewrite/bin/platform.json']=label
    files['extension.vsixmanifest'],files['[Content_Types].xml']=manifests(p,target)
    for name,raw in files.items():
        if any(secret in raw for secret in secrets):
            raise SystemExit('Private build path in '+name+'; not packaging')
    output=ROOT/'artifacts'/'rust-preview';output.mkdir(parents=True,exist_ok=True)
    package=output/(p['name']+'-'+p['version']+'-'+target+'.vsix')
    tmp=package.with_suffix('.vsix.tmp')
    with ZipFile(tmp,'w') as z:
        for name,raw in sorted(files.items()):
            inf=ZipInfo(name,(1980,1,1,0,0,0));inf.create_system=3
            inf.external_attr=(stat.S_IFREG|(0o755 if name==bin_path else 0o644))<<16;inf.compress_type=ZIP_DEFLATED
            z.writestr(inf,raw)
    with ZipFile(tmp) as z:
        if z.testzip() or set(z.namelist())!=set(files):raise SystemExit('Archive integrity check failed')
    tmp.replace(package)
    if t==host: # local development mode uses the same verified executable
        target_dir=ROOT/'rewrite/bin'/target;target_dir.mkdir(parents=True,exist_ok=True)
        shutil.copy2(binary,target_dir/exe);(target_dir.parent/'platform.json').write_bytes(label)
    digest=hashlib.sha256(package.read_bytes()).hexdigest()
    package.with_suffix('.vsix.sha256').write_text(digest+'  '+package.name+'\n',encoding='utf-8')
    print(f'{package}\n{package.stat().st_size:,} bytes\nSHA256 {digest}')
if __name__=='__main__': main()
