#!/usr/bin/env python3
"""Stage only an exact local VSIX and generated test files. No editor launch."""
from pathlib import Path,PurePosixPath
from zipfile import ZipFile
import argparse,hashlib,json,shutil,stat,tempfile

here=Path(__file__).resolve().parent
def dump(path,obj):
    path.write_text(json.dumps(obj,indent=2)+'\n',encoding='utf-8');path.chmod(0o600)

def prepare(package,restricted=False):
    if shutil.disk_usage('/private/tmp').free < 8*1024**3:raise ValueError('At least 8 GiB free is required; nothing staged.')
    package=package.resolve(strict=True)
    digest=hashlib.sha256(package.read_bytes()).hexdigest()
    if package.with_suffix('.vsix.sha256').read_text().split()[0]!=digest:
        raise ValueError('VSIX digest mismatch')
    root=Path(tempfile.mkdtemp(prefix='sleepycode-mac-agent-',dir='/private/tmp')).resolve()
    assert root.parent==Path('/private/tmp')
    try:
        ext=root/'extensions/tahsinarafat.sleepycode-rust-preview-0.20.0'
        for p in [ext,root/'driver',root/'data/User',root/'workspace/src',root/'home',root/'tmp',root/'private-chat-fixture']:
            p.mkdir(parents=True,mode=0o700)
        package_members={}
        with ZipFile(package) as z:
            assert z.testzip() is None
            assert json.loads(z.read('extension/rewrite/bin/platform.json'))=={'target':'darwin-arm64'}
            pkg=json.loads(z.read('extension/package.json'))
            assert (pkg['publisher'],pkg['name'],pkg['version'])==('TahsinArafat','sleepycode-rust-preview','0.20.0')
            for entry in z.infolist():
                if entry.filename in ('[Content_Types].xml','extension.vsixmanifest'):continue
                posix=PurePosixPath(entry.filename).relative_to('extension')
                assert posix.parts and not posix.is_absolute() and '..' not in posix.parts
                assert posix not in package_members and not entry.is_dir()
                mode=(entry.external_attr>>16)
                assert stat.S_IFMT(mode) in (0,stat.S_IFREG) and entry.file_size<16*1024*1024
                raw=z.read(entry);out=ext.joinpath(*posix.parts)
                out.parent.mkdir(exist_ok=True,parents=True,mode=0o700)
                with out.open('xb') as h:h.write(raw)
                out.chmod(0o700 if mode&0o111 else 0o600)
                package_members[posix]=hashlib.sha256(raw).hexdigest()
            assert len(package_members)<128
        assert all(hashlib.sha256(ext.joinpath(*p.parts).read_bytes()).hexdigest()==s for p,s in package_members.items())
        shutil.copyfile(ext/'media/icon.png',root/'driver/icon.png')
        shutil.copyfile(here/'driver.cjs',root/'driver/runner.cjs')
        shutil.copyfile(here/('restricted-probe.js' if restricted else 'renderer-probe.js'),root/'driver/renderer-probe.js')
        shutil.copyfile(here/'supervise.py',root/'supervise.py')
        (root/'driver/extension.cjs').write_text("'use strict';\nexports.activate=context=>context;\n",encoding='utf-8')
        dump(root/'driver/package.json',{'name':'sleepycode-agent-fixture','publisher':'sleepycode-fixture','version':'0.0.1',
            'engines':{'vscode':'^1.106.0'},'capabilities':{'untrustedWorkspaces':{'supported':True}},'main':'./extension.cjs','activationEvents':[],
            'contributes':{'viewsContainers':{'activitybar':[{'id':'sleepycode-agent-fixture','title':'Fictional Agent Test','icon':'icon.png'}]},
             'views':{'sleepycode-agent-fixture':[{'id':'sleepycode-fixture.agent','name':'Fictional Agent Test','type':'webview'}]}}})
        dump(root/'data/User/settings.json',{
          'telemetry.telemetryLevel':'off','update.mode':'none','extensions.autoUpdate':False,
          'extensions.autoCheckUpdates':False,'extensions.ignoreRecommendations':True,
          'workbench.startupEditor':'none','workbench.enableExperiments':False,
          'window.restoreWindows':'none','security.workspace.trust.enabled':restricted,'security.workspace.trust.startupPrompt':'never','security.workspace.trust.emptyWindow':False,
          'files.autoSave':'off','git.enabled':False,'sleepycoderust.archiveHistory':False,
          'typescript.disableAutomaticTypeAcquisition':True,
        })
        (root/'workspace/src/example.txt').write_text('A synthetic text document in an isolated workspace. বাংলা\n',encoding='utf-8')
        (root/'workspace/src/.excluded-secret').write_text('Fictional protected data. It must not enter the result.\n',encoding='utf-8')
        snapshot={str(p.relative_to(root/'workspace')):hashlib.sha256(p.read_bytes()).hexdigest()
                  for p in sorted((root/'workspace').rglob('*')) if p.is_file()}
        dump(root/'stage.json',{'sha256':digest,'nativeSHA256':package_members[PurePosixPath('rewrite/bin/darwin-arm64/sleepycore')],
                               'restricted':restricted,'files':len(package_members),'disposableWorkspaceFiles':snapshot,'launched':False})
        return root
    except:
        shutil.rmtree(root);raise
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('package',type=Path);p.add_argument('--restricted',action='store_true');a=p.parse_args()
    print(prepare(a.package,a.restricted))
