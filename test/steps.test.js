'use strict';
// The main and post steps end to end, with a fake Docker and a fake receiver.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { runMain } = require('../src/main');
const { runPost } = require('../src/post');
const { jobEnv, readKv, postEnv, fakeFetch, fakeDocker, healthyDocker } = require('./helpers');

const hostedVm = { facts: { platform: 'linux' }, dockerSocket: () => '/var/run/docker.sock', inContainer: () => false, randomHex: '0123456789abcdef' };

function deps(env, fetchImpl, run, extra) {
  return Object.assign({ env, fetchImpl, run }, hostedVm, extra || {});
}

test('happy path: launch "starting", sensor starts, post reports "running"', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz', 'INPUT_CHECK-RUN-ID': '777' });
  const f = fakeFetch([200]);
  const run = healthyDocker();
  const r = await runMain(deps(env, f, run));
  assert.deepEqual(r, { launch: 'starting', started: true, ready: true });

  const [launch] = f.posts();
  assert.equal(launch.body.sender, 'action');
  const e = launch.body.entries[0];
  assert.equal(e.type, 'launch');
  assert.equal(e.reason, 'starting');
  assert.equal(e.unit.id, 'github:123456:9912:1:GitHub Actions 1000000001:0123456789abcdef');
  assert.equal(e.ci.github.checkRunId, 777);

  const dockerRun = run.calls.find((c) => c.args[0] === 'run');
  assert.equal(dockerRun.env.ARMO_UNIT_ID, e.unit.id);
  assert.equal(dockerRun.env.API_URL, 'api.example.com');
  assert.equal(dockerRun.env.X_API_KEY, 'test-key-0001');
  assert.ok(!dockerRun.args.join(' ').includes('test-key-0001'));
  assert.equal(readKv(env.GITHUB_OUTPUT)['sensor-state'], 'running');

  const p = await runPost({ env: postEnv(env), fetchImpl: f, run });
  assert.equal(p.sent, true);
  const rep = f.posts()[1].body.entries[0];
  assert.equal(rep.type, 'report');
  assert.equal(rep.unit.id, e.unit.id);
  assert.equal(rep.sensor.state, 'running');
  assert.deepEqual(Object.keys(rep.ci.github), ['repositoryId', 'runId', 'attempt', 'runnerName', 'checkRunId']);
  assert.equal(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), '');
});

test('no Docker: launch is sent, the sensor never starts, post reports it with a summary warning', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz' });
  const f = fakeFetch([200]);
  const run = fakeDocker({ version: { status: 1, stderr: 'Cannot connect to the Docker daemon\n' }, inspect: { status: 1 } });
  const r = await runMain(deps(env, f, run));
  assert.equal(r.reason, 'docker-missing');
  assert.equal(readKv(env.GITHUB_OUTPUT)['sensor-state'], 'never-started');

  await runPost({ env: postEnv(env), fetchImpl: f, run });
  const rep = f.posts()[1].body.entries[0];
  assert.deepEqual(rep.sensor, { state: 'never-started', reason: 'docker-missing' });
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /did not start \(`docker-missing`\)/);
});

test('no network: nothing is sent, the sensor still starts, no throw', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz' });
  const down = async () => { throw new Error('network down'); };
  const r = await runMain(deps(env, down, healthyDocker()));
  assert.equal(r.started, true);
  const p = await runPost({ env: postEnv(env), fetchImpl: down, run: healthyDocker() });
  assert.equal(p.sent, false);
});

test('bad credential: launch gets 401, nothing more is sent', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz' });
  const f = fakeFetch([401]);
  const run = healthyDocker();
  const r = await runMain(deps(env, f, run));
  assert.deepEqual(r, { launch: 'starting', started: false, reason: 'no-credential' });
  assert.equal(run.calls.length, 0);
  assert.equal(f.posts().length, 1);
  await runPost({ env: postEnv(env), fetchImpl: f, run });
  assert.equal(f.posts().length, 1);
});

test('no credential (fork pull request): nothing is sent, nothing starts, summary says why', async () => {
  const env = jobEnv({ 'INPUT_ACCOUNT-ID': '', 'INPUT_ACCESS-KEY': '' });
  const f = fakeFetch();
  const run = healthyDocker();
  const r = await runMain(deps(env, f, run));
  assert.equal(r.launch, 'no-credential');
  assert.equal(f.calls.length, 0);
  assert.equal(run.calls.length, 0);
  await runPost({ env: postEnv(env), fetchImpl: f, run });
  assert.equal(f.calls.length, 0);
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /no ARMO credential/);
});

test('unsupported runner: launch "skipped-unsupported", report "not-launched", no Docker call', async () => {
  const env = jobEnv({ RUNNER_OS: 'macOS' });
  const f = fakeFetch([200]);
  const run = healthyDocker();
  const r = await runMain(deps(env, f, run, { facts: { platform: 'darwin' } }));
  assert.equal(r.launch, 'skipped-unsupported');
  assert.equal(run.calls.length, 0);
  assert.equal(f.posts()[0].body.entries[0].reason, 'skipped-unsupported');
  await runPost({ env: postEnv(env), fetchImpl: f, run });
  assert.equal(f.posts()[1].body.entries[0].sensor.state, 'not-launched');
});

test('ubuntu-slim shape (container, no Docker socket): skipped-unsupported', async () => {
  const env = jobEnv();
  const f = fakeFetch([200]);
  const run = healthyDocker();
  const r = await runMain(deps(env, f, run, { dockerSocket: () => '', inContainer: () => true }));
  assert.equal(r.launch, 'skipped-unsupported');
  assert.equal(run.calls.length, 0);
});

test('enabled: false gives skipped-disabled', async () => {
  const env = jobEnv({ INPUT_ENABLED: 'false' });
  const f = fakeFetch([200]);
  const r = await runMain(deps(env, f, healthyDocker()));
  assert.equal(r.launch, 'skipped-disabled');
  assert.equal(f.posts()[0].body.entries[0].reason, 'skipped-disabled');
});

test('sensor exits after start: post reports exited and warns in the summary', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz' });
  const f = fakeFetch([200]);
  await runMain(deps(env, f, healthyDocker()));
  const stopped = healthyDocker({ inspect: { stdout: '{"Running":false,"ExitCode":137}|0\n' } });
  await runPost({ env: postEnv(env), fetchImpl: f, run: stopped });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'exited', exitCode: 137, reason: 'sensor-exited' });
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /stopped before the job ended/);
});

test('image pull failure is reported as image-pull-failed', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE': 'quay.example.com/sensor:1' });
  const f = fakeFetch([200]);
  const run = healthyDocker({ pull: { status: 1, stderr: 'unauthorized\n' } });
  const r = await runMain(deps(env, f, run));
  assert.equal(r.reason, 'image-pull-failed');
});

test('a crash-looping sensor is reported as exited, not running', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz' });
  const f = fakeFetch([200]);
  await runMain(deps(env, f, healthyDocker()));
  const looping = healthyDocker({ inspect: { stdout: '{"Running":true,"Restarting":true,"ExitCode":1}|3\n' } });
  await runPost({ env: postEnv(env), fetchImpl: f, run: looping });
  assert.equal(f.posts()[1].body.entries[0].sensor.state, 'exited');
});

test('no sensor image set: never-started before any Docker call', async () => {
  const env = jobEnv();
  const f = fakeFetch([200]);
  const run = healthyDocker();
  const r = await runMain(deps(env, f, run));
  assert.equal(r.reason, 'image-pull-failed');
  assert.equal(run.calls.length, 0);
});

test('archive and image both set: the archive runs and no pin warning names the image', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz', 'INPUT_SENSOR-IMAGE': 'quay.example.com/sensor@sha256:' + '2'.repeat(64) });
  const run = healthyDocker();
  await runMain(deps(env, fakeFetch([200]), run));
  const dockerRun = run.calls.find((c) => c.args[0] === 'run');
  assert.equal(dockerRun.args[dockerRun.args.length - 1], 'host-agent:test');
  assert.match(dockerRun.env.ARMO_SENSOR_REF, /^sha256:1{64}$/);
});

test('startTimeout clamps to 1..300 seconds', () => {
  const { startTimeout } = require('../src/main');
  assert.equal(startTimeout(''), 60);
  assert.equal(startTimeout('abc'), 60);
  assert.equal(startTimeout('6000'), 300);
  assert.equal(startTimeout('-5'), 1);
  assert.equal(startTimeout('45'), 45);
});

test('the main and post entry points exit 0 in an empty environment', () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  for (const file of ['main.js', 'post.js']) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', file)], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
  }
});

test('post step: waits the grace time, stops the sensor for its last flush, then reports', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz', 'INPUT_END-GRACE-SECONDS': '2', 'INPUT_FLUSH-TIMEOUT-SECONDS': '4' });
  const f = fakeFetch([200]);
  await runMain(deps(env, f, healthyDocker()));
  const run = healthyDocker();
  const order = [];
  const sleep = async (ms) => { order.push(`sleep ${ms}`); };
  const origPosts = f.posts().length;
  await runPost({ env: postEnv(env), fetchImpl: f, run, sleep });
  const stop = run.calls.find((c) => c.args[0] === 'stop');
  assert.deepEqual(stop.args, ['stop', '--time', '4', 'armo-sensor']);
  assert.deepEqual(order, ['sleep 2000']);
  assert.equal(f.posts().length, origPosts + 1);
  assert.equal(f.posts().at(-1).body.entries[0].sensor.state, 'running');
});

test('post step: a failed stop still sends the report', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz' });
  const f = fakeFetch([200]);
  await runMain(deps(env, f, healthyDocker()));
  const run = healthyDocker({ stop: { status: 1, stderr: 'daemon error\n' } });
  const p = await runPost({ env: postEnv(env), fetchImpl: f, run });
  assert.equal(p.sent, true);
});

test('post step: no stop when the sensor is not running', async () => {
  const env = jobEnv({ 'INPUT_SENSOR-IMAGE-ARCHIVE': '/tmp/a.tar.gz' });
  const f = fakeFetch([200]);
  await runMain(deps(env, f, healthyDocker()));
  const run = healthyDocker({ inspect: { stdout: '{"Running":false,"ExitCode":2}|0\n' } });
  await runPost({ env: postEnv(env), fetchImpl: f, run });
  assert.equal(run.calls.some((c) => c.args[0] === 'stop'), false);
});

test('post step without a main step does nothing', async () => {
  const f = fakeFetch();
  const r = await runPost({ env: jobEnv(), fetchImpl: f, run: healthyDocker() });
  assert.equal(r.sent, false);
  assert.equal(f.calls.length, 0);
});
