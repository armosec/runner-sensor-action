'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { runMain } = require('../src/main');
const { runPost } = require('../src/post');
const host = require('../src/host');
const pod = require('../src/pod');
const h = require('./helpers');

const POD = 'arc-dind-abcde-runner-x1y2z';
const HEX = '0123456789abcdef';
const WORK = `armo-sensor-${HEX}`; // the work folder of the job
const DIND_OS = 'Alpine Linux v3.25 (containerized)';
const linux = { skip: process.platform !== 'linux' && 'needs GNU or busybox tools' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, fn) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await sleep(100);
  }
  assert.fail(`timed out: ${what}`);
}

test('the pod daemon: the same host name in the runner container, name and "containerized" in a job container', async () => {
  const api = (info, status = 200) => ({ request: async () => h.json(status, info) });
  const runner = { hostname: POD, runnerName: POD, inJobContainer: false };
  const job = { hostname: '0123456789ab', runnerName: POD, inJobContainer: true };
  assert.equal(await pod.isPodDaemon(api({ Name: POD, OperatingSystem: DIND_OS }), runner), true);
  assert.equal(await pod.isPodDaemon(api({ Name: 'node-1', OperatingSystem: 'Ubuntu 24.04' }), runner), false, "a node's Docker socket in the pod");
  assert.equal(await pod.isPodDaemon(api({ Name: POD, OperatingSystem: 'Ubuntu 24.04' }), runner), false, "a node's Docker socket in a pod with the node's network");
  assert.equal(await pod.isPodDaemon(api({ Name: POD, OperatingSystem: DIND_OS }), job), true);
  assert.equal(await pod.isPodDaemon(api({ Name: POD, OperatingSystem: 'Ubuntu 24.04' }), job), false, 'a VM named after its runner');
  assert.equal(await pod.isPodDaemon(api({ Name: 'node-1', OperatingSystem: DIND_OS }), job), false);
  assert.equal(await pod.isPodDaemon(api({}, 500), runner), false);
  assert.equal(await pod.isPodDaemon({ request: async () => { throw new Error('ENOENT'); } }, runner), false);
});

test('the environment file: text of the job is never run by the shell', () => {
  const value = `a'b "c" $(echo run) \`echo run\` $HOME \\ d`;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pod-')), 'env');
  fs.writeFileSync(file, pod.shellEnv({ ARMO_CI: value, EMPTY: '', 'BAD-NAME': 'x' }));
  const r = spawnSync('/bin/sh', ['-c', '. "$1"; printf %s "$ARMO_CI"', 'sh', file], { encoding: 'utf8' });
  assert.equal(r.stdout, value);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /EMPTY|BAD/);
});

test('the pod script is valid shell and uses no systemd', () => {
  const script = pod.podScript('/work/a b', 'abc');
  assert.equal(spawnSync('/bin/sh', ['-n'], { input: script }).status, 0);
  assert.doesNotMatch(script, /systemctl|systemd-run/);
});

test('post: the supervisor ended with an error: the key is deleted, and the step warns', async () => {
  const env = podEnv();
  const api = dind(env, { extra: { 'POST /containers/armo-sensor/wait': h.json(200, { StatusCode: 2 }) } });
  await runMain(deps(env, api));
  await runPost({ env: h.postEnv(env), api, fetchImpl: h.fakeFetch(), hostname: () => POD });
  assert.equal(wiped(api), true);
});

test('job end with a Docker daemon that does not answer: the cleanup takes a few seconds at most', async () => {
  let t = 0;
  const api = { request: async (m, p, o) => { t += o.timeoutMs; throw new Error('timeout'); } };
  const res = await pod.podRunner(api, { hostDir: '/w', workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'pod-')), arch: 'x64', now: () => t }).finish(8000);
  assert.equal(res.ok, false);
  assert.ok(t <= 13000, `${t} ms`);
});

test('the pod script is read whole before it runs, so a job step cannot change it', linux, async () => {
  assert.match(pod.podScript('/w', 'a'.repeat(64)), /^\{\n[^]*\nexit 0\n\}\n$/);
});

// Runs the supervisor with a fake agent (a shell script).
function supervise(agentBody) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pod-')));
  const p = (n) => path.join(dir, n);
  for (const n of ['work', 'run', 'key']) fs.mkdirSync(p(n));
  fs.writeFileSync(p('agent'), `#!/bin/sh\nR=${p('run')}\n${agentBody}\n`, { mode: 0o755 });
  fs.writeFileSync(p('key/env'), pod.shellEnv({ ARMO_UNIT_ID: 'u-1' }));
  fs.writeFileSync(p('sup.sh'), [
    `D=${p('work')}`, host.PUT, 'ms() { echo 1; }', 't0=1; t1=1; t2=1; t3=1',
    ...pod.superviseLines({ agent: p('agent'), runDir: p('run'), keyDir: p('key'), envFile: p('key/env'), logFile: p('run/log') }),
  ].join('\n'));
  const child = spawn('/bin/sh', [p('sup.sh')], { cwd: p('work'), stdio: 'ignore' });
  const exited = new Promise((r) => child.on('exit', r));
  return { work: p('work'), p, child, exited, stop: () => { child.kill('SIGTERM'); return exited; } };
}

test('supervisor: ready is copied, the job end sends SIGUSR1, the key is deleted', linux, async () => {
  const s = supervise('trap \'echo flushed > $R/flushed; exit 0\' USR1\necho "{\\"state\\": \\"ready\\", \\"unit\\": \\"$ARMO_UNIT_ID\\"}" > $R/status.json\nwhile :; do sleep 0.1; done');
  await until('ready', () => (host.readStatus(s.work) || {}).state === 'ready' && host.readUnitState(s.work));
  assert.equal(host.readStatus(s.work).unit, 'u-1', 'the agent gets its environment');
  assert.equal(host.readUnitState(s.work).active, true);
  assert.equal(await s.stop(), 0);
  assert.ok(fs.existsSync(s.p('run/flushed')));
  assert.equal(host.readUnitState(s.work, undefined, 'unit.final').active, true, 'it ran until the job end');
  assert.equal(host.readEndResult(s.work).exited, true);
  assert.equal(fs.existsSync(s.p('key')), false);
});

test('supervisor: a killed agent is started again, with its restart counted and dated', linux, async () => {
  const s = supervise('echo $$ > $R/pid\nwhile :; do sleep 0.1; done');
  await until('the first start', () => fs.existsSync(s.p('run/pid')) && fs.readFileSync(s.p('run/pid'), 'utf8').trim());
  process.kill(Number(fs.readFileSync(s.p('run/pid'), 'utf8')), 'SIGKILL');
  await until('the restart', () => { const u = host.readUnitState(s.work); return u && u.active && u.restarts === 1; });
  const u = host.readUnitState(s.work);
  assert.equal(u.exitStatus, 137);
  assert.ok(Math.abs(Date.parse(u.lastRestartAt) - Date.now()) < 10000, u.lastRestartAt);
  await s.stop();
});

test('supervisor: an agent that died right before the job end is not reported as running', linux, async () => {
  const s = supervise('echo $$ > $R/pid\necho \'{"state": "ready"}\' > $R/status.json\nwhile :; do sleep 0.1; done');
  await until('ready', () => (host.readStatus(s.work) || {}).state === 'ready');
  await new Promise((r) => setTimeout(r, 300));
  process.kill(Number(fs.readFileSync(s.p('run/pid'), 'utf8')), 'SIGKILL');
  await s.stop();
  const u = host.readUnitState(s.work, undefined, 'unit.final');
  assert.equal(u.active, false);
  assert.equal(u.exitStatus, 137);
});

test('supervisor: an agent that always fails ends as failed; a clean exit is not restarted', linux, async () => {
  const bad = supervise('exit 7');
  const clean = supervise('exit 0');
  await until('failed', () => (host.readUnitState(bad.work) || {}).state === 'failed');
  assert.deepEqual([host.readUnitState(bad.work).restarts, host.readUnitState(bad.work).exitStatus], [4, 7]);
  assert.deepEqual([host.readUnitState(clean.work).state, host.readUnitState(clean.work).restarts], ['inactive', 0]);
  await Promise.all([bad.stop(), clean.stop()]);
});

// ---- The steps -------------------------------------------------------------

// A dind daemon: podScript "runs" when the container starts.
function dind(env, { onStart, name = POD, state = { Running: true }, extra } = {}) {
  const work = path.join(env.RUNNER_TEMP, WORK);
  let started = false;
  let id = '';
  return h.fakeEngine(Object.assign({
    'GET /info': h.json(200, { Name: name, OperatingSystem: DIND_OS }),
    'POST /images/create': h.json(200, { status: 'sha256:0' }),
    'POST /containers/create': (p, o) => { id = o.json.Cmd.at(-1); return h.json(201, { Id: 'c1' }); },
    'POST /containers/armo-sensor/start': () => {
      if (id.startsWith('rm -rf')) return { status: 204, body: Buffer.alloc(0) };
      started = true;
      if (onStart) onStart(work);
      else {
        fs.writeFileSync(path.join(work, 'start.times'), '1 2 3 4 5\n');
        h.hostWrites(work, { status: { state: 'ready', signals: { exec: 'ok', open: 'ok', connect: 'ok', dns: 'ok' } } });
      }
      return { status: 204, body: Buffer.alloc(0) };
    },
    'GET /containers/armo-sensor/json': () => (started ? h.json(200, { State: state }) : h.json(404, {})),
    'POST /containers/armo-sensor/kill': { status: 204, body: Buffer.alloc(0) },
    'POST /containers/armo-sensor/wait': h.json(200, { StatusCode: 0 }),
  }, extra || {}));
}

function podEnv(extra) {
  return h.jobEnv(Object.assign({
    RUNNER_ENVIRONMENT: 'self-hosted', RUNNER_NAME: POD, KUBERNETES_SERVICE_HOST: '192.0.2.1', 'INPUT_ALLOW-SELF-HOSTED': 'true',
    'INPUT_SENSOR-PACKAGE': h.makePackage('zst', Object.assign({}, h.PKG_FILES, { 'host-agent': 'x ARMO_POD_MNTNS x' })),
  }, extra));
}

function dns(found) {
  const err = Object.assign(new Error('no'), { code: 'ENOTFOUND' });
  return { readConf: () => 'search arc.svc.cluster.local svc.cluster.local cluster.local\n', resolver: { resolve4: async () => { if (!found) throw err; return ['192.0.2.9']; } } };
}

const deps = (env, api, extra) => Object.assign({
  env, api, fetchImpl: h.fakeFetch(), facts: { platform: 'linux' }, dockerSocket: () => '/var/run/docker.sock', inContainer: () => false,
  hostname: () => POD, clusterDns: dns(false), mountNamespace: () => '4026532567', randomHex: HEX, exec: h.fakeExec({ sudo: false }),
}, extra);

test('ARC dind pod: the sensor starts through the pod\'s Docker, scoped to the runner container; post stops it', async () => {
  const env = podEnv();
  const api = dind(env);
  const res = await runMain(deps(env, api));
  assert.equal(res.ready, true);
  assert.equal(h.readKv(env.GITHUB_OUTPUT).status, 'protected');
  const work = path.join(env.RUNNER_TEMP, WORK);
  const body = api.calls.find((c) => c.path.startsWith('/containers/create')).opts.json;
  assert.equal(body.Entrypoint[0], '/armo-host/lib/ld-musl-x86_64.so.1');
  assert.equal(body.Cmd.at(-1), path.join(work, 'start.sh'));
  assert.equal(JSON.stringify(body).includes('test-key-0001'), false, 'no key in what docker inspect shows');
  assert.equal(api.calls.some((c) => /fromImage/.test(c.path)), false, 'no image is downloaded');

  const p = await runPost({ env: h.postEnv(env), api, fetchImpl: h.fakeFetch(), hostname: () => POD });
  assert.equal(p.sensor.state, 'running');
  assert.ok(api.calls.some((c) => c.path === '/containers/armo-sensor/kill?signal=SIGTERM'));
});

test('ARC dind pod: the sensor stops also when the work folder cannot be made again', async () => {
  const env = podEnv();
  const api = dind(env);
  await runMain(deps(env, api));
  fs.rmSync(env.RUNNER_TEMP, { recursive: true });
  fs.writeFileSync(env.RUNNER_TEMP, '');
  const p = await runPost({ env: h.postEnv(env), api, fetchImpl: h.fakeFetch(), hostname: () => POD });
  assert.equal(p.sent, true);
  assert.ok(api.calls.some((c) => c.path === '/containers/armo-sensor/kill?signal=SIGTERM'));
});

test('ARC dind pod: the environment file names the runner container\'s mount namespace', async () => {
  const env = podEnv();
  let text = '';
  const api = dind(env, { onStart: (work) => {
    text = fs.readFileSync(path.join(work, 'agent.env'), 'utf8');
    fs.writeFileSync(path.join(work, 'start.times'), '1 2 3 4 5\n');
    h.hostWrites(work, {});
  } });
  await runMain(deps(env, api));
  assert.match(text, /^export ARMO_POD_MNTNS='4026532567'$/m);
});

test('ARC dind pod, container: job: the work folder is the daemon\'s path', async () => {
  const env = podEnv({ KUBERNETES_SERVICE_HOST: '' });
  const inspect = { 'GET /containers/0123456789ab/json': h.selfInspect(env) };
  const api = dind(env, { extra: inspect });
  const res = await runMain(deps(env, api, { inContainer: () => true, hostname: () => '0123456789ab' }));
  assert.equal(res.ready, true);
  const body = api.calls.find((c) => c.path.startsWith('/containers/create')).opts.json;
  assert.equal(body.Cmd.at(-1), `/home/runner/work/_temp/${WORK}/start.sh`);
  const p = await runPost({ env: h.postEnv(env), api, fetchImpl: h.fakeFetch(), dockerSocket: () => '/s', hostname: () => '0123456789ab' });
  assert.equal(p.sensor.state, 'running');
});

for (const [name, opts, extra, reason, vars, unsupported] of [
  ['the node-agent is in the cluster', {}, { clusterDns: dns(true) }, 'node-agent'],
  ['the Docker of the node, not of the pod', { name: 'node-1' }, {}, 'node-agent-not-found'],
  ['Docker in the pod, without allow-self-hosted', {}, {}, 'node-agent-not-found', { 'INPUT_ALLOW-SELF-HOSTED': '' }],
  ['Docker over TCP', {}, { dockerSocket: () => '' }, 'node-agent-not-found', { DOCKER_HOST: 'tcp://localhost:2376' }],
  ['no Docker socket (Kubernetes mode)', {}, { dockerSocket: () => '' }, 'node-agent-not-found', {}, 'arc-kubernetes-no-agent'],
]) {
  test(`ARC pod, ${name}: no sensor is started`, async () => {
    const env = podEnv(vars);
    const api = dind(env, opts);
    const fetchImpl = h.fakeFetch();
    await runMain(deps(env, api, { ...extra, fetchImpl }));
    const out = h.readKv(env.GITHUB_OUTPUT);
    assert.deepEqual([out.status, out.reason], ['skipped', reason]);
    assert.equal(api.calls.some((c) => c.method === 'POST'), false);
    assert.equal(fetchImpl.posts()[0].body.entries[0].unit.attributes?.unsupported, unsupported);
  });
}

test('ARC dind pod, no clear answer about the node-agent: the sensor starts, and a notice says so', async (t) => {
  const lines = [];
  t.mock.method(process.stdout, 'write', (s) => { lines.push(String(s)); return true; });
  const env = podEnv();
  const res = await runMain(deps(env, dind(env), { clusterDns: { readConf: () => 'nameserver 192.0.2.53\n' } }));
  t.mock.restoreAll();
  assert.equal(res.ready, true);
  assert.equal(h.readKv(env.GITHUB_OUTPUT).status, 'protected');
  assert.match(lines.join(''), /::notice[^\n]*could not check if the ARMO node-agent/);
});

test('ARC dind pod without allow-self-hosted: skipped, and the message names the input', async () => {
  const env = podEnv({ 'INPUT_ALLOW-SELF-HOSTED': '' });
  await runMain(deps(env, dind(env)));
  assert.equal(h.readKv(env.GITHUB_OUTPUT).status, 'skipped');
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /allow-self-hosted: true/);
});

test('ARC dind pod: the script ends early: not protected, the container is removed', async () => {
  const env = podEnv();
  const api = dind(env, { onStart: () => {}, state: { Running: false, ExitCode: 4 } });
  await runMain(deps(env, api));
  assert.equal(h.readKv(env.GITHUB_OUTPUT).status, 'not-protected');
  assert.ok(api.calls.at(-1).method === 'DELETE');
});

test('ARC dind pod with hostPID or shareProcessNamespace: the message names the pod settings, not the host agent; post starts nothing', async (t) => {
  const lines = [];
  const env = podEnv();
  const code = Number(/PID 1 is not in the dind container[^\n]*exit (\d+);/.exec(pod.containerBody([], 'x64').Cmd.join('\n'))[1]);
  const api = dind(env, { onStart: () => {}, state: { Running: false, ExitCode: code } });
  t.mock.method(process.stdout, 'write', (s) => { lines.push(String(s)); return true; });
  const res = await runMain(deps(env, api));
  t.mock.restoreAll();
  assert.equal(res.reason, 'unknown');
  assert.equal(h.readKv(env.GITHUB_OUTPUT).status, 'not-protected');
  assert.match(lines.join(''), /::warning[^\n]*hostPID or shareProcessNamespace/);
  assert.doesNotMatch(lines.join(''), /::warning[^\n]*host agent/);
  await runPost({ env: h.postEnv(env), api, fetchImpl: h.fakeFetch(), hostname: () => POD });
  assert.equal(api.calls.filter((c) => c.path.endsWith('/start')).length, 1, 'the post step starts nothing');
});

test('ARC dind pod, a sensor without pod mode: never started, the key is deleted', async () => {
  const env = podEnv({ 'INPUT_SENSOR-PACKAGE': h.makePackage('zst') });
  const api = dind(env);
  await runMain(deps(env, api));
  assert.equal(h.readKv(env.GITHUB_OUTPUT).status, 'not-protected');
  assert.equal(api.calls.some((c) => c.path.endsWith('/start')), false);
  assert.equal(fs.existsSync(path.join(env.RUNNER_TEMP, WORK, 'key')), false);
});

test('post: a job step removed the sensor container: monitoring ended early, not running', async () => {
  const env = podEnv();
  await runMain(deps(env, dind(env)));
  const gone = dind(env); // never started: the container is not found
  const p = await runPost({ env: h.postEnv(env), api: gone, fetchImpl: h.fakeFetch(), hostname: () => POD });
  assert.equal(p.sensor.state, 'exited');
});

const wiped = (api) => api.calls.some((c) => c.path.startsWith('/containers/create') && c.opts.json.Cmd.at(-1).startsWith('rm -rf /run/armo-key '));

test('the key is deleted also when the sensor container is gone, or the start timed out', async () => {
  const env = podEnv();
  const api = dind(env);
  await runMain(deps(env, api));
  assert.equal(wiped(api), false);
  const gone = dind(env);
  await runPost({ env: h.postEnv(env), api: gone, fetchImpl: h.fakeFetch(), hostname: () => POD });
  assert.equal(wiped(gone), true);

  const env2 = podEnv({ 'INPUT_START-TIMEOUT': '5' });
  const hangs = dind(env2, { onStart: () => {} });
  await runMain(deps(env2, hangs));
  assert.equal(h.readKv(env2.GITHUB_OUTPUT).status, 'not-protected');
  assert.equal(wiped(hangs), true);
});

test('post: the Docker daemon of the pod died: monitoring ended early, not running', async () => {
  const env = podEnv();
  await runMain(deps(env, dind(env)));
  const dead = { calls: [], request: async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } };
  const p = await runPost({ env: h.postEnv(env), api: dead, fetchImpl: h.fakeFetch(), hostname: () => POD });
  assert.equal(p.sensor.state, 'exited');
});
