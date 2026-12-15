import { spawn as nodeSpawn } from 'node:child_process';
import { isAbsolute, win32 } from 'node:path';

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_OUTPUT_LIMIT = 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;

function invalid(message) {
  throw new TypeError(message);
}

function localFile(value, name) {
  if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value) ||
      (!isAbsolute(value) && !win32.isAbsolute(value))) {
    invalid(`${name} must be an absolute local file path without NUL or newlines`);
  }
  return value;
}

/** Validate external connection settings. No settings can relax host key verification. */
export function validateSshConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) invalid('SSH config must be an object');
  if (typeof config.host !== 'string' || !/^[A-Za-z0-9:][A-Za-z0-9_.:-]*$/.test(config.host)) {
    invalid('host must be a hostname, IPv4 address, or unbracketed IPv6 address');
  }
  if (typeof config.user !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.-]*\$?$/.test(config.user)) {
    invalid('user must be an SSH account name');
  }
  const port = config.port ?? 22;
  if (!Number.isInteger(port) || port < 1 || port > 65535) invalid('port must be an integer from 1 to 65535');
  return {
    host: config.host,
    port,
    user: config.user,
    identityFile: localFile(config.identityFile, 'identityFile'),
    knownHostsFile: localFile(config.knownHostsFile, 'knownHostsFile'),
  };
}

function transportError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function boundedText(chunks) {
  const bytes = Buffer.concat(chunks);
  const decoded = bytes.toString('utf8');
  // An incomplete/invalid UTF-8 byte becomes a three-byte replacement character.
  // Trim that expansion so the returned strings also obey the raw-byte budget.
  if (Buffer.byteLength(decoded, 'utf8') <= bytes.length) return decoded;
  let used = 0;
  let result = '';
  for (const character of decoded) {
    used += Buffer.byteLength(character, 'utf8');
    if (used > bytes.length) break;
    result += character;
  }
  return result;
}

/**
 * Execute a UTF-8 script through ssh stdin and remote `sh -s` (never a local shell).
 * Resolves {stdout, stderr, exitCode: 0, signal, outputBytes, truncated: false}.
 * Rejects with the same bounded output fields and a stable SSH_* error code.
 * The optional third argument accepts {spawn, setTimeout, clearTimeout} for tests.
 */
export async function runSsh(config, options = {}, dependencies = {}) {
  const validated = validateSshConfig(config);
  const { script, timeoutMs = DEFAULT_TIMEOUT, maxOutputBytes = DEFAULT_OUTPUT_LIMIT, signal } = options;
  if (typeof script !== 'string' || !script.length) invalid('script must be a nonempty string');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    invalid('timeoutMs must be an integer from 1 to 2147483647');
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 64 * 1024 * 1024) {
    invalid('maxOutputBytes must be an integer from 1 to 67108864');
  }
  if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    invalid('signal must be an AbortSignal');
  }
  if (signal?.aborted) throw transportError('SSH_ABORTED', 'SSH request aborted', { name: 'AbortError', stdout: '', stderr: '', outputBytes: 0, truncated: false, exitCode: null, signal: null });
  const spawn = dependencies.spawn ?? nodeSpawn;
  const startTimer = dependencies.setTimeout ?? setTimeout;
  const stopTimer = dependencies.clearTimeout ?? clearTimeout;
  // OpenSSH parses -o values as configuration text, so quote paths containing spaces.
  const quotedKnownHosts = `"${validated.knownHostsFile.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  const args = [
    '-F', 'none', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${quotedKnownHosts}`, '-o', 'GlobalKnownHostsFile=none',
    '-o', 'IdentitiesOnly=yes', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no',
    '-p', String(validated.port), '-l', validated.user, '-i', validated.identityFile,
    '--', validated.host, 'sh', '-s',
  ];

  return new Promise((resolve, reject) => {
    let child;
    let timer;
    let settled = false;
    let outputBytes = 0;
    let truncated = false;
    const stdout = [];
    const stderr = [];
    const snapshot = (exitCode = null, exitSignal = null) => ({
      stdout: boundedText(stdout),
      stderr: boundedText(stderr),
      outputBytes, truncated, exitCode, signal: exitSignal,
    });
    function finish(error, result) {
      if (settled) return;
      settled = true;
      if (timer !== undefined) stopTimer(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    }
    function terminate(code, message, extra = {}) {
      if (settled) return;
      // Settle before kill so a synchronous mock close cannot mask cancellation.
      finish(transportError(code, message, { ...snapshot(), ...extra }));
      try { child?.kill('SIGKILL'); } catch { /* Preserve the original failure. */ }
    }
    function abort() {
      terminate('SSH_ABORTED', 'SSH request aborted', { name: 'AbortError' });
    }
    function capture(target, chunk) {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxOutputBytes - outputBytes;
      if (remaining > 0) {
        const kept = bytes.subarray(0, remaining);
        target.push(Buffer.from(kept));
        outputBytes += kept.length;
      }
      if (bytes.length > remaining) {
        truncated = true;
        terminate('SSH_OUTPUT_LIMIT', `SSH output exceeded ${maxOutputBytes} bytes`);
      }
    }
    try {
      child = spawn('ssh', args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child.on('error', (cause) => terminate('SSH_SPAWN_FAILED', `Could not run ssh: ${cause.message}`, { cause }));
      child.on('close', (exitCode, exitSignal) => {
        const result = snapshot(exitCode, exitSignal);
        if (exitCode === 0) finish(null, result);
        else finish(transportError('SSH_EXIT_NONZERO', `SSH exited with ${exitCode === null ? `signal ${exitSignal}` : `code ${exitCode}`}`, result));
      });
      child.stdout.on('data', (chunk) => capture(stdout, chunk));
      child.stderr.on('data', (chunk) => capture(stderr, chunk));
      child.stdout.on('error', (cause) => terminate('SSH_STREAM_FAILED', cause.message, { cause }));
      child.stderr.on('error', (cause) => terminate('SSH_STREAM_FAILED', cause.message, { cause }));
      child.stdin.on('error', (cause) => terminate('SSH_STDIN_FAILED', `Could not send SSH script: ${cause.message}`, { cause }));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return abort();
      timer = startTimer(() => terminate('SSH_TIMEOUT', `SSH timed out after ${timeoutMs}ms`), timeoutMs);
      child.stdin.end(script);
    } catch (cause) {
      terminate('SSH_SPAWN_FAILED', `Could not run ssh: ${cause.message}`, { cause });
    }
  });
}

function validateRemotePath(root, path, writing = false) {
  if (typeof root !== 'string' || !root.startsWith('/') || root === '/' || /[\0\\\r\n]/.test(root) ||
      root.slice(1).split('/').some((part) => !part || part === '.' || part === '..')) {
    invalid('root must be a non-root absolute POSIX path with no empty, dot, or parent components');
  }
  if (typeof path !== 'string' || !path || /[\0\\]/.test(path) || path.startsWith('/') || /^[A-Za-z]:/.test(path) ||
      path.split('/').some((part) => !part || part === '.' || part === '..')) {
    invalid('path must be a relative POSIX file path with no empty, dot, or parent components');
  }
  if (writing && path.split('/')[0] === '.dsh-backups') invalid('backup files are read-only');
}

// Arguments are JSON -> base64. Neither file contents nor paths become shell/Python code.
function pythonScript(payload) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  return `python3 - <<'DSH_PY'\n${REMOTE_PYTHON}\nmain('${encoded}')\nDSH_PY\n`;
}

function maxBytesOption(value = 4 * 1024 * 1024) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 64 * 1024 * 1024) invalid('maxBytes must be an integer from 1 to 67108864');
  return value;
}

/** Read a UTF-8 file. JSON stdout: {path, hash, content}; a missing file has hash:'missing', content:null. */
export function buildReadFileScript({ root, path, maxBytes } = {}) {
  validateRemotePath(root, path);
  return pythonScript({ operation: 'read', root, path, maxBytes: maxBytesOption(maxBytes) });
}

/**
 * Compare SHA-256 (or 'missing'), back up an existing file, and replace atomically.
 * JSON stdout: {path, hash, backupPath}; backupPath is relative to root or null.
 * Restore by reading backupPath with buildReadFileScript and writing its content to
 * the original path with this helper and the ORIGINAL FILE'S current expectedHash.
 */
export function buildWriteFileScript({ root, path, content, expectedHash, maxBytes } = {}) {
  validateRemotePath(root, path, true);
  if (typeof content !== 'string') invalid('content must be a UTF-8 string');
  if (expectedHash !== 'missing' && (typeof expectedHash !== 'string' || !HASH.test(expectedHash))) {
    invalid("expectedHash must be a lowercase SHA-256 hash or 'missing'");
  }
  const limit = maxBytesOption(maxBytes);
  if (Buffer.byteLength(content, 'utf8') > limit) invalid('content exceeds maxBytes');
  return pythonScript({ operation: 'write', root, path, content, expectedHash, maxBytes: limit });
}

const REMOTE_PYTHON = String.raw`import os, sys, json, base64, hashlib, stat, uuid, fcntl

class FileError(Exception):
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)

def require(condition, message):
    if not condition:
        raise FileError('INVALID_PATH', message)

def directory(parent, name):
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)

def read_file(parent, name, limit):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    except FileNotFoundError:
        return None, None
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode), 'Target must be a regular file')
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise FileError('FILE_TOO_LARGE', 'File exceeds maxBytes')
        return data, info

def write_temp(parent, name, data, mode):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=parent)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fchmod(stream.fileno(), mode)
        os.fsync(stream.fileno())

def execute(args):
    root, path = args['root'], args['path']
    require(isinstance(root, str) and root.startswith('/') and root != '/' and not any(c in root for c in ['\x00', '\\', '\n', '\r']), 'Invalid root')
    root_parts = root[1:].split('/')
    require(all(p and p not in ('.', '..') for p in root_parts), 'Invalid root components')
    require(isinstance(path, str) and path and not path.startswith('/') and not (len(path) > 1 and path[0].isalpha() and path[1] == ':') and not any(c in path for c in ['\x00', '\\']), 'Invalid relative path')
    parts = path.split('/')
    require(all(p and p not in ('.', '..') for p in parts), 'Invalid path components')
    operation = args['operation']
    require(operation in ('read', 'write'), 'Invalid operation')
    limit = args['maxBytes']
    require(isinstance(limit, int) and 0 < limit <= 67108864, 'Invalid maxBytes')
    opened = []
    try:
        fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
        opened.append(fd)
        for component in root_parts:
            fd = directory(fd, component)
            opened.append(fd)
        root_fd = fd
        # Serializes compare+backup+replace across invocations without a lock-file symlink.
        if operation == 'write':
            require(parts[0] != '.dsh-backups', 'Backup files are read-only')
            fcntl.flock(root_fd, fcntl.LOCK_EX)
        for component in parts[:-1]:
            fd = directory(fd, component)
            opened.append(fd)
        parent_fd, name = fd, parts[-1]
        old, info = read_file(parent_fd, name, limit)
        old_hash = 'missing' if old is None else hashlib.sha256(old).hexdigest()
        if operation == 'read':
            return {'path': path, 'hash': old_hash, 'content': None if old is None else old.decode('utf-8')}
        expected = args.get('expectedHash')
        require(isinstance(expected, str) and (expected == 'missing' or (len(expected) == 64 and all(c in '0123456789abcdef' for c in expected))), 'Invalid expectedHash')
        if expected != old_hash:
            raise FileError('HASH_CONFLICT', 'File changed; expected ' + expected + ', found ' + old_hash)
        require(isinstance(args.get('content'), str), 'Invalid content')
        data = args['content'].encode('utf-8')
        if len(data) > limit:
            raise FileError('FILE_TOO_LARGE', 'New content exceeds maxBytes')
        backup_path = None
        if old is not None:
            try:
                os.mkdir('.dsh-backups', 0o700, dir_fd=root_fd)
            except FileExistsError:
                pass
            backup_fd = directory(root_fd, '.dsh-backups')
            opened.append(backup_fd)
            backup_name = uuid.uuid4().hex + '-' + old_hash + '.bak'
            write_temp(backup_fd, backup_name, old, 0o600)
            os.fsync(backup_fd)
            backup_path = '.dsh-backups/' + backup_name
        temporary = '.dsh-write-' + uuid.uuid4().hex
        try:
            # Preserve permission bits; a new config is owner-readable/writable only.
            write_temp(parent_fd, temporary, data, 0o600 if info is None else stat.S_IMODE(info.st_mode))
            if info is not None:
                temporary_fd = os.open(temporary, os.O_WRONLY | os.O_NOFOLLOW, dir_fd=parent_fd)
                try:
                    temporary_info = os.fstat(temporary_fd)
                    if (temporary_info.st_uid, temporary_info.st_gid) != (info.st_uid, info.st_gid):
                        os.fchown(temporary_fd, info.st_uid, info.st_gid)
                        os.fchmod(temporary_fd, stat.S_IMODE(info.st_mode))
                    os.fsync(temporary_fd)
                finally:
                    os.close(temporary_fd)
            # Catch non-cooperating writers that changed the target during backup.
            latest, _ = read_file(parent_fd, name, limit)
            latest_hash = 'missing' if latest is None else hashlib.sha256(latest).hexdigest()
            if latest_hash != old_hash:
                raise FileError('HASH_CONFLICT', 'File changed while preparing atomic replacement')
            os.replace(temporary, name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
            os.fsync(parent_fd)
        finally:
            try:
                os.unlink(temporary, dir_fd=parent_fd)
            except FileNotFoundError:
                pass
        return {'path': path, 'hash': hashlib.sha256(data).hexdigest(), 'backupPath': backup_path}
    finally:
        for fd in reversed(opened):
            os.close(fd)

def main(encoded):
    try:
        args = json.loads(base64.b64decode(encoded, validate=True).decode('utf-8'))
        print(json.dumps(execute(args), ensure_ascii=True))
    except Exception as error:
        print(json.dumps({'error': {'code': getattr(error, 'code', 'REMOTE_FILE_ERROR'), 'message': str(error)}}), file=sys.stderr)
        sys.exit(1)
`;
