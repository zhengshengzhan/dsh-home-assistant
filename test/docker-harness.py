"""Execute generated Docker Python with real files/archives and simulated Docker.
Only platform primitives unavailable on Windows and Docker subprocesses are mocked.
Run through docker.test.js so scripts always come from the current docker.js.
"""
import base64
import contextlib
import hashlib
import io
import json
import os
import pathlib
import re
import subprocess
import sys
import tarfile
import tempfile
import types
import unittest
from unittest.mock import patch

FIXTURE_PATH = pathlib.Path(sys.argv.pop(1))
SCRIPTS = json.loads(FIXTURE_PATH.read_text(encoding='utf-8'))

# Windows Python treats mode=0700 as an explicit private ACL, incompatible with
# the DSH AppContainer token. POSIX permission policy belongs to the remote OS;
# exercise file contents/renames on Windows with inherited workspace permissions.
if os.name == 'nt':
    _mkdir = os.mkdir
    def inherited_mkdir(path, mode=0o777, *args, **kwargs):
        return _mkdir(path, 0o777, *args, **kwargs)
    os.mkdir = inherited_mkdir


class DockerSimulation:
    def __init__(self, root, missing=False, fail_up=False):
        self.root = root
        self.missing = missing
        self.fail_up = fail_up
        self.calls = []
        self.start_content = []
        self.info = {'Id': 'container-id', 'Name': '/homeassistant', 'Image': 'sha256:old-image',
                     'Config': {'Image': 'homeassistant:stable'}, 'State': {'Running': True},
                     'Mounts': [{'Destination': '/config', 'Type': 'bind', 'Source': str(root)}]}

    def run(self, args, **kwargs):
        self.calls.append(list(args))
        if args[:2] == ['docker', 'inspect']:
            if self.missing:
                return subprocess.CompletedProcess(args, 1, '', 'Error: No such container: homeassistant')
            return subprocess.CompletedProcess(args, 0, json.dumps([self.info]), '')
        if args[:2] == ['docker', 'compose']:
            if 'config' in args:
                model = {'services': {'ha': {'volumes': [{'target': '/config', 'type': 'bind', 'source': str(self.root)}]}}}
                return subprocess.CompletedProcess(args, 0, json.dumps(model), '')
            if 'ps' in args:
                return subprocess.CompletedProcess(args, 0, 'container-id\n', '')
            if 'up' in args:
                self.start_content.append((self.root / 'configuration.yaml').read_text())
                if self.fail_up:
                    return subprocess.CompletedProcess(args, 1, '', 'simulated Compose deployment failure')
        if args[:2] == ['docker', 'start']:
            self.start_content.append((self.root / 'configuration.yaml').read_text())
        return subprocess.CompletedProcess(args, 0, '', '')


class DockerScriptTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='run-', dir=FIXTURE_PATH.parent)
        self.base = pathlib.Path(self.temp.name)
        self.root = self.base / 'config'
        self.dest = self.base / 'backups'
        self.root.mkdir()
        (self.root / 'configuration.yaml').write_bytes(b'original config\n')
        (self.root / 'home-assistant_v2.db').write_bytes(b'original database\0\xff')
        (self.root / 'nested').mkdir()
        (self.root / 'nested' / 'automations.yaml').write_text('[]\n')
        self.config = {'container': 'homeassistant', 'configRoot': str(self.root), 'backupDir': str(self.dest),
                       'composeFile': str(self.base / 'compose.yaml'), 'service': 'ha'}

    def tearDown(self):
        self.temp.cleanup()

    def execute(self, action, backup_id=None, docker=None, rename=None):
        source = SCRIPTS[action]
        match = re.search(r"p=json.loads\(base64.b64decode\('([A-Za-z0-9+/=]+)'\)\)", source)
        self.assertIsNotNone(match)
        payload = {'config': self.config, 'action': action, 'options': {'backupId': backup_id} if backup_id else {}}
        encoded = base64.b64encode(json.dumps(payload).encode()).decode()
        source = source[:match.start(1)] + encoded + source[match.end(1):]
        docker = docker or DockerSimulation(self.root)
        output = io.StringIO()
        namespace = {}
        error = None
        real_open, real_close = os.open, os.close
        real_rename = os.rename
        fake_directory_handles = set()

        def open_compat(path, flags, *args, **kwargs):
            # Python Windows cannot open directory descriptors. There is one root lock.
            if os.name == 'nt' and pathlib.Path(path).is_dir():
                fake_directory_handles.add(987654)
                return 987654
            return real_open(path, flags, *args, **kwargs)

        def close_compat(fd):
            if fd not in fake_directory_handles:
                return real_close(fd)

        fake_fcntl = types.SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=lambda *args: None)
        try:
            with contextlib.ExitStack() as stack:
                stack.enter_context(patch.dict(sys.modules, {'fcntl': fake_fcntl}))
                stack.enter_context(patch.object(subprocess, 'run', docker.run))
                stack.enter_context(patch.object(os, 'open', open_compat))
                stack.enter_context(patch.object(os, 'close', close_compat))
                stack.enter_context(patch.object(os, 'chown', lambda *args: None, create=True))
                stack.enter_context(patch.object(os, 'O_DIRECTORY', getattr(os, 'O_DIRECTORY', 0), create=True))
                stack.enter_context(patch.object(os, 'O_NOFOLLOW', getattr(os, 'O_NOFOLLOW', 0), create=True))
                if os.name == 'nt':
                    # Windows fsync cannot flush the read-only archive descriptor.
                    stack.enter_context(patch.object(os, 'fsync', lambda *args: None))
                if rename:
                    stack.enter_context(patch.object(os, 'rename', lambda src, dst: rename(src, dst, real_rename)))
                stack.enter_context(contextlib.redirect_stdout(output))
                exec(compile(source, '<generated-docker-script>', 'exec'), namespace)
        except BaseException as caught:
            error = caught
        finally:
            lock = namespace.get('lock')
            if lock is not None and lock not in fake_directory_handles:
                real_close(lock)
        records = [json.loads(line) for line in output.getvalue().splitlines() if line.strip()]
        return types.SimpleNamespace(error=error, records=records, docker=docker)

    def backup(self):
        result = self.execute('backup')
        self.assertIsNone(result.error)
        return result.records[-1]

    def test_backup_integrity_contains_real_database_and_matching_hash(self):
        backup = self.backup()
        archive = pathlib.Path(backup['archive'])
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), backup['sha256'])
        self.assertEqual(json.loads((self.dest / (backup['backupId'] + '.json')).read_text()), backup)
        with tarfile.open(archive) as tar:
            self.assertEqual(tar.extractfile('config/home-assistant_v2.db').read(), b'original database\0\xff')
            self.assertEqual(tar.extractfile('config/configuration.yaml').read(), b'original config\n')
        self.assertFalse(list(self.dest.glob('*.partial')))
        self.assertTrue(backup['consistent'])

    def test_tampered_archive_is_rejected_before_stopping_container(self):
        backup = self.backup()
        with pathlib.Path(backup['archive']).open('ab') as stream:
            stream.write(b'tampered')
        result = self.execute('restore', backup['backupId'])
        self.assertIsInstance(result.error, RuntimeError)
        self.assertIn('checksum mismatch', str(result.error))
        self.assertFalse(result.docker.calls)
        self.assertEqual((self.root / 'configuration.yaml').read_text(), 'original config\n')

    def test_restore_move_failure_puts_all_previous_config_back_before_start(self):
        backup = self.backup()
        (self.root / 'configuration.yaml').write_text('current config\n')
        (self.root / 'home-assistant_v2.db').write_bytes(b'current database')
        before = {str(path.relative_to(self.root)): path.read_bytes() for path in self.root.rglob('*') if path.is_file()}
        insertions = 0

        def fail_second_insert(src, dst, real):
            nonlocal insertions
            src, dst = pathlib.Path(src), pathlib.Path(dst)
            if src.parent.name == 'config' and src.parent.parent.name.endswith('.stage') and dst.parent == self.root:
                insertions += 1
                if insertions == 2:
                    raise OSError('simulated staged move failure')
            return real(src, dst)

        result = self.execute('restore', backup['backupId'], rename=fail_second_insert)
        self.assertIsInstance(result.error, OSError)
        self.assertIn('staged move failure', str(result.error))
        after = {str(path.relative_to(self.root)): path.read_bytes() for path in self.root.rglob('*') if path.is_file()}
        self.assertEqual(after, before)
        self.assertEqual(result.docker.start_content, ['current config\n'])
        failure = next(record for record in result.records if record.get('restore') == 'failed')
        self.assertTrue(pathlib.Path(failure['stage']).is_dir())
        self.assertTrue(pathlib.Path(failure['retained']).is_dir())

    def test_rollback_restores_old_config_before_compose_start_and_pins_old_image(self):
        backup = self.backup()
        (self.root / 'configuration.yaml').write_bytes(b'new config\n')
        result = self.execute('rollback', backup['backupId'])
        self.assertIsNone(result.error)
        self.assertEqual(result.docker.start_content, ['original config\n'])
        override = json.loads((self.dest / (backup['backupId'] + '.override.json')).read_text())
        self.assertEqual(override['services']['ha'], {'image': 'sha256:old-image', 'pull_policy': 'never'})
        self.assertTrue(result.records[-1]['imageRolledBack'])
        self.assertFalse(list(self.base.glob('*.stage')), 'Successful restore must remove extracted staging files')
        rescue = result.records[-1]['preRestoreBackup']
        with tarfile.open(rescue['archive']) as tar:
            self.assertEqual(tar.extractfile('config/configuration.yaml').read(), b'new config\n')
        self.assertFalse(any(args[:2] == ['docker', 'start'] for args in result.docker.calls))

    def test_update_failure_keeps_checkpoint_backup_id_and_archive(self):
        result = self.execute('update', docker=DockerSimulation(self.root, fail_up=True))
        self.assertIsInstance(result.error, RuntimeError)
        checkpoint = next(record for record in result.records if record.get('checkpoint') == 'backup_complete')
        failed = next(record for record in result.records if record.get('deployment') == 'failed')
        self.assertEqual(failed['backup']['backupId'], checkpoint['backup']['backupId'])
        self.assertTrue(pathlib.Path(failed['backup']['archive']).is_file())
        self.assertTrue((self.dest / (failed['backup']['backupId'] + '.json')).is_file())
        self.assertIn('rollback', failed['next'])
        self.assertFalse(any(args[:2] == ['docker', 'start'] for args in result.docker.calls))

    def test_rollback_start_failure_preserves_previous_contents_and_never_starts_partial_config(self):
        backup = self.backup()
        (self.root / 'configuration.yaml').write_bytes(b'current config\n')
        result = self.execute('rollback', backup['backupId'], docker=DockerSimulation(self.root, fail_up=True))
        self.assertIsInstance(result.error, RuntimeError)
        self.assertEqual(result.docker.start_content, ['original config\n'])
        failure = next(record for record in result.records if record.get('restore') == 'failed')
        self.assertEqual((pathlib.Path(failure['retained']) / 'configuration.yaml').read_bytes(), b'current config\n')
        self.assertTrue(pathlib.Path(failure['stage']).is_dir())
        self.assertFalse(any(args[:2] == ['docker', 'start'] for args in result.docker.calls))

    def test_rollback_supports_missing_old_container(self):
        backup = self.backup()
        (self.root / 'configuration.yaml').write_text('broken deployment config\n')
        result = self.execute('rollback', backup['backupId'], docker=DockerSimulation(self.root, missing=True))
        self.assertIsNone(result.error)
        self.assertEqual(result.docker.start_content, ['original config\n'])
        self.assertIsNone(result.records[-1]['preRestoreBackup'])
        self.assertFalse(any(args[:2] in (['docker', 'stop'], ['docker', 'start']) for args in result.docker.calls))

    def test_unsafe_archive_member_rejected_without_modifying_current_config(self):
        backup = self.backup()
        archive = pathlib.Path(backup['archive'])
        with tarfile.open(archive, 'w:gz') as tar:
            member = tarfile.TarInfo('config/../../escape')
            member.size = 3
            tar.addfile(member, io.BytesIO(b'bad'))
        metadata_path = self.dest / (backup['backupId'] + '.json')
        metadata = json.loads(metadata_path.read_text())
        metadata['sha256'] = hashlib.sha256(archive.read_bytes()).hexdigest()
        metadata_path.write_text(json.dumps(metadata))
        result = self.execute('restore', backup['backupId'])
        self.assertIsInstance(result.error, RuntimeError)
        self.assertIn('Unsafe archive member', str(result.error))
        self.assertEqual((self.root / 'configuration.yaml').read_text(), 'original config\n')
        self.assertFalse((self.base / 'escape').exists())
        self.assertFalse(any(args[:2] == ['docker', 'stop'] for args in result.docker.calls))


if __name__ == '__main__':
    unittest.main(verbosity=2)
