'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
      'INPUT_API-URL': 'api.example.com',
      'INPUT_END-GRACE-SECONDS': '0',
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
      return { ok: true, status: 200, json: async () => ({ response: { 'event-receiver-http': 'https://report.example.com/' } }) };
    }
    const s = queue.length > 1 ? queue.shift() : queue[0];
    if (s === 'throw') throw new Error('network down');
    return { ok: s >= 200 && s < 300, status: s };
  };
  fn.calls = calls;
  fn.posts = () => calls.filter((c) => c.opts && c.opts.method === 'POST').map((c) => ({ url: c.url, headers: c.opts.headers, body: JSON.parse(c.opts.body) }));
  return fn;
}

// A fake docker. `script` maps the first argument (or "image inspect") to a result.
function fakeDocker(script) {
  const calls = [];
  const run = (args, opts) => {
    calls.push({ args, env: opts && opts.env });
    const key = args[0] === 'image' ? 'image inspect' : args[0];
    const r = typeof script[key] === 'function' ? script[key](args, calls) : script[key];
    return Object.assign({ status: 0, stdout: '', stderr: '' }, r || {});
  };
  run.calls = calls;
  return run;
}

function healthyDocker(overrides) {
  return fakeDocker(Object.assign({
    version: { stdout: '28.0.4\n' },
    load: { stdout: 'Loaded image: host-agent:test\n' },
    pull: { stdout: 'ok\n' },
    'image inspect': { stdout: 'sha256:1111111111111111111111111111111111111111111111111111111111111111\n' },
    run: { stdout: 'abcdef1234567890\n' },
    inspect: { stdout: '{"Running":true,"ExitCode":0,"StartedAt":"2026-12-01T10:00:00Z"}|0\n' },
    logs: { stdout: 'starting\nstarted open tracing\n' },
  }, overrides || {}));
}

module.exports = { jobEnv, readKv, postEnv, fakeFetch, fakeDocker, healthyDocker };
