#!/usr/bin/env python3
"""Sanity check a locally built preview VSIX. --with-code uses a temporary profile.
No Chat API, user files or normal VS Code profile are used. No editor window opens.
"""
import argparse, hashlib, json, os, shutil, stat, subprocess, tempfile
from pathlib import Path, PurePosixPath
from xml.etree import ElementTree as ET
from zipfile import ZipFile
def call(args,**kwargs):
    p=subprocess.run(list(map(str,args)),capture_output=True,text=True,timeout=90,**kwargs)
    if p.returncode: raise RuntimeError(f'{Path(str(args[0])).name} exited {p.returncode}')
    return p.stdout.strip()
def main():
    p=argparse.ArgumentParser();p.add_argument('package',type=Path);p.add_argument('--with-code',action='store_true');p.add_argument('--code',default='code');a=p.parse_args()
    file=a.package.resolve();digest=hashlib.sha256(file.read_bytes()).hexdigest()
    assert file.with_suffix('.vsix.sha256').read_text().split()[0]==digest,'sidecar checksum mismatch'
    with ZipFile(file) as z:
        ns=z.namelist();allowed={x for x in ns if x.startswith('extension/') or x in ('[Content_Types].xml','extension.vsixmanifest')}
        assert len(ns)==len(allowed) and not z.testzip()
        assert all(not PurePosixPath(n).is_absolute() and '..' not in PurePosixPath(n).parts for n in ns)
        assert not any(x.endswith(('.map','.test.cjs')) or '/target/' in x or 'node_modules/' in x or '/.git/' in x for x in ns)
        p=json.loads(z.read('extension/package.json'))
        assert p['name']=='sleepycode-rust-preview' and p['publisher']=='TahsinArafat'
        assert 'extension/'+p['main'].removeprefix('./') in ns
        ident=ET.fromstring(z.read('extension.vsixmanifest')).find('{*}Metadata/{*}Identity')
        tag=json.loads(z.read('extension/rewrite/bin/platform.json'));label=tag['target']
        if p['version']=='0.20.0':
            assert tag==({'target':label,'workspaceReader':2} if label=='linux-x64' else {'target':label})
            assert {'extension/rewrite/host/workspace-query.cjs','extension/rewrite/host/workspace-call.cjs'} <= set(ns)
        assert ident.attrib['TargetPlatform']==label and ident.attrib['Version']==p['version']
        assert p['contributes']['views']['sleepycoderust'][0]['id']=='sleepycoderust.chat'
        assert {'extension/rewrite/host/account.cjs','extension/rewrite/host/threads.cjs','extension/rewrite/host/attachments.cjs','extension/rewrite/host/file-controls.cjs','extension/rewrite/qa/ACCOUNT-JOURNEY.md','extension/rewrite/qa/ATTACHMENTS-JOURNEY.md'} <= set(ns)
        cmd={x['command']:x['title'] for x in p['contributes']['commands']}
        assert 'API Key' not in cmd['sleepycoderust.signIn'] and 'Sign in with SleepyAI' in cmd['sleepycoderust.signIn']
        assert {'sleepycoderust.signOut','sleepycoderust.selectModel'} <= cmd.keys()
        exe='sleepycore.exe' if label.startswith('win32') else 'sleepycore';binary='extension/rewrite/bin/'+label+'/'+exe
        entry=z.getinfo(binary);assert entry.external_attr>>16 & stat.S_IXUSR
        assert not any(str(Path.home()).encode() in z.read(name) for name in ns)
    if a.with_code:
        cli=shutil.which(a.code) or (a.code if Path(a.code).is_file() else None)
        if not cli:raise SystemExit('Editor CLI not found; cannot claim isolated install.')
        with tempfile.TemporaryDirectory(prefix='sleepycode-verify-') as d:
            d=Path(d);ext=d/'extensions';info=d/'profile';ext.mkdir();info.mkdir()
            args=[cli,'--user-data-dir',str(info),'--extensions-dir',str(ext),'--disable-telemetry','--disable-updates']
            call(args+['--install-extension',str(file),'--do-not-sync'])
            installed=call(args+['--list-extensions','--show-versions'])
            assert (p['publisher']+'.'+p['name']+'@'+p['version']).lower() in installed.lower()
            cores=list(ext.glob('*/rewrite/bin/'+label+'/'+exe));assert len(cores)==1
            assert call([cores[0],'--version'])=='sleepycore '+p['version']+' protocol=1'
            verified=json.loads(call([cores[0],'serve'],input=json.dumps({'v':1,'id':1,'op':'begin','text':'synthetic local smoke'})+'\n'))
            assert verified['ok'] and verified['state']['busy'] and verified['state']['entries'][0]['text']=='synthetic local smoke'
            print('Disposable editor CLI install, listing, extracted core and local conversation smoke: PASS (no workbench launch)')
    print(f'{label}: package structure and checksum PASS · {file.stat().st_size} bytes · {digest}')
if __name__=='__main__':main()
