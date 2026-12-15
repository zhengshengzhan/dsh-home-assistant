import { createHash, timingSafeEqual } from 'node:crypto';
import { Client } from 'ssh2';

export function validatePasswordConfig(config) {
  if (!config || !/^[A-Za-z0-9:][A-Za-z0-9_.:-]*$/.test(config.host || '') || !/^[A-Za-z_][A-Za-z0-9_.-]*\$?$/.test(config.user || '')) throw new TypeError('Invalid SSH host or user');
  if (!Number.isInteger(config.port ?? 22) || (config.port ?? 22) < 1 || (config.port ?? 22) > 65535) throw new TypeError('Invalid SSH port');
  if (typeof config.password !== 'string' || !config.password) throw new TypeError('SSH password credential is missing');
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(config.hostFingerprint || '')) throw new TypeError('Configure the verified SSH SHA256 host fingerprint before password login');
}

export async function runPasswordSsh(config, options = {}, dependencies = {}) {
  validatePasswordConfig(config);
  const { script, timeoutMs = 30000, maxOutputBytes = 1048576, signal } = options;
  if (typeof script !== 'string' || !script || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647 || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 67108864) throw new TypeError('Invalid SSH script or execution bounds');
  signal?.throwIfAborted();
  const connection = dependencies.clientFactory ? dependencies.clientFactory() : new Client();
  return new Promise((resolve, reject) => {
    let settled = false, timer, channel, outputBytes = 0;
    const out = [], err = [];
    const clean = text => String(text).split(config.password).join('[REDACTED]');
    const snapshot = () => ({ stdout: clean(Buffer.concat(out).toString('utf8')), stderr: clean(Buffer.concat(err).toString('utf8')), outputBytes, truncated: false });
    const finish = (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      try { channel?.destroy(); connection.destroy(); } catch {}
      if (error) reject(Object.assign(new Error(clean(error.message)), { code: error.code, ...snapshot() })); else resolve(result);
    };
    const fail = (code, message) => finish(Object.assign(new Error(message), { code }));
    const abort = () => fail('SSH_ABORTED', 'SSH request aborted; remote status may be unknown');
    const capture = (target, chunk) => {
      if (settled) return;
      const data = Buffer.from(chunk); const remaining = maxOutputBytes - outputBytes;
      if (remaining > 0) { target.push(data.subarray(0, remaining)); outputBytes += Math.min(data.length, remaining); }
      if (data.length > remaining) fail('SSH_OUTPUT_LIMIT', 'SSH output limit exceeded; remote status may be unknown');
    };
    timer = setTimeout(() => fail('SSH_TIMEOUT', 'SSH timeout; remote status may be unknown'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    connection.on('error', error => finish(error));
    connection.on('close', () => { if (!settled) fail('SSH_CLOSED', 'SSH connection closed before command completion'); });
    connection.on('ready', () => {
      connection.exec('sh -s', { pty: false }, (error, stream) => {
        if (settled) { stream?.destroy(); return; }
        if (error) return finish(error);
        channel = stream;
        stream.on('data', chunk => capture(out, chunk));
        stream.stderr.on('data', chunk => capture(err, chunk));
        stream.on('error', error => finish(error));
        stream.on('close', (code, exitSignal) => {
          if (code === 0 && !exitSignal) finish(null, { ...snapshot(), exitCode: 0, signal: null });
          else fail('SSH_EXIT_NONZERO', `SSH command failed (exit ${code ?? 'unknown'}, signal ${exitSignal || 'none'})`);
        });
        stream.end(script);
      });
    });
    try {
      connection.connect({ host: config.host, port: config.port ?? 22, username: config.user, password: config.password,
        readyTimeout: Math.min(timeoutMs, 30000), tryKeyboard: false,
        algorithms: { serverHostKey: ['ssh-ed25519'] },
        hostVerifier: key => {
          const actual = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
          const expected = config.hostFingerprint;
          return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
        },
      });
    } catch (error) { finish(error); }
  });
}
