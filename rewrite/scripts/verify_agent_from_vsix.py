#!/usr/bin/env python3
"""Debian x64, offline: exercise the actually packaged entry point, host modules
and native helpers, not JS modules from the checkout. Synthetic SDK and account.
No VSCodium/Electron or live provider is implied."""
from pathlib import Path,PurePosixPath
from zipfile import ZipFile
import argparse,hashlib,json,os,platform,shutil,stat,subprocess,tempfile
repo=Path(__file__).resolve().parents[2]
ap=argparse.ArgumentParser();ap.add_argument('vsix',type=Path);a=ap.parse_args()
p=a.vsix.resolve(strict=True)
assert platform.system()=='Linux' and platform.machine()=='x86_64'
digest=hashlib.sha256(p.read_bytes()).hexdigest()
assert p.with_suffix('.vsix.sha256').read_text().split()[0]==digest
with tempfile.TemporaryDirectory(prefix='sleepy-vsix-native-') as tmp,ZipFile(p) as z:
 t=Path(tmp);ext=t/'payload'/'extension'
 assert z.testzip() is None and len(z.namelist())==len(set(z.namelist()))<150
 for member in z.infolist():
  if not member.filename.startswith('extension/'):continue
  rel=PurePosixPath(member.filename);kind=member.external_attr>>16
  assert not rel.is_absolute() and '..' not in rel.parts and stat.S_ISREG(kind)
  assert not member.is_dir() and member.file_size < 16*1024**2
  raw=z.read(member)
  dest=t/'payload'/rel;dest.parent.mkdir(exist_ok=True,parents=True)
  with dest.open('xb') as out:out.write(raw)
  dest.chmod(0o700 if kind&0o111 else 0o600)
  if rel.parts[1] in ('media','rewrite') and 'bin' not in rel.parts:
   assert raw==(repo/PurePosixPath(*rel.parts[1:])).read_bytes(),f'Packaged source mismatch: {rel}'
 version=json.loads((ext/'package.json').read_text())['version']
 assert json.loads((ext/'rewrite/bin/platform.json').read_text())=={'target':'linux-x64','workspaceReader':2}
 exe=ext/'rewrite/bin/linux-x64/sleepycore'
 assert subprocess.check_output([exe,'--version'],text=True).strip()==f'sleepycore {version} protocol=1'
 assert '/lib64/ld-linux-x86-64.so.2' in subprocess.check_output(['readelf','-l',exe],text=True)
 f=t/'fixture';qa=f/'rewrite/qa';qa.mkdir(parents=True)
 for name in ('host','ui','bin','legacy-import'):(f/'rewrite'/name).symlink_to(ext/'rewrite'/name,target_is_directory=True)
 (f/'package.json').symlink_to(ext/'package.json')
 suites=['agent-journey.cjs','native-local-tools.cjs','account-journey.cjs','attachments-journey.cjs','file-edits-journey.cjs','history-journey.cjs','private-history-journey.cjs']
 for n in suites:shutil.copyfile(repo/'rewrite/qa'/n,qa/n)
 env={'PATH':os.environ['PATH'],'HOME':str(t/'home'),'SLEEPYCODE_TEST_BINARY':str(exe),'SLEEPYCODE_TEST_EXTENSION_ROOT':str(ext)}
 Path(env['HOME']).mkdir()
 subprocess.run(['node','--test','--test-concurrency=2',*[str(qa/n) for n in suites]],env=env,check=True,timeout=120)
 print(f'Packaged runtime + JSON session + reviewed local tools with synthetic editor/provider: PASS · {version} · {digest}')
