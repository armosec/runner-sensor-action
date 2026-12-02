'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

// A fake Docker Engine API. `routes` maps "METHOD /path-prefix" to a response
// ({ status, body }), a function (path, opts, calls) => response, or 'throw'.
// The longest matching prefix wins.
function fakeEngine(routes) {
  const calls = [];
  const table = Object.assign({
    'GET /_ping': { status: 200, body: Buffer.from('OK') },
    'POST /images/load': { status: 200, body: Buffer.from('{"stream":"Loaded image: host-agent:test\\n"}\n') },
    'POST /images/create': { status: 200, body: Buffer.from('{"status":"Downloaded"}\n') },
    'GET /images/': json(200, { Id: 'sha256:' + '1'.repeat(64) }),
    'POST /containers/create': json(201, { Id: 'abcdef1234567890abcdef' }),
    'PUT /containers/': { status: 200, body: Buffer.alloc(0) },
    'POST /containers/abcdef1234567890abcdef/start': { status: 204, body: Buffer.alloc(0) },
    'GET /containers/armo-sensor/json': json(200, { State: { Running: true, ExitCode: 0 } }),
    'GET /containers/armo-sensor/archive': { status: 404, body: Buffer.alloc(0) },
    'GET /containers/armo-sensor/logs': { status: 200, body: Buffer.from('starting\nstarted open tracing\n') },
    'POST /containers/armo-sensor/kill': { status: 204, body: Buffer.alloc(0) },
    'POST /containers/armo-sensor/wait': json(200, { StatusCode: 0 }),
    'DELETE /containers/': { status: 204, body: Buffer.alloc(0) },
    'DELETE /volumes/': { status: 204, body: Buffer.alloc(0) },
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

// A status file as the archive API returns it.
function statusArchive(obj) {
  return { status: 200, body: docker.tarOneFile('status.json', JSON.stringify(obj), 0o644) };
}

// A fake child-process runner for the binary path. `tar` creates the package
// files in the target folder; `grep` answers opts.grep (default 0, found).
function fakeExec(opts) {
  const o = opts || {};
  const calls = [];
  const run = (cmd, args, options) => {
    calls.push({ cmd, args, input: options && options.input });
    if (cmd === 'tar') {
      const dir = args[args.indexOf('-C') + 1];
      for (const f of o.tarFiles || ['host-agent', 'config.json', 'ig-config.yaml']) fs.writeFileSync(path.join(dir, f), 'x');
      for (const f of o.tarLinks || []) {
        fs.rmSync(path.join(dir, f), { force: true });
        fs.symlinkSync('/etc/hostname', path.join(dir, f));
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args.includes('grep')) return { status: o.grep === undefined ? 0 : o.grep, stdout: '', stderr: '' };
    if (args.includes('kill') && o.onKill) o.onKill();
    if (o.sudo === false) return { status: 1, stdout: '', stderr: 'a password is required' };
    return { status: 0, stdout: '', stderr: '' };
  };
  run.calls = calls;
  return run;
}

// A fake file reader for /run/armo/runner-sensor and /proc.
function fakeFs(opts) {
  const state = Object.assign({ pid: 4242, alive: true, status: undefined, comm: 'host-agent' }, opts || {});
  return {
    state,
    readFileSync: (p) => {
      if (p === `/proc/${state.pid}/comm`) return `${state.comm}\n`;
      if (p.endsWith('agent.pid')) {
        if (!state.pid) throw Object.assign(new Error('no pid'), { code: 'ENOENT' });
        return `${state.pid}\n`;
      }
      if (p.endsWith('status.json')) {
        if (!state.status) throw Object.assign(new Error('no status'), { code: 'ENOENT' });
        return JSON.stringify(state.status);
      }
      throw Object.assign(new Error('unexpected read'), { code: 'ENOENT' });
    },
    existsSync: (p) => p === `/proc/${state.pid}` && state.alive,
  };
}

module.exports = { jobEnv, readKv, postEnv, fakeFetch, fakeEngine, statusArchive, json, fakeExec, fakeFs };
