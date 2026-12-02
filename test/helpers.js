'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const docker = require('../src/docker');

// A job environment with fake GitHub values (RFC 2606 names only).
function jobEnv(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-action-'));
  const files = {
    GITHUB_OUTPUT: path.join(dir, 'output'),
    GITHUB_STATE: path.join(dir, 'state'),
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
  };
  for (const f of Object.values(files)) fs.writeFileSync(f, '');
  fs.mkdirSync(path.join(dir, 'temp'));
  return Object.assign(
    {
      GITHUB_REPOSITORY_ID: '123456',
      GITHUB_RUN_ID: '9912',
      GITHUB_RUN_ATTEMPT: '1',
      RUNNER_NAME: 'GitHub Actions 1000000001',
      GITHUB_JOB: 'build',
      GITHUB_REPOSITORY: 'example-org/example-repo',
      GITHUB_WORKFLOW_REF: 'example-org/example-repo/.github/workflows/ci.yml@refs/heads/main',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: '89abcdef0123456789abcdef0123456789abcdef',
      GITHUB_ACTOR_ID: '1001',
      RUNNER_ENVIRONMENT: 'github-hosted',
      RUNNER_OS: 'Linux',
      RUNNER_ARCH: 'X64',
      RUNNER_TEMP: path.join(dir, 'temp'),
      'INPUT_ACCOUNT-ID': 'test-account-0001',
      'INPUT_ACCESS-KEY': 'test-key-0001',
      'INPUT_API-URL': 'api-test.armosec.io',
    },
    files,
    extra || {},
  );
}

function readKv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

// Turns the main step's saved state into the STATE_* variables of the post step.
function postEnv(env) {
  const state = readKv(env.GITHUB_STATE);
  const next = Object.assign({}, env);
  for (const [k, v] of Object.entries(state)) next[`STATE_${k}`] = v;
  return next;
}

// A fake fetch: service discovery, then the receiver answers with `statuses` in order.
function fakeFetch(statuses) {
  const calls = [];
  const queue = (statuses || [200]).slice();
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('/api/v1/servicediscovery')) {
      return { ok: true, status: 200, json: async () => ({ response: { 'event-receiver-http': 'https://report-test.armosec.io/' } }) };
    }
    const s = queue.length > 1 ? queue.shift() : queue[0];
    if (s === 'throw') throw new Error('network down');
    return { ok: s >= 200 && s < 300, status: s };
  };
  fn.calls = calls;
  fn.posts = () => calls.filter((c) => c.opts && c.opts.method === 'POST').map((c) => ({ url: c.url, headers: c.opts.headers, body: JSON.parse(c.opts.body) }));
  return fn;
}

const json = (status, obj) => ({ status, body: Buffer.from(JSON.stringify(obj)) });

// A tar with the given files { name: content }.
function tarOf(files, extra) {
  const parts = [];
  for (const [name, content] of Object.entries(files)) {
    parts.push(docker.tarOneFile(name, content, name === 'host-agent' ? 0o755 : 0o644).subarray(0, -1024));
  }
  for (const e of extra || []) parts.push(e);
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

const PKG_FILES = { 'host-agent': 'agent-binary', 'config.json': '{}', 'ig-config.yaml': 'a: 1\n' };

// Writes a .tar.zst (or .tar.gz) package and returns its path.
function makePackage(format, files, extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
  const tar = tarOf(files || PKG_FILES, extra);
  const data = format === 'gz' ? zlib.gzipSync(tar) : zlib.zstdCompressSync(tar);
  const p = path.join(dir, `pkg.tar.${format === 'gz' ? 'gz' : 'zst'}`);
  fs.writeFileSync(p, data);
  return p;
}

// What the host units write into the work folder.
function hostWrites(workDir, { active = true, restarts = 0, exitStatus = 0, ready = 'log', status } = {}) {
  fs.mkdirSync(workDir, { recursive: true });
  // Boot 100 s ago; the current agent process started 40 s after boot;
  // NowMs = 2026-12-02T10:00:00Z, so the last restart was at 09:59:00Z.
  fs.writeFileSync(path.join(workDir, 'unit.state'), `ActiveState=${active ? 'active' : 'failed'}\nSubState=${active ? 'running' : 'failed'}\nNRestarts=${restarts}\nMainPID=4242\nExecMainStatus=${exitStatus}\nExecMainStartTimestampMonotonic=40000000\nUptimeUs=100000000\nNowMs=${Date.parse('2026-12-02T10:00:00Z')}\n`);
  if (ready === 'log') fs.writeFileSync(path.join(workDir, 'log-ready'), '');
  if (status) fs.writeFileSync(path.join(workDir, 'status.json'), JSON.stringify(status));
}

// A fake sudo: `sudo -n true` answers opts.sudo; `sudo -n /bin/sh <script>`
// calls opts.onScript(scriptPath) to play the host.
function fakeExec(opts) {
  const o = opts || {};
  const calls = [];
  const run = (cmd, args) => {
    calls.push({ cmd, args });
    if (o.sudo === false) return { status: 1, stdout: '', stderr: 'sudo: a password is required' };
    if (args[1] === '/bin/sh' && o.onScript) {
      const r = o.onScript(args[2], fs.readFileSync(args[2], 'utf8'));
      if (r === false) return { status: 1, stdout: '', stderr: 'systemd-run: failed' };
      if (typeof r === 'number') return { status: r, stdout: '', stderr: `exit ${r}` };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  run.calls = calls;
  return run;
}

// A fake Docker Engine API for the launcher. `routes` maps "METHOD /path-prefix"
// to a response, a function (path, opts, calls) => response, or 'throw'.
function fakeEngine(routes, onLaunch) {
  const calls = [];
  const table = Object.assign({
    'GET /containers/': json(404, { message: 'no such container' }),
    'POST /containers/create': json(201, { Id: 'launch123' }),
    'POST /containers/armo-sensor-launch/start': { status: 204, body: Buffer.alloc(0) },
    'POST /containers/armo-sensor-launch/wait': (p, opts, all) => {
      const create = all.filter((c) => c.path.startsWith('/containers/create')).at(-1);
      const ok = onLaunch ? onLaunch(create.opts.json) : true;
      return json(200, { StatusCode: typeof ok === 'number' ? ok : ok === false ? 1 : 0 });
    },
    'GET /containers/armo-sensor-launch/logs': { status: 200, body: Buffer.from('nsenter: failed') },
    'DELETE /containers/': { status: 204, body: Buffer.alloc(0) },
  }, routes || {});
  const keys = Object.keys(table).sort((a, b) => b.length - a.length);
  return {
    calls,
    request: async (method, p, opts) => {
      calls.push({ method, path: p, opts: opts || {} });
      const key = keys.find((k) => {
        const [m, prefix] = k.split(' ');
        return m === method && p.startsWith(prefix);
      });
      const r = key ? table[key] : { status: 404, body: Buffer.alloc(0) };
      if (r === 'throw') throw Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' });
      return typeof r === 'function' ? r(p, opts, calls) : r;
    },
  };
}

// The job container as the Docker API shows it: RUNNER_TEMP mounted from the host.
function selfInspect(env, image) {
  return json(200, {
    Config: { Image: image || 'ubuntu:24.04' },
    Mounts: [
      { Source: '/home/runner/work', Destination: path.dirname(env.RUNNER_TEMP) },
      { Source: '/home/runner/work/_temp', Destination: env.RUNNER_TEMP },
    ],
  });
}

module.exports = { jobEnv, readKv, postEnv, fakeFetch, json, tarOf, makePackage, PKG_FILES, hostWrites, fakeExec, fakeEngine, selfInspect };
