#!/usr/bin/env python3
"""Run only after the user separately approves and leaves their editor idle."""
from pathlib import Path
import argparse,collections,hashlib,json,os,re,shutil,signal,statistics,subprocess as sp,time

p=argparse.ArgumentParser()
p.add_argument('--owner-idle-approved',required=True,choices=['yes'])
p.parse_args()
root=Path(__file__).resolve().parent
assert root.parent==Path('/private/tmp') and re.fullmatch(r'sleepycode-mac-agent-[A-Za-z0-9]+',root.name)
assert (root/'stage.json').is_file() and not (root/'result.json').exists() and not (root/'failure.json').exists()
app='/Applications/VSCodium.app/Contents/MacOS/VSCodium'
cap=2*1024*1024
growth=256*1024
idle_floor=60
proc=None;known=set();observations=collections.defaultdict(list);baseline=None
def report(status,**fields):
    vals={'status':status,**fields}
    tmp=root/'supervisor.tmp';tmp.write_text(json.dumps(vals,indent=2)+'\n');tmp.chmod(0o600);tmp.replace(root/'supervisor.json')
    print(json.dumps(vals),flush=True)
def ps():
    rows={}
    for line in sp.check_output(['/bin/ps','-axww','-o','pid=','-o','ppid=','-o','rss=','-o','comm='],text=True,timeout=4).splitlines():
        fields=line.split(None,3)
        if len(fields)==4 and all(s.isdigit() for s in fields[:3]):
            rid,parent,rss=map(int,fields[:3]);rows[rid]=(parent,rss,fields[3])
    return rows
def pressure():
    return sp.check_output(['/usr/sbin/sysctl','-n','kern.memorystatus_vm_pressure_level'],text=True,timeout=3).strip()=='1'
def idle():
    raw=sp.check_output(['/usr/sbin/ioreg','-r','-c','IOHIDSystem','-d1'],text=True,timeout=4)
    return min((int(t)/1e9 for t in re.findall(r'"HIDIdleTime"\s*=\s*(\d+)',raw)),default=0)
def last_phase():
    try:
        v=json.loads((root/'phases.jsonl').read_text().splitlines()[-1])
        return v['phase'],int(v['pid'])
    except (OSError,ValueError,IndexError,KeyError):
        return 'startup',None
def collect(rows,ep):
    local={proc.pid} if proc else set()
    while True:
        before=len(local)
        local.update(pid for pid,(parent,_,_) in rows.items() if parent in local)
        if len(local)==before:break
    known.update(local)
    sums=collections.Counter()
    for pid in local&rows.keys():
        _,rss,img=rows[pid]
        label='extension-host' if pid==ep else 'rust-child' if img.endswith('/sleepycore') else 'renderer' if '(Renderer)' in img else 'main/editor helper'
        sums[label]+=rss
    return dict(sums)
def verification():
    r=json.loads((root/'result.json').read_text())
    receipt=json.loads((root/'stage.json').read_text())
    actual={str(p.relative_to(root/'workspace')):hashlib.sha256(p.read_bytes()).hexdigest()
             for p in sorted((root/'workspace').rglob('*')) if p.is_file()}
    return r.get('pass') is True and r.get('nativeSHA256')==receipt['nativeSHA256'] and actual==receipt['disposableWorkspaceFiles']
def finish():
    if not proc:return
    # No process outside the independent group created by this launch. This
    # avoids killing a regular editor even when its application path matches.
    try:os.killpg(proc.pid,signal.SIGTERM)
    except ProcessLookupError:pass
    try:proc.wait(timeout=4)
    except sp.TimeoutExpired:
        try:os.killpg(proc.pid,signal.SIGKILL)
        except ProcessLookupError:pass
        proc.wait(timeout=4)
    time.sleep(.4)
def stats():
    out={}
    for phase,samples in observations.items():
        roles=set().union(*samples)
        out[phase]={'samples':len(samples),'treePeakKiB':max(sum(x.values()) for x in samples),
                   'peakByRoleKiB':{r:max(s.get(r,0) for s in samples) for r in sorted(roles)}}
    return out

if shutil.disk_usage('/private/tmp').free<8*1024**3:
    report('not-launched',reason='At least 8 GiB is needed on the temporary-profile volume.')
    raise SystemExit(2)
if idle()<idle_floor or not pressure() or any(img in (app,'VSCodium') for _,_,img in ps().values()):
    report('not-launched',reason='Mac is active, memory pressure is not normal, or VSCodium is already running.')
    raise SystemExit(2)
if not Path('/usr/bin/sandbox-exec').is_file() or not Path(app).is_file():
    report('not-launched',reason='Disposable VSCodium with the network-deny sandbox is unavailable.')
    raise SystemExit(2)
env={'HOME':str(root/'home'),'TMPDIR':str(root/'tmp')+'/',
     'XDG_CONFIG_HOME':str(root/'home/.config'),'XDG_CACHE_HOME':str(root/'home/.cache'),
     'PATH':'/usr/bin:/bin:/usr/sbin:/sbin','LANG':'en_US.UTF-8',
     'HTTP_PROXY':'http://127.0.0.1:9','HTTPS_PROXY':'http://127.0.0.1:9','ALL_PROXY':'http://127.0.0.1:9'}
command=['/usr/bin/sandbox-exec','-p','(version 1) (allow default) (deny network*)',app,
         '--user-data-dir='+str(root/'data'),'--extensions-dir='+str(root/'extensions'),'--extensionDevelopmentPath='+str(root/'driver'),
         '--extensionTestsPath='+str(root/'driver/runner.cjs'),'--skip-welcome','--skip-release-notes',
         '--disable-updates','--disable-telemetry','--proxy-server=http://127.0.0.1:9','--new-window',str(root/'workspace')]
end=time.monotonic()+90;status='time-limit'
try:
    proc=sp.Popen(command,stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL,env=env,start_new_session=True)
    report('running',ceilingKiB=cap,maximumGrowthKiB=growth)
    pressure_check=0
    while time.monotonic()<end:
        now=time.monotonic()
        if now>=pressure_check:
            pressure_check=now+2
            if not pressure():status='stopped-memory-pressure';break
        rows=ps();phase,ep=last_phase();rss=collect(rows,ep);total=sum(rss.values())
        observations[phase].append(rss)
        if total>cap:status='stopped-absolute-cap';break
        if phase not in ('startup','workbench','installed-preview-signed-out') and baseline is None:
            before=observations.get('installed-preview-signed-out',[])
            if len(before)<4:status='stopped-missing-baseline';break
            baseline=round(statistics.median(sum(s.values()) for s in before[-4:]))
        if baseline is not None and total>baseline+growth:status='stopped-growth-cap';break
        if (root/'result.json').exists():status='completed' if verification() else 'file-or-binary-mismatch';break
        if (root/'failure.json').exists():status='fixture-failed';break
        if proc.poll() is not None:status='editor-exited-before-result';break
        time.sleep(.30)
finally:
    finish()
report(status,ceilingKiB=cap,maximumGrowthKiB=growth,baselineKiB=baseline,
       stages=stats(),testMainStopped=proc is not None and proc.poll() is not None,
       rssCaveat='Sum of sampled process RSS can double-count shared memory.')
raise SystemExit(0 if status=='completed' else 3)
