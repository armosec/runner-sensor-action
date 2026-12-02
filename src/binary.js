'use strict';
// The sudo binary delivery for plain jobs (action design, section 3; plan
// 23.12). The package is a tar.gz with `host-agent`, `config.json` and
// `ig-config.yaml`, pinned by checksum per CPU type in sensor-artifact.json.
// No value goes on a command line: the key and the agent's environment go
// into root-only files through stdin. Every call has a time limit and never
// throws.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RUN_DIR = '/run/armo/runner-sensor';
const STATUS_FILE = `${RUN_DIR}/status.json`;
const PID_FILE = `${RUN_DIR}/agent.pid`;
const LOG_FILE = `${RUN_DIR}/agent.log`; // root-only (0600)
const KEY_DIR = '/run/armo-key';
const KEY_FILE = `${KEY_DIR}/access-key`;
const ENV_FILE = `${KEY_DIR}/agent.env`;
const BIN = '/usr/sbin/host-agent';
const CONFIG_DIR = '/etc/host-agent';
const QUEUE_DIR = '/var/lib/host-agent';
const ABSENT = Object.freeze({ absent: true });
const DEFAULT_READY_PATTERN = 'started open tracing';

function defaultExec(cmd, args, opts) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    input: opts && opts.input,
    timeout: (opts && opts.timeoutMs) || 15000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', timedOut: Boolean(r.error && r.error.code === 'ETIMEDOUT') };
}

function firstLine(s) {
  return String(s || '').trim().split('\n')[0].slice(0, 200);
}

// The pinned binary for this CPU type, from the action's versions file, or a
// test archive. Returns { archive } | { url, sha256 } | undefined.
function artifactFor(arch, versions, testArchive) {
  if (testArchive) return { archive: testArchive };
  const b = versions && versions.binary && versions.binary[arch];
  if (b && b.url && /^[0-9a-f]{64}$/.test(b.sha256 || '')) return { url: b.url, sha256: b.sha256 };
  return undefined;
}

function readVersions(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return {};
  }
}

function sudoOk(exec) {
  const r = (exec || defaultExec)('sudo', ['-n', 'true'], { timeoutMs: 5000 });
  return r.status === 0;
}

// Downloads the package over https and checks its checksum.
// Returns { ok, file } or { ok: false, reason, detail }.
async function download(artifact, dir, fetchImpl, timeoutMs) {
  const fail = (detail) => ({ ok: false, reason: 'binary-download-failed', detail });
  if (artifact.archive) return { ok: true, file: artifact.archive };
  if (!/^https:\/\//i.test(artifact.url)) return fail('the binary URL is not https');
  try {
    const res = await fetchImpl(artifact.url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return fail(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const sum = crypto.createHash('sha256').update(buf).digest('hex');
    if (sum !== artifact.sha256) return fail('checksum mismatch');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'sensor.tar.gz');
    fs.writeFileSync(file, buf);
    return { ok: true, file, sha256: sum };
  } catch (err) {
    return fail(err && err.name === 'TimeoutError' ? 'timeout' : (err && err.cause && err.cause.code) || 'download error');
  }
}

// A root-only file written through stdin, so the content is never an argument.
function writeRootFile(exec, file, content, mode) {
  return exec('sudo', ['-n', 'sh', '-c', 'umask 077 && mkdir -p "$(dirname "$1")" && cat > "$1" && chmod "$2" "$1"', 'sh', file, mode], {
    input: content,
    timeoutMs: 10000,
  });
}

function shellQuote(v) {
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
}

function envFile(env) {
  return Object.entries(env)
    .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && v !== undefined && v !== '')
    .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
    .join('\n') + '\n';
}

// Unpacks and installs the package, writes the key and env files, starts the
// agent detached (setsid, so the runner cleanup does not kill it).
// Returns { ok, pid } or { ok: false, reason, detail }.
function start({ file, env, accessKey, workDir }, exec) {
  const run = exec || defaultExec;
  const fail = (reason, detail) => ({ ok: false, reason, detail });
  const dir = path.join(workDir, 'sensor-bin');
  fs.mkdirSync(dir, { recursive: true });
  let r = run('tar', ['-xzf', file, '-C', dir], { timeoutMs: 60000 });
  if (r.status !== 0) return fail('binary-download-failed', `unpack: ${firstLine(r.stderr)}`);
  for (const f of ['host-agent', 'config.json', 'ig-config.yaml']) {
    if (!fs.existsSync(path.join(dir, f))) return fail('binary-download-failed', `the package has no ${f}`);
  }
  const steps = [
    ['install', '-D', '-m', '0755', path.join(dir, 'host-agent'), BIN],
    ['install', '-D', '-m', '0644', path.join(dir, 'config.json'), `${CONFIG_DIR}/config.json`],
    ['install', '-D', '-m', '0644', path.join(dir, 'ig-config.yaml'), '/root/.ig/config.yaml'],
    ['install', '-d', '-m', '0755', RUN_DIR, `${QUEUE_DIR}/profiles`],
    ['install', '-d', '-m', '0700', KEY_DIR],
  ];
  for (const s of steps) {
    r = run('sudo', ['-n', ...s], { timeoutMs: 15000 });
    if (r.status !== 0) return fail('unknown', `${s[0]} ${s[s.length - 1]}: ${firstLine(r.stderr)}`);
  }
  r = writeRootFile(run, KEY_FILE, accessKey, '0400');
  if (r.status !== 0) return fail('unknown', `key file: ${firstLine(r.stderr)}`);
  const agentEnv = Object.assign({ CONFIG_DIR, QUEUE_DIR }, env);
  r = writeRootFile(run, ENV_FILE, envFile(agentEnv), '0400');
  if (r.status !== 0) return fail('unknown', `env file: ${firstLine(r.stderr)}`);
  // sudo resets the environment; the agent gets only the env file. The shell
  // writes its PID (world-readable, so the steps can read it), then becomes
  // the agent (exec), so the PID is the agent's. The log is root-only.
  const script = `set -a; . ${ENV_FILE}; set +a; umask 022; echo $$ > ${PID_FILE}; umask 077; exec ${BIN} >> ${LOG_FILE} 2>&1 < /dev/null`;
  r = run('sudo', ['-n', 'setsid', '-f', 'sh', '-c', script], { timeoutMs: 15000 });
  if (r.status !== 0) return fail('unknown', `start: ${firstLine(r.stderr)}`);
  return { ok: true };
}

// The agent's PID from the PID file, or undefined.
function readPid(fsx) {
  try {
    const n = Number(String((fsx || fs).readFileSync(PID_FILE, 'utf8')).trim());
    return Number.isSafeInteger(n) && n > 1 ? n : undefined;
  } catch (err) {
    return undefined;
  }
}

function alive(pid, fsx) {
  return Boolean(pid) && (fsx || fs).existsSync(`/proc/${pid}`);
}

function readStatus(fsx) {
  try {
    return JSON.parse((fsx || fs).readFileSync(STATUS_FILE, 'utf8'));
  } catch (err) {
    return err && err.code === 'ENOENT' ? ABSENT : undefined;
  }
}

function logContains(pattern, exec) {
  const r = (exec || defaultExec)('sudo', ['-n', 'grep', '-qF', pattern, LOG_FILE], { timeoutMs: 5000 });
  return r.status === 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Same contract as sensor.waitReady, for the binary.
async function waitReady({ deadlineAt, pattern, pollMs }, exec, fsx, nowFn) {
  const now = nowFn || Date.now;
  const start = now();
  const poll = pollMs || 1000;
  for (;;) {
    const pid = readPid(fsx);
    if (pid && !alive(pid, fsx)) return { ready: false, reason: 'sensor-exited', waitedMs: now() - start };
    if (pid) {
      const status = readStatus(fsx);
      if (status && status.state === 'ready') return { ready: true, waitedMs: now() - start, status };
      if (status && status.state === 'error') {
        return { ready: false, reason: status.error === 'probes-failed' ? 'probes-failed' : 'unknown', waitedMs: now() - start };
      }
      if (status === ABSENT && logContains(pattern || DEFAULT_READY_PATTERN, exec)) return { ready: true, waitedMs: now() - start };
    }
    if (now() >= deadlineAt) return { ready: false, reason: 'start-timeout', waitedMs: now() - start };
    await sleep(Math.min(poll, Math.max(0, deadlineAt - now())));
  }
}

// SIGUSR1 = job end; waits up to waitMs for the agent to exit.
async function jobEnd(pid, waitMs, exec, fsx, nowFn) {
  const now = nowFn || Date.now;
  const start = now();
  const r = (exec || defaultExec)('sudo', ['-n', 'kill', '-USR1', String(pid)], { timeoutMs: Math.min(5000, waitMs) });
  if (r.status !== 0) {
    if (!alive(pid, fsx)) return { signalled: true, exited: true, waitedMs: now() - start };
    return { signalled: false, exited: false, waitedMs: now() - start, detail: firstLine(r.stderr) || 'kill failed' };
  }
  while (now() - start < waitMs) {
    if (!alive(pid, fsx)) return { signalled: true, exited: true, waitedMs: now() - start };
    await sleep(100);
  }
  return { signalled: true, exited: !alive(pid, fsx), waitedMs: now() - start };
}

// Deletes the key and env files (design D8).
function cleanup(exec) {
  const r = (exec || defaultExec)('sudo', ['-n', 'rm', '-rf', KEY_DIR], { timeoutMs: 5000 });
  return { key: r.status === 0 };
}

module.exports = {
  ABSENT,
  KEY_FILE,
  STATUS_FILE,
  PID_FILE,
  artifactFor,
  readVersions,
  sudoOk,
  download,
  envFile,
  start,
  readPid,
  alive,
  readStatus,
  waitReady,
  jobEnd,
  cleanup,
};
