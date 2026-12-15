// Remote maintenance uses Python subprocess argv, never interpolated shell commands.
export function buildDockerScript(config, action, options = {}) {
  if (!['inspect','logs','check','restart','backup','update','rollback','restore'].includes(action)) throw new Error('Unknown Docker action');
  for (const key of ['container','configRoot','backupDir']) if (!config[key]) throw new Error(`Docker configuration requires ${key}`);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(config.container)) throw new Error('Invalid container name');
  if (['update','rollback'].includes(action) && (!config.composeFile || !config.service)) throw new Error('Update/rollback requires composeFile and service');
  if (['restore','rollback'].includes(action) && !/^[a-f0-9]{32}$/.test(options.backupId || '')) throw new Error('A backupId from a previous backup/update is required');
  const payload = Buffer.from(JSON.stringify({config,action,options})).toString('base64');
  return `python3 - <<'DSH_HA_PY'\nimport base64,json,os,pathlib,subprocess,tarfile,uuid,shutil,fcntl,hashlib,sys\np=json.loads(base64.b64decode('${payload}'))\nc=p['config']; action=p['action']; opt=p['options']\n` + PYTHON + '\nDSH_HA_PY\n';
}
const PYTHON = String.raw`
if sys.version_info < (3,12): raise RuntimeError('Docker maintenance requires Python 3.12+ on the SSH host; no changes made')
os.umask(0o077)
def run(args, timeout=120):
    r=subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=timeout)
    if r.returncode: raise RuntimeError('Command failed: '+repr(args)+'\n'+r.stderr[-4000:])
    return r.stdout

def absolute(value):
    path=pathlib.Path(value)
    if not path.is_absolute() or '..' in path.parts: raise RuntimeError('Expected absolute canonical path')
    for part in [path,*path.parents]:
        if part.is_symlink(): raise RuntimeError('Symlink paths are not allowed: '+str(part))
    return path
root=absolute(c['configRoot']); dest=absolute(c['backupDir'])
if len(root.parts)<3 or not root.is_dir(): raise RuntimeError('Use an existing dedicated HA config directory')
if root==dest or root in dest.parents or dest in root.parents: raise RuntimeError('Backup and config directories must be disjoint')
# Lock the actual config directory, also shared with ha_files. Remote work remains
# exclusive even if a local SSH process is interrupted and its Python child survives.
lock=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
except BlockingIOError: raise RuntimeError('Another remote HA config/maintenance operation is still active')

def load_backup():
    bid=opt['backupId']; meta=absolute(str(dest/(bid+'.json'))); archive=absolute(str(dest/(bid+'.tar.gz')))
    value=json.loads(meta.read_text())
    if value['container']!=c['container'] or value['configRoot']!=str(root): raise RuntimeError('Backup belongs to another target')
    if value.get('composeFile','')!=c.get('composeFile','') or value.get('service','')!=c.get('service',''): raise RuntimeError('Backup Compose binding changed')
    with archive.open('rb') as stream: checksum=hashlib.file_digest(stream,'sha256').hexdigest()
    if value.get('sha256')!=checksum: raise RuntimeError('Backup archive checksum mismatch')
    return value,archive
backup,archive=load_backup() if action in ['restore','rollback'] else (None,None)
r=subprocess.run(['docker','inspect',c['container']],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=30)
info=json.loads(r.stdout)[0] if r.returncode==0 else None
if info is None and (action!='rollback' or 'No such' not in r.stderr): raise RuntimeError('Cannot inspect bound Docker container: '+r.stderr[-2000:])
if info:
    mounts=[m for m in info['Mounts'] if m['Destination']=='/config']
    if len(mounts)!=1 or mounts[0]['Type']!='bind' or pathlib.Path(mounts[0]['Source']).resolve()!=root.resolve(): raise RuntimeError('configRoot must match the Docker /config bind mount')
was_running=info['State']['Running'] if info else False
compose=None
if action in ['update','rollback']:
    cf=absolute(c['composeFile']); compose=['docker','compose','-f',str(cf)]
    model=json.loads(run(compose+['config','--format','json']))
    svc=model['services'][c['service']]
    volumes=[v for v in svc.get('volumes',[]) if v.get('target')=='/config']
    if len(volumes)!=1 or volumes[0].get('type')!='bind' or pathlib.Path(volumes[0]['source']).resolve()!=root.resolve(): raise RuntimeError('Compose service /config binding differs from configured target')
    if info:
        ids=run(compose+['ps','-a','-q',c['service']]).split()
        if len(ids)!=1 or json.loads(run(['docker','inspect',ids[0]]))[0]['Id']!=info['Id']: raise RuntimeError('Compose service differs from configured container')

def stop():
    if info and info['State']['Running']: run(['docker','stop','--time','60',c['container']])
def start():
    if was_running: run(['docker','start',c['container']])
def snapshot():
    dest.mkdir(parents=True,exist_ok=True,mode=0o700)
    bid=uuid.uuid4().hex; archive=dest/(bid+'.tar.gz'); temporary=dest/(bid+'.partial')
    total=0
    for folder,dirs,files in os.walk(root,followlinks=False):
        for name in dirs+files:
            f=pathlib.Path(folder)/name
            if f.is_symlink() or not (f.is_file() or f.is_dir()): raise RuntimeError('Backup refuses links/special files: '+str(f))
            if f.is_file(): total+=f.stat().st_size
    if shutil.disk_usage(dest).free<total+67108864: raise RuntimeError('Insufficient backup space')
    try:
        with tarfile.open(temporary,'w:gz',dereference=True) as tar: tar.add(root,arcname='config',recursive=True)
        os.chmod(temporary,0o600)
        with temporary.open('rb') as stream:
            os.fsync(stream.fileno()); checksum=hashlib.file_digest(stream,'sha256').hexdigest()
        os.replace(temporary,archive)
        metadata={'backupId':bid,'container':c['container'],'configRoot':str(root),'imageId':info['Image'],'imageRef':info['Config']['Image'],'composeFile':c.get('composeFile',''),'service':c.get('service',''),'archive':str(archive),'sha256':checksum,'consistent':True}
        meta=dest/(bid+'.json')
        with meta.open('x') as stream: json.dump(metadata,stream); stream.flush(); os.fsync(stream.fileno())
        print(json.dumps({'checkpoint':'backup_complete','backup':metadata}),flush=True)
        return metadata
    finally:
        if temporary.exists(): temporary.unlink()

def old_image_compose(value):
    run(['docker','image','inspect',value['imageId']])
    override=absolute(str(dest/(value['backupId']+'.override.json')))
    with override.open('w') as stream: json.dump({'services':{c['service']:{'image':value['imageId'],'pull_policy':'never'}}},stream)
    return compose+['-f',str(override)]

def restore(value,archive,rollback):
    # Stage and retain on root's filesystem so each child move is an atomic rename.
    stage=root.parent/('.dsh-ha-'+uuid.uuid4().hex+'.stage'); stage.mkdir(mode=0o700)
    retained=root.parent/('.dsh-ha-'+uuid.uuid4().hex+'.previous')
    oldcmd=old_image_compose(value) if rollback else None
    try:
        with tarfile.open(archive,'r:gz') as tar:
            members=tar.getmembers(); names=set()
            if sum(m.size for m in members)+67108864>shutil.disk_usage(root).free: raise RuntimeError('Insufficient config filesystem space for restore staging')
            for m in members:
                pp=pathlib.PurePosixPath(m.name)
                if not pp.parts or pp.is_absolute() or '..' in pp.parts or pp.parts[0]!='config' or not (m.isfile() or m.isdir()) or m.name in names: raise RuntimeError('Unsafe archive member')
                names.add(m.name)
            tar.extractall(stage,members=members,filter='data')
        # Restore permission and ownership for the original HA service account.
        for m in members:
            target=stage/pathlib.Path(m.name)
            os.chown(target,m.uid,m.gid); os.chmod(target,m.mode)
        stop()
        try: rescue=snapshot() if info else None
        except BaseException:
            start(); raise
        retained.mkdir(mode=0o700); moved=[]; inserted=[]
        print(json.dumps({'checkpoint':'restore_started','retained':str(retained),'backupId':value['backupId']}),flush=True)
        try:
            for item in list(root.iterdir()):
                os.rename(item,retained/item.name); moved.append(item.name)
            for item in list((stage/'config').iterdir()):
                os.rename(item,root/item.name); inserted.append(item.name)
        except BaseException:
            # Undo only operations known to have completed; never restart partial config.
            for name in reversed(inserted): os.rename(root/name,stage/'config'/name)
            for name in reversed(moved): os.rename(retained/name,root/name)
            start()
            raise
        if rollback:
            # Both old config/database and image are selected before the first startup.
            run(oldcmd+['up','-d','--no-deps',c['service']],timeout=300)
        else: start()
        shutil.rmtree(stage)
        return {'restored':value['backupId'],'imageRolledBack':rollback,'preRestoreBackup':rescue,'previousContents':str(retained),'next':'Verify ha_probe; retained previous contents are deliberately kept for recovery'}
    except BaseException:
        print(json.dumps({'restore':'failed','stage':str(stage),'retained':str(retained),'next':'Inspect retained/stage and the stopped container before retrying; do not start partial config'}),flush=True)
        raise

if action=='inspect':
    print(json.dumps({'container':info['Name'],'state':info['State'],'imageId':info['Image'],'imageRef':info['Config']['Image'],'configRoot':str(root),'backupDir':str(dest),'backups':sorted(f.stem for f in dest.glob('*.json') if len(f.stem)==32)[-50:]}))
elif action=='logs':
    r=subprocess.run(['docker','logs','--tail','200',c['container']],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,timeout=30)
    if r.returncode: raise RuntimeError(r.stdout[-4000:])
    print(json.dumps({'logs':r.stdout[-60000:]}))
elif action=='check':
    print(json.dumps({'check':run(['docker','exec',c['container'],'python','-m','homeassistant','--script','check_config','--config','/config'])}))
elif action=='restart':
    run(['docker','restart','--time','60',c['container']]); print(json.dumps({'accepted':True,'next':'Use ha_probe to verify readiness'}))
elif action=='backup':
    stop()
    try: result=snapshot()
    finally: start()
    print(json.dumps(result))
elif action=='update':
    if not was_running: raise RuntimeError('Start and verify the container before updating')
    run(['docker','exec',c['container'],'python','-m','homeassistant','--script','check_config','--config','/config'])
    run(compose+['pull',c['service']],timeout=600)
    stop()
    try: result=snapshot()
    except BaseException:
        start(); raise
    try: run(compose+['up','-d','--no-deps',c['service']],timeout=300)
    except BaseException:
        print(json.dumps({'deployment':'failed','backup':result,'next':'Use rollback with this backupId; it works if Compose removed the old container'}),flush=True)
        raise
    print(json.dumps({'deployment':'started','backup':result,'next':'Verify ha_probe. Use rollback with backupId if unhealthy. Update follows the image reference currently in Compose; pinned tags stay pinned.'}))
elif action in ['restore','rollback']:
    print(json.dumps(restore(backup,archive,action=='rollback')))
`;
