import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateSshConfig, runSsh, buildReadFileScript, buildWriteFileScript } from '../ssh.js';

const config = {
  host: 'homeassistant.local', port: 2222, user: 'root',
  identityFile: '/home/test/keys/id_ed25519', knownHostsFile: '/home/test/SSH data/known_hosts',
};
const sha = (value) => createHash('sha256').update(value).digest('hex');

function fakeSsh() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kills = [];
  child.kill = (signal) => { child.kills.push(signal); return true; };
  const calls = [];
  let timerCallback;
  const cleared = [];
  return {
    child, calls, cleared,
    timeout: () => timerCallback(),
    dependencies: {
      spawn(...args) { calls.push(args); return child; },
      setTimeout(callback) { timerCallback = callback; return 37; },
      clearTimeout(timer) { cleared.push(timer); },
    },
  };
}

function decodeScript(script) {
  const match = script.match(/\nmain\('([A-Za-z0-9+/=]+)'\)\nDSH_PY\n$/);
  assert.ok(match, 'Script uses one base64 argument and a fixed quoted heredoc');
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
}

function pythonSource(script) {
  return script.slice(script.indexOf('\n') + 1, script.lastIndexOf('\nDSH_PY\n'));
}

test('validates external SSH config and ignores unsafe extra configuration', () => {
  assert.deepEqual(validateSshConfig({ ...config, strictHostKeyChecking: false }), config);
  assert.equal(validateSshConfig({ ...config, port: undefined }).port, 22);
  assert.equal(validateSshConfig({ ...config, host: '2001:db8::1' }).host, '2001:db8::1');
  for (const change of [
    { host: '-oProxyCommand=bad' }, { host: 'ok;bad' }, { host: 'user@host' }, { host: 'host\nbad' },
    { user: '-root' }, { user: 'root;bad' }, { port: '22' }, { port: 0 }, { port: 65536 },
    { identityFile: 'relative/key' }, { knownHostsFile: '/tmp/known\nhosts' },
  ]) assert.throws(() => validateSshConfig({ ...config, ...change }), TypeError);
  assert.throws(() => validateSshConfig(null), TypeError);
});

test('runs ssh without a local shell and sends the entire script only via stdin', async () => {
  const fake = fakeSsh();
  const script = 'printf "%s" "$(touch /never-executed-locally)"\n';
  const promise = runSsh(config, { script }, fake.dependencies);
  const [command, args, options] = fake.calls[0];
  assert.equal(command, 'ssh');
  assert.equal(options.shell, false);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('IdentitiesOnly=yes'));
  assert.ok(args.includes('UserKnownHostsFile="/home/test/SSH data/known_hosts"'));
  assert.deepEqual(args.slice(-4), ['--', config.host, 'sh', '-s']);
  assert.equal(args.includes(script), false);
  assert.equal(fake.child.stdin.read().toString(), script);
  fake.child.stdout.write('hello ');
  fake.child.stdout.write('世界');
  fake.child.stderr.write('warning');
  fake.child.emit('close', 0, null);
  const result = await promise;
  assert.equal(result.stdout, 'hello 世界');
  assert.equal(result.stderr, 'warning');
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputBytes, Buffer.byteLength('hello 世界warning'));
  assert.equal(result.truncated, false);
  assert.deepEqual(fake.cleared, [37]);
});

test('rejects nonzero exits with bounded captured output and exit code', async () => {
  const fake = fakeSsh();
  const promise = runSsh(config, { script: 'exit 17' }, fake.dependencies);
  fake.child.stdout.write('partial');
  fake.child.stderr.write('failed');
  fake.child.emit('close', 17, null);
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, 'SSH_EXIT_NONZERO');
    assert.equal(error.exitCode, 17);
    assert.equal(error.stdout, 'partial');
    assert.equal(error.stderr, 'failed');
    return true;
  });
});

test('bounds combined stdout and stderr rather than each stream independently', async () => {
  const fake = fakeSsh();
  const promise = runSsh(config, { script: 'anything', maxOutputBytes: 8 }, fake.dependencies);
  fake.child.stdout.write('12345');
  fake.child.stderr.write('67890');
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, 'SSH_OUTPUT_LIMIT');
    assert.equal(error.stdout, '12345');
    assert.equal(error.stderr, '678');
    assert.equal(error.outputBytes, 8);
    assert.equal(error.truncated, true);
    return true;
  });
  assert.deepEqual(fake.child.kills, ['SIGKILL']);
  fake.child.stdout.write('ignored');
  fake.child.emit('close', 0, null);
});

test('allows exactly the byte limit and counts UTF-8 bytes', async () => {
  const fake = fakeSsh();
  const promise = runSsh(config, { script: 'anything', maxOutputBytes: 6 }, fake.dependencies);
  fake.child.stdout.write('世界');
  fake.child.emit('close', 0, null);
  assert.equal((await promise).outputBytes, 6);
  assert.deepEqual(fake.child.kills, []);
});

test('truncated and invalid UTF-8 cannot expand returned output past the byte budget', async () => {
  for (const bytes of [Buffer.from('世'), Buffer.from([255, 255, 255])]) {
    const fake = fakeSsh();
    const promise = runSsh(config, { script: 'anything', maxOutputBytes: 2 }, fake.dependencies);
    fake.child.stdout.write(bytes);
    await assert.rejects(promise, (error) => {
      assert.equal(error.code, 'SSH_OUTPUT_LIMIT');
      assert.ok(Buffer.byteLength(error.stdout) + Buffer.byteLength(error.stderr) <= 2);
      return true;
    });
  }
});

test('timeout kills promptly and retains the output without waiting for close', async () => {
  const fake = fakeSsh();
  const promise = runSsh(config, { script: 'sleep 1000', timeoutMs: 1 }, fake.dependencies);
  fake.child.stdout.write('started');
  fake.timeout();
  await assert.rejects(promise, (error) => error.code === 'SSH_TIMEOUT' && error.stdout === 'started');
  assert.deepEqual(fake.child.kills, ['SIGKILL']);
});

test('abort kills promptly, and a pre-aborted request never spawns', async () => {
  const fake = fakeSsh();
  const controller = new AbortController();
  const promise = runSsh(config, { script: 'sleep 1000', signal: controller.signal }, fake.dependencies);
  controller.abort();
  await assert.rejects(promise, { code: 'SSH_ABORTED', name: 'AbortError' });
  assert.deepEqual(fake.child.kills, ['SIGKILL']);
  const before = fake.calls.length;
  await assert.rejects(runSsh(config, { script: 'anything', signal: controller.signal }, fake.dependencies), { code: 'SSH_ABORTED' });
  assert.equal(fake.calls.length, before);
});

test('spawn, stdin and output stream failures reject with bounded output', async () => {
  await assert.rejects(runSsh(config, { script: 'test' }, { spawn() { throw new Error('ENOENT'); } }), { code: 'SSH_SPAWN_FAILED' });
  for (const [target, code] of [['child', 'SSH_SPAWN_FAILED'], ['stdin', 'SSH_STDIN_FAILED'], ['stdout', 'SSH_STREAM_FAILED']]) {
    const fake = fakeSsh();
    const promise = runSsh(config, { script: 'test' }, fake.dependencies);
    fake.child.stderr.write('diagnostic');
    (target === 'child' ? fake.child : fake.child[target]).emit('error', new Error('test failure'));
    await assert.rejects(promise, (error) => error.code === code && error.stderr === 'diagnostic');
  }
});

test('invalid execution bounds and scripts do not spawn', async () => {
  for (const options of [
    { script: '' }, { script: 42 }, { script: 'x', timeoutMs: 0 }, { script: 'x', timeoutMs: Infinity },
    { script: 'x', maxOutputBytes: 0 }, { script: 'x', maxOutputBytes: 0.5 }, { script: 'x', maxOutputBytes: 67108865 },
    { script: 'x', signal: {} },
  ]) {
    const fake = fakeSsh();
    await assert.rejects(runSsh(config, options, fake.dependencies), TypeError);
    assert.equal(fake.calls.length, 0);
  }
});

test('file helpers require restricted root, relative paths, and explicit optimistic locks', () => {
  for (const root of ['/', 'config', '/config/', '/config/../etc', '/config//x', '/config\\x', '/config\0']) {
    assert.throws(() => buildReadFileScript({ root, path: 'configuration.yaml' }), TypeError);
  }
  for (const path of ['', '/etc/passwd', 'C:/Windows/file', 'C:relative', '../secret', 'a/../secret', './x', 'a//x', 'a/', 'a\\b', 'a\0b']) {
    assert.throws(() => buildReadFileScript({ root: '/config', path }), TypeError);
  }
  for (const expectedHash of [undefined, '', 'MISSING', 'a'.repeat(63), 'G'.repeat(64)]) {
    assert.throws(() => buildWriteFileScript({ root: '/config', path: 'configuration.yaml', content: '', expectedHash }), TypeError);
  }
  assert.throws(() => buildWriteFileScript({ root: '/config', path: '.dsh-backups/a', content: '', expectedHash: 'missing' }), /read-only/);
  assert.throws(() => buildWriteFileScript({ root: '/config', path: 'a', content: '世界', expectedHash: 'missing', maxBytes: 5 }), /maxBytes/);
});

test('file payloads use JSON/base64 and cannot interpolate shell or Python code', () => {
  const content = 'x: "\'\\\nDSH_PY\n$(touch /tmp/nope)\n"\n世界';
  const path = "folder/quote'\n$(nope).yaml";
  const script = buildWriteFileScript({ root: '/config', path, content, expectedHash: sha('old') });
  const payload = decodeScript(script);
  assert.equal(payload.path, path);
  assert.equal(payload.content, content);
  assert.equal(payload.expectedHash, sha('old'));
  assert.equal(script.includes(content), false);
  assert.equal(script.includes(path), false);
  const read = decodeScript(buildReadFileScript({ root: '/config', path: '.dsh-backups/a.bak' }));
  assert.equal(read.operation, 'read');
  assert.equal(read.maxBytes, 4194304);
});

// Remote runtime uses POSIX openat/O_NOFOLLOW/flock and is intentionally not emulated
// with Windows path rules. These integration tests run on Linux/macOS with Python 3.
const posix = process.platform !== 'win32';
function remote(script) {
  const processResult = spawnSync('python3', ['-c', pythonSource(script)], { encoding: 'utf8' });
  if (processResult.error) throw processResult.error;
  return { status: processResult.status, data: JSON.parse(processResult.status === 0 ? processResult.stdout : processResult.stderr) };
}

test('remote scripts read, atomically write, conflict, back up, and restore', { skip: !posix }, () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ssh-'));
  try {
    const read = (path) => remote(buildReadFileScript({ root, path }));
    const write = (content, expectedHash) => remote(buildWriteFileScript({ root, path: 'configuration.yaml', content, expectedHash }));
    assert.deepEqual(read('configuration.yaml').data, { path: 'configuration.yaml', hash: 'missing', content: null });
    const first = write('old\n', 'missing');
    assert.equal(first.status, 0);
    assert.equal(first.data.backupPath, null);
    assert.equal(first.data.hash, sha('old\n'));
    const conflict = write('bad', 'missing');
    assert.equal(conflict.status, 1);
    assert.equal(conflict.data.error.code, 'HASH_CONFLICT');
    assert.equal(readFileSync(join(root, 'configuration.yaml'), 'utf8'), 'old\n');
    const second = write('new\n世界', first.data.hash);
    assert.equal(second.status, 0);
    const backup = read(second.data.backupPath);
    assert.equal(backup.data.content, 'old\n');
    assert.equal(backup.data.hash, first.data.hash);
    const restored = write(backup.data.content, second.data.hash);
    assert.equal(restored.status, 0);
    assert.equal(read('configuration.yaml').data.content, 'old\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('remote scripts reject symlink roots, parents, targets and backup directories', { skip: !posix }, () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-ssh-symlink-'));
  const root = join(base, 'config');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret'), 'outside');
  try {
    symlinkSync(outside, join(root, 'link'));
    symlinkSync(join(outside, 'secret'), join(root, 'file'));
    symlinkSync(root, join(base, 'root-link'));
    for (const args of [
      { root, path: 'link/secret' }, { root, path: 'file' }, { root: join(base, 'root-link'), path: 'file' },
    ]) assert.equal(remote(buildReadFileScript(args)).status, 1);
    assert.equal(remote(buildWriteFileScript({ root, path: 'file', content: 'bad', expectedHash: sha('outside') })).status, 1);
    writeFileSync(join(root, 'configuration.yaml'), 'old');
    symlinkSync(outside, join(root, '.dsh-backups'));
    assert.equal(remote(buildWriteFileScript({ root, path: 'configuration.yaml', content: 'bad', expectedHash: sha('old') })).status, 1);
    assert.equal(readFileSync(join(root, 'configuration.yaml'), 'utf8'), 'old');
    assert.equal(readFileSync(join(outside, 'secret'), 'utf8'), 'outside');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('remote read and write enforce byte bounds and reject non-regular files', { skip: !posix }, () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ssh-bounds-'));
  try {
    writeFileSync(join(root, 'big'), '123456');
    assert.equal(remote(buildReadFileScript({ root, path: 'big', maxBytes: 5 })).data.error.code, 'FILE_TOO_LARGE');
    mkdirSync(join(root, 'directory'));
    assert.equal(remote(buildReadFileScript({ root, path: 'directory' })).status, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
