'use strict';
// The main and post steps end to end, with a fake Docker Engine API and a fake receiver.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { runMain, startTimeout } = require('../src/main');
const { runPost } = require('../src/post');
const { jobEnv, readKv, postEnv, fakeFetch, fakeEngine, statusArchive, json, fakeExec, fakeFs } = require('./helpers');

// No real sudo and no pinned package in the tests, whatever sensor-artifact.json holds.
const hostedVm = { facts: { platform: 'linux' }, dockerSocket: () => '/var/run/docker.sock', inContainer: () => false, randomHex: '0123456789abcdef', exec: fakeExec(), versions: {} };

function deps(env, fetchImpl, api, extra) {
  return Object.assign({ env, fetchImpl, api }, hostedVm, extra || {});
}

const archiveEnv = (extra) => jobEnv(Object.assign({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz', 'INPUT_CHECK-RUN-ID': '777' }, extra || {}));

test('happy path: launch, start through the Engine API, protected; post signals job end and reports running', async () => {
  const env = archiveEnv();
  const f = fakeFetch([200]);
  const api = fakeEngine();
  const r = await runMain(deps(env, f, api));
  assert.deepEqual(r, { launch: 'starting', started: true, ready: true });

  const e = f.posts()[0].body.entries[0];
  assert.deepEqual([e.type, e.reason], ['launch', 'starting']);
  assert.equal(e.unit.id, 'github:123456:9912:1:GitHub Actions 1000000001:0123456789abcdef');
  assert.equal(e.ci.github.checkRunId, 777);

  const create = api.calls.find((c) => c.path.startsWith('/containers/create'));
  const agentEnv = Object.fromEntries(create.opts.json.Env.map((s) => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]));
  assert.equal(agentEnv.ARMO_RUNNER_MODE, 'github-hosted');
  assert.equal(agentEnv.ARMO_UNIT_ID, e.unit.id);
  assert.deepEqual(JSON.parse(agentEnv.ARMO_CI), e.ci);
  assert.equal(agentEnv.ARMO_KEY_FILE, '/run/armo-key/access-key');
  assert.equal(agentEnv.ARMO_STARTUP_GRACE, '2s');
  assert.equal(agentEnv.ARMO_DELIVERY_MODE, 'image');
  assert.equal(agentEnv.API_URL, 'api-test.armosec.io');
  assert.equal(agentEnv.X_API_KEY, undefined);
  assert.ok(!create.opts.json.Env.join(' ').includes('test-key-0001'));
  for (const k of Object.keys(agentEnv)) assert.ok(!k.startsWith('INPUT_') && k !== 'ACTIONS_RUNTIME_TOKEN');

  const out = readKv(env.GITHUB_OUTPUT);
  assert.equal(out.status, 'protected');
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Protected from /);

  const postApi = fakeEngine();
  const p = await runPost({ env: postEnv(env), fetchImpl: f, api: postApi });
  assert.equal(p.sent, true);
  const paths = postApi.calls.map((c) => `${c.method} ${c.path}`);
  const kill = paths.indexOf('POST /containers/armo-sensor/kill?signal=SIGUSR1');
  const del = paths.findIndex((x) => x.startsWith('DELETE /volumes/armo-sensor-key'));
  assert.ok(kill >= 0 && del > kill, paths.join(', '));
  const rep = f.posts()[1].body.entries[0];
  assert.equal(rep.type, 'report');
  assert.equal(rep.sensor.state, 'running');
  assert.deepEqual(Object.keys(rep.ci.github), ['repositoryId', 'runId', 'attempt', 'runnerName', 'checkRunId']);
});

test('key-in-env (test builds only) adds X_API_KEY', async () => {
  const env = archiveEnv({ 'INPUT_KEY-IN-ENV': 'true' });
  const api = fakeEngine();
  await runMain(deps(env, fakeFetch([200]), api));
  const create = api.calls.find((c) => c.path.startsWith('/containers/create'));
  assert.ok(create.opts.json.Env.includes('X_API_KEY=test-key-0001'));
});

test('no Docker: launch is sent, never-started docker-missing, summary warning', async () => {
  const env = archiveEnv();
  const f = fakeFetch([200]);
  const r = await runMain(deps(env, f, fakeEngine({ 'GET /_ping': 'throw' })));
  assert.equal(r.reason, 'docker-missing');
  assert.deepEqual(readKv(env.GITHUB_OUTPUT).reason, 'docker-missing');
  await runPost({ env: postEnv(env), fetchImpl: f, api: fakeEngine({ 'GET /containers/armo-sensor/json': json(404, {}) }) });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'never-started', reason: 'docker-missing' });
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /did not start \(`docker-missing`\)/);
});

test('no socket at all on a plain VM: docker-missing without an API call', async () => {
  const env = archiveEnv();
  const r = await runMain(deps(env, fakeFetch([200]), undefined, { dockerSocket: () => '' }));
  assert.equal(r.reason, 'docker-missing');
});

test('delivery: image with no socket: docker-missing, no API call', async () => {
  const r = await runMain(deps(archiveEnv({ INPUT_DELIVERY: 'image' }), fakeFetch([200]), undefined, { dockerSocket: () => '' }));
  assert.equal(r.reason, 'docker-missing');
});

test('post: Docker does not answer: state unknown, never "sensor-exited"', async () => {
  const env = archiveEnv();
  const f = fakeFetch([200]);
  await runMain(deps(env, f, fakeEngine()));
  await runPost({ env: postEnv(env), fetchImpl: f, api: fakeEngine({ 'GET /containers/armo-sensor/json': 'throw' }) });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'exited', reason: 'unknown' });
});

test('the key never appears in the step output', async () => {
  const env = archiveEnv();
  const f = fakeFetch([200]);
  const written = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => { written.push(String(chunk)); return orig(chunk, ...rest); };
  try {
    await runMain(deps(env, f, fakeEngine()));
    await runPost({ env: postEnv(env), fetchImpl: f, api: fakeEngine() });
  } finally {
    process.stdout.write = orig;
  }
  const lines = written.join('').split('\n').filter((l) => !l.startsWith('::add-mask::'));
  assert.ok(!lines.join('\n').includes('test-key-0001'));
});

test('an unknown delivery value acts as auto', async () => {
  const env = archiveEnv({ INPUT_DELIVERY: 'docker' });
  const r = await runMain(deps(env, fakeFetch([200]), fakeEngine()));
  assert.equal(r.started, true);
  assert.equal(readKv(env.GITHUB_STATE)['delivery-mode'], 'image');
});

test('no Docker: no key-file warning when no container was created', async () => {
  const env = archiveEnv();
  const f = fakeFetch([200]);
  await runMain(deps(env, f, fakeEngine({ 'GET /_ping': 'throw' })));
  const written = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => { written.push(String(chunk)); return orig(chunk, ...rest); };
  try {
    await runPost({ env: postEnv(env), fetchImpl: f, api: fakeEngine({ 'GET /containers/armo-sensor/json': 'throw', 'DELETE /volumes/': 'throw' }) });
  } finally {
    process.stdout.write = orig;
  }
  assert.ok(!written.join('').includes('key file could not be deleted'));
});

test('no network: nothing is sent, the sensor still starts', async () => {
  const env = archiveEnv();
  const down = async () => { throw new Error('network down'); };
  const r = await runMain(deps(env, down, fakeEngine()));
  assert.equal(r.started, true);
  const p = await runPost({ env: postEnv(env), fetchImpl: down, api: fakeEngine() });
  assert.equal(p.sent, false);
});

test('bad credential: launch gets 401, the sensor does not start, nothing more is sent', async () => {
  const env = archiveEnv();
  const f = fakeFetch([401]);
  const api = fakeEngine();
  const r = await runMain(deps(env, f, api));
  assert.deepEqual(r, { launch: 'starting', started: false, reason: 'no-credential' });
  assert.equal(api.calls.length, 0);
  await runPost({ env: postEnv(env), fetchImpl: f, api: fakeEngine({ 'GET /containers/armo-sensor/json': json(404, {}) }) });
  assert.equal(f.posts().length, 1);
});

test('no credential (fork pull request): nothing is sent, nothing starts', async () => {
  const env = jobEnv({ 'INPUT_ACCOUNT-ID': '', 'INPUT_ACCESS-KEY': '' });
  const f = fakeFetch();
  const api = fakeEngine();
  const r = await runMain(deps(env, f, api));
  assert.equal(r.launch, 'no-credential');
  assert.equal(f.calls.length, 0);
  assert.equal(api.calls.length, 0);
  assert.equal(readKv(env.GITHUB_OUTPUT).reason, 'no-credential');
});

test('api-url not on the allow-list: nothing is sent, nothing starts', async () => {
  for (const url of ['api.example.com', 'http://api.armosec.io', 'api.armosec.io.example.com']) {
    const env = archiveEnv({ 'INPUT_API-URL': url });
    const f = fakeFetch();
    const r = await runMain(deps(env, f, fakeEngine()));
    assert.equal(r.launch, 'api-url-not-allowed', url);
    assert.equal(f.calls.length, 0);
  }
});

test('unsupported runner: launch skipped-unsupported, report not-launched, no Docker call', async () => {
  const env = jobEnv({ RUNNER_OS: 'macOS' });
  const f = fakeFetch([200]);
  const api = fakeEngine();
  const r = await runMain(deps(env, f, api, { facts: { platform: 'darwin' } }));
  assert.equal(r.launch, 'skipped-unsupported');
  assert.equal(api.calls.length, 0);
  assert.equal(readKv(env.GITHUB_OUTPUT).status, 'skipped');
  await runPost({ env: postEnv(env), fetchImpl: f, api });
  assert.equal(f.posts()[1].body.entries[0].sensor.state, 'not-launched');
});

test('ubuntu-slim shape (container, no Docker socket): skipped-unsupported', async () => {
  const r = await runMain(deps(jobEnv(), fakeFetch([200]), fakeEngine(), { dockerSocket: () => '', inContainer: () => true }));
  assert.equal(r.launch, 'skipped-unsupported');
});

test('container: job (in a container, socket present): starts through the Engine API', async () => {
  const api = fakeEngine();
  const r = await runMain(deps(archiveEnv(), fakeFetch([200]), api, { inContainer: () => true }));
  assert.equal(r.started, true);
});

test('enabled: false gives skipped-disabled', async () => {
  const f = fakeFetch([200]);
  const r = await runMain(deps(jobEnv({ INPUT_ENABLED: 'false' }), f, fakeEngine()));
  assert.equal(r.launch, 'skipped-disabled');
  assert.equal(f.posts()[0].body.entries[0].reason, 'skipped-disabled');
});

test('sensor exits after start: post reports exited and warns', async () => {
  const env = archiveEnv();
  const f = fakeFetch([200]);
  await runMain(deps(env, f, fakeEngine()));
  const stopped = fakeEngine({ 'GET /containers/armo-sensor/json': json(200, { State: { Running: false, ExitCode: 137 } }) });
  await runPost({ env: postEnv(env), fetchImpl: f, api: stopped });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'exited', exitCode: 137, reason: 'sensor-exited' });
  assert.ok(!stopped.calls.some((c) => c.path.includes('/kill')));
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /stopped before the job ended/);
});

test('start-up deadline: not-protected start-timeout; post reports never-started when still not ready', async () => {
  const env = archiveEnv({ 'INPUT_START-TIMEOUT': '5' });
  const f = fakeFetch([200]);
  let t = 0;
  const now = () => (t += 1000);
  const api = fakeEngine({ 'GET /containers/armo-sensor/logs': { status: 200, body: Buffer.from('starting') } });
  const r = await runMain(deps(env, f, api, { now }));
  assert.equal(r.ready, false);
  assert.equal(readKv(env.GITHUB_OUTPUT).reason, 'start-timeout');
  await runPost({ env: postEnv(env), fetchImpl: f, api: fakeEngine() });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'never-started', reason: 'start-timeout' });
});

test('post: the status file says ready after a slow start: running', async () => {
  const env = archiveEnv({ 'INPUT_START-TIMEOUT': '5' });
  const f = fakeFetch([200]);
  let t = 0;
  await runMain(deps(env, f, fakeEngine({ 'GET /containers/armo-sensor/logs': { status: 200, body: Buffer.from('x') } }), { now: () => (t += 1000) }));
  await runPost({ env: postEnv(env), fetchImpl: f, api: fakeEngine({ 'GET /containers/armo-sensor/archive': statusArchive({ state: 'ready', updatedAt: 'u' }) }) });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'running', lastStatusAt: 'u' });
});

test('post: the agent does not exit after the job-end signal: warning, report still sent', async () => {
  const env = archiveEnv();
  const f = fakeFetch([200]);
  await runMain(deps(env, f, fakeEngine()));
  const p = await runPost({ env: postEnv(env), fetchImpl: f, api: fakeEngine({ 'POST /containers/armo-sensor/wait': 'throw' }) });
  assert.equal(p.sent, true);
});

test('no sensor image set: never-started before any Docker call', async () => {
  const api = fakeEngine();
  const r = await runMain(deps(jobEnv(), fakeFetch([200]), api));
  assert.equal(r.reason, 'image-pull-failed');
  assert.ok(!api.calls.some((c) => c.path.startsWith('/containers')));
});

test('startTimeout clamps to 5..300 seconds, default 45', () => {
  assert.equal(startTimeout(''), 45);
  assert.equal(startTimeout('abc'), 45);
  assert.equal(startTimeout('6000'), 300);
  assert.equal(startTimeout('1'), 5);
  assert.equal(startTimeout('60'), 60);
});

test('the main and post entry points exit 0 in an empty environment', () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  for (const file of ['main.js', 'post.js']) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', file)], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
  }
});

test('plain job with a binary package and sudo: binary delivery, no Docker call; post signals the PID and deletes the key', async () => {
  const env = archiveEnv({ 'INPUT_SENSOR-BINARY-ARCHIVE': '/tmp/p.tgz', RUNNER_TEMP: require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'rt-')) });
  const f = fakeFetch([200]);
  const api = fakeEngine();
  const exec = fakeExec();
  const fsx = fakeFs({ status: { state: 'ready', updatedAt: 'u' } });
  const r = await runMain(deps(env, f, api, { exec, fsx }));
  assert.deepEqual(r, { launch: 'starting', started: true, ready: true });
  assert.equal(api.calls.length, 0);
  assert.equal(readKv(env.GITHUB_STATE)['delivery-mode'], 'binary');
  const envWrite = exec.calls.find((c) => c.args.includes('/run/armo-key/agent.env'));
  assert.match(envWrite.input, /ARMO_DELIVERY_MODE='binary'/);
  assert.match(envWrite.input, /ARMO_KEY_FILE='\/run\/armo-key\/access-key'/);

  const postExec = fakeExec({ onKill: () => { fsx.state.alive = false; } });
  await runPost({ env: postEnv(env), fetchImpl: f, api, exec: postExec, fsx });
  assert.ok(postExec.calls.some((c) => c.args.join(' ') === '-n kill -USR1 4242'));
  assert.ok(postExec.calls.some((c) => c.args.join(' ') === '-n rm -rf /run/armo-key'));
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'running', lastStatusAt: 'u' });
});

test('container: job uses the image even with a binary package', async () => {
  const env = archiveEnv({ 'INPUT_SENSOR-BINARY-ARCHIVE': '/tmp/p.tgz' });
  const exec = fakeExec();
  await runMain(deps(env, fakeFetch([200]), fakeEngine(), { exec, fsx: fakeFs({}), inContainer: () => true }));
  assert.equal(readKv(env.GITHUB_STATE)['delivery-mode'], 'image');
  assert.equal(exec.calls.length, 0);
});

test('plain job, binary package, no sudo: falls back to the image', async () => {
  const env = archiveEnv({ 'INPUT_SENSOR-BINARY-ARCHIVE': '/tmp/p.tgz' });
  await runMain(deps(env, fakeFetch([200]), fakeEngine(), { exec: fakeExec({ sudo: false }), fsx: fakeFs({}) }));
  assert.equal(readKv(env.GITHUB_STATE)['delivery-mode'], 'image');
});

test('plain job, no binary package pinned: the image path (until the artifact ships)', async () => {
  const env = archiveEnv();
  const exec = fakeExec();
  await runMain(deps(env, fakeFetch([200]), fakeEngine(), { exec, versions: { binary: {} } }));
  assert.equal(readKv(env.GITHUB_STATE)['delivery-mode'], 'image');
  assert.equal(exec.calls.length, 0);
});

test('delivery: binary without a package: binary-download-failed', async () => {
  const r = await runMain(deps(archiveEnv({ INPUT_DELIVERY: 'binary' }), fakeFetch([200]), fakeEngine(), { versions: {} }));
  assert.equal(r.reason, 'binary-download-failed');
});

test('post step without a main step does nothing', async () => {
  const f = fakeFetch();
  const r = await runPost({ env: jobEnv(), fetchImpl: f, api: fakeEngine() });
  assert.equal(r.sent, false);
  assert.equal(f.calls.length, 0);
});
