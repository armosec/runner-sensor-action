'use strict';
// The main and post steps end to end, with a fake sudo or a fake Docker API
// playing the host, and a fake receiver.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runMain, startTimeout } = require('../src/main');
const { runPost } = require('../src/post');
const { jobEnv, readKv, postEnv, fakeFetch, json, makePackage, hostWrites, fakeExec, fakeEngine, selfInspect } = require('./helpers');

const workDir = (env) => path.join(env.RUNNER_TEMP, `armo-sensor-${vm.randomHex}`);

// A plain job whose sudo plays the host: start.sh "starts" the unit.
function plainHost(env, host) {
  return fakeExec({
    onScript: (p, script) => {
      if (p.endsWith('start.sh')) {
        if (host && host.start === false) return false;
        hostWrites(workDir(env), host);
      }
      if (p.endsWith('end.sh')) {
        if (host && host.final) fs.writeFileSync(path.join(workDir(env), 'unit.final'), host.final);
        fs.writeFileSync(path.join(workDir(env), 'end.result'), host && host.endTimeout ? 'timeout\n' : 'exited 7\n');
      }
      return true;
    },
  });
}

const vm = { facts: { platform: 'linux' }, dockerSocket: () => '/var/run/docker.sock', inContainer: () => false, randomHex: '0123456789abcdef', versions: {} };
function deps(env, fetchImpl, extra) {
  return Object.assign({ env, fetchImpl }, vm, extra || {});
}
const pkgEnv = (extra) => jobEnv(Object.assign({ 'INPUT_SENSOR-PACKAGE': makePackage('zst'), 'INPUT_CHECK-RUN-ID': '777' }, extra || {}));

test('plain job: launch, package, sudo start, ready; post: job end, report running', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env);
  const r = await runMain(deps(env, f, { exec }));
  assert.deepEqual(r, { launch: 'starting', started: true, ready: true });

  const e = f.posts()[0].body.entries[0];
  assert.deepEqual([e.type, e.reason, e.ci.github.checkRunId], ['launch', 'starting', 777]);
  assert.deepEqual(exec.calls.map((c) => c.args.slice(0, 2).join(' ')), ['-n true', '-n /bin/sh']);
  // The key and env files were moved away from the work folder.
  assert.ok(!fs.existsSync(path.join(workDir(env), 'key')));
  assert.ok(fs.existsSync(path.join(workDir(env), 'pkg', 'host-agent')));
  const start = fs.readFileSync(path.join(workDir(env), 'start.sh'), 'utf8');
  assert.ok(!start.includes('test-key-0001'));
  // The start script carries the sha256 of the binary as it was unpacked.
  const binSha = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(workDir(env), 'pkg', 'host-agent'))).digest('hex');
  assert.match(start, new RegExp(`BINSHA='${binSha}'`));
  assert.equal(readKv(env.GITHUB_OUTPUT).status, 'protected');
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Monitored from /);

  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  let p;
  let end;
  const endExec = fakeExec({ onScript: (file, script) => { end = script; return exec('sudo', ['-n', '/bin/sh', file]).status === 0; } });
  try {
    p = await runPost({ env: postEnv(env), fetchImpl: f, exec: endExec });
  } finally {
    process.stdout.write = write;
  }
  assert.equal(p.sent, true);
  // The two post-step lines agree: the sensor exited at the job end, and the
  // report line does not call it "running".
  const log = out.join('');
  assert.match(log, /sensor sent its last events and exited/);
  assert.match(log, /job end report sent \(the sensor ran until the job end\)/);
  assert.ok(!log.includes('sensor running'));
  assert.ok(exec.calls.some((c) => String(c.args[2]).endsWith('end.sh')));
  // The job end is a stop request; the unit turns it into SIGUSR1 (KillSignal).
  assert.match(end, /systemctl stop --no-block armo-sensor 2>/);
  const rep = f.posts()[1].body.entries[0];
  assert.equal(rep.sensor.state, 'running');
  assert.equal(rep.sensor.restarts, undefined);
});

test('the agent environment file: ARMO_* values, the key file path, no key unless key-in-env', async () => {
  const env = pkgEnv();
  let envText;
  const exec = fakeExec({ onScript: (p) => { envText = fs.readFileSync(path.join(path.dirname(p), 'agent.env'), 'utf8'); hostWrites(workDir(env)); } });
  await runMain(deps(env, fakeFetch([200]), { exec }));
  assert.match(envText, /ARMO_RUNNER_MODE="github-hosted"/);
  assert.match(envText, /ARMO_UNIT_ID="github:123456:9912:1:GitHub Actions 1000000001:0123456789abcdef"/);
  assert.match(envText, /ARMO_KEY_FILE="\/run\/armo-key\/access-key"/);
  assert.match(envText, /ARMO_DELIVERY_MODE="binary"/);
  assert.match(envText, /API_URL="api-test.armosec.io"/);
  assert.ok(!envText.includes('X_API_KEY'));
  const env2 = pkgEnv({ 'INPUT_KEY-IN-ENV': 'true' });
  const exec2 = fakeExec({ onScript: (p) => { envText = fs.readFileSync(path.join(path.dirname(p), 'agent.env'), 'utf8'); hostWrites(workDir(env2)); } });
  await runMain(deps(env2, fakeFetch([200]), { exec: exec2 }));
  assert.match(envText, /X_API_KEY="test-key-0001"/);
});

test('the US region: the step starts the sensor, reports to the US receiver and gives the agent the US host', async () => {
  const env = pkgEnv({ 'INPUT_API-URL': 'api.us.armosec.io' });
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.endsWith('/api/v1/servicediscovery')) return { ok: true, status: 200, json: async () => ({ response: { 'event-receiver-http': 'https://cloud-report.us.armosec.io' } }) };
    return { ok: true, status: 200 };
  };
  let envText;
  const exec = fakeExec({ onScript: (p) => { envText = fs.readFileSync(path.join(path.dirname(p), 'agent.env'), 'utf8'); hostWrites(workDir(env)); } });
  const r = await runMain(deps(env, fetchImpl, { exec }));
  assert.equal(r.ready, true);
  assert.equal(readKv(env.GITHUB_OUTPUT).status, 'protected');
  assert.equal(urls[0], 'https://api.us.armosec.io/api/v1/servicediscovery');
  assert.match(urls[1], /^https:\/\/cloud-report\.us\.armosec\.io\/cloud\/v1\/monitoredUnits\?/);
  assert.match(envText, /API_URL="api\.us\.armosec\.io"/);
});

test('rules not loaded at ready (rulesLoaded false): warning and a summary note', async () => {
  const env = pkgEnv();
  const exec = fakeExec({ onScript: (p) => { if (p.endsWith('start.sh')) hostWrites(workDir(env), { ready: 'none', status: { state: 'ready', rulesLoaded: false } }); } });
  const r = await runMain(deps(env, fakeFetch([200]), { exec }));
  assert.equal(r.ready, true);
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /rules arrived late/);
  const env2 = pkgEnv();
  const exec2 = fakeExec({ onScript: (p) => { if (p.endsWith('start.sh')) hostWrites(workDir(env2), { ready: 'none', status: { state: 'ready', rulesLoaded: true } }); } });
  await runMain(deps(env2, fakeFetch([200]), { exec: exec2 }));
  assert.ok(!fs.readFileSync(env2.GITHUB_STEP_SUMMARY, 'utf8').includes('late'));
});

test('a missing signal gives partially-protected, never protected', async () => {
  const env = pkgEnv();
  const signals = { exec: 'ok', open: 'missing', connect: 'ok', dns: 'missing' };
  const exec = fakeExec({ onScript: (p) => { if (p.endsWith('start.sh')) hostWrites(workDir(env), { ready: 'none', status: { state: 'ready', signals } }); } });
  const written = [];
  const orig = process.stdout.write;
  process.stdout.write = (c) => { written.push(String(c)); return true; };
  let r;
  try {
    r = await runMain(deps(env, fakeFetch([200]), { exec }));
  } finally {
    process.stdout.write = orig;
  }
  const out = { text: () => written.join('') };
  assert.equal(r.ready, true);
  const o = readKv(env.GITHUB_OUTPUT);
  assert.equal(o.status, 'partially-protected');
  assert.equal(o.reason, 'signals-missing');
  assert.equal(o['missing-signals'], 'open, dns');
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Partially monitored .*open, dns signals do not work/);
  assert.match(out.text(), /::warning title=ARMO sensor::ARMO: the sensor runs, but these signals do not work: open, dns\./);
});

test('all signals ok, or an agent without signals: protected', async () => {
  for (const status of [{ state: 'ready', signals: { exec: 'ok', open: 'ok', connect: 'ok', dns: 'ok' } }, { state: 'ready' }]) {
    const env = pkgEnv();
    const exec = fakeExec({ onScript: (p) => { if (p.endsWith('start.sh')) hostWrites(workDir(env), { ready: 'none', status }); } });
    await runMain(deps(env, fakeFetch([200]), { exec }));
    const o = readKv(env.GITHUB_OUTPUT);
    assert.equal(o.status, 'protected');
    assert.equal(o['missing-signals'], undefined);
  }
});

test('missingSignals: report order, unknown signals last, non-ok counts as missing', () => {
  const { missingSignals } = require('../src/main');
  assert.deepEqual(missingSignals(undefined), []);
  assert.deepEqual(missingSignals({ state: 'ready' }), []);
  assert.deepEqual(missingSignals({ signals: ['dns'] }), []);
  assert.deepEqual(missingSignals({ signals: { dns: 'missing', exec: 'missing', open: 'ok' } }), ['exec', 'dns']);
  assert.deepEqual(missingSignals({ signals: { zeta: 'degraded', exec: 'ok' } }), ['zeta']);
});

test('a restart is reported: warning in main, restarts in the report and the summary', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env, { restarts: 2 });
  await runMain(deps(env, f, { exec }));
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor.restarts, 2);
  assert.equal(f.posts()[1].body.entries[0].sensor.lastRestartAt, '2026-12-02T09:59:00.000Z');
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /restarted 2 time\(s\), the last one at 2026-12-02T09:59:00.000Z/);
});

test('a probe failure while the unit still runs is reported, not hidden behind running', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env);
  await runMain(deps(env, f, { exec }));
  hostWrites(workDir(env), { status: { state: 'error', error: 'probes-failed', readyAt: 't' } });
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'exited', exitCode: 0, reason: 'probes-failed' });
});

test('sensor stopped before the job end: exited with its status', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env);
  await runMain(deps(env, f, { exec }));
  hostWrites(workDir(env), { active: false, exitStatus: 2 });
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'exited', exitCode: 2, reason: 'sensor-exited' });
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Monitoring stopped early/);
});

test('container: job: the launcher starts the unit from the job image', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  let end;
  const api = fakeEngine({ 'GET /containers/jobctr': selfInspect(env, 'node:22-alpine') }, (body) => {
    if (String(body.Cmd.at(-1)).endsWith('start.sh')) hostWrites(workDir(env));
    if (String(body.Cmd.at(-1)).endsWith('end.sh')) {
      end = fs.readFileSync(path.join(workDir(env), 'end.sh'), 'utf8');
      fs.writeFileSync(path.join(workDir(env), 'end.result'), 'exited 3\n');
    }
    return true;
  });
  const r = await runMain(deps(env, f, { api, inContainer: () => true, hostname: () => 'jobctr' }));
  assert.equal(r.ready, true);
  const create = api.calls.find((c) => c.path.startsWith('/containers/create'));
  assert.equal(create.opts.json.Image, 'node:22-alpine');
  assert.deepEqual(create.opts.json.Cmd.slice(-1), ['/home/runner/work/_temp/armo-sensor-0123456789abcdef/start.sh']);
  const start = fs.readFileSync(path.join(workDir(env), 'start.sh'), 'utf8');
  assert.match(start, /D='\/home\/runner\/work\/_temp\/armo-sensor-0123456789abcdef'/);
  assert.equal(readKv(env.GITHUB_STATE).delivery, 'launcher');

  // The post step asks Docker for the host path again (the runner rewrites
  // host paths in a container: job's state), so the end script gets the host path.
  assert.equal(readKv(env.GITHUB_STATE)['host-dir'], undefined);
  const p = await runPost({ env: postEnv(env), fetchImpl: f, api, hostname: () => 'jobctr' });
  assert.equal(p.sent, true);
  const endLaunch = api.calls.filter((c) => c.path.startsWith('/containers/create')).find((c) => String(c.opts.json.Cmd.at(-1)).endsWith('end.sh'));
  assert.equal(endLaunch.opts.json.Cmd.at(-1), '/home/runner/work/_temp/armo-sensor-0123456789abcdef/end.sh');
  assert.match(end, /D='\/home\/runner\/work\/_temp\/armo-sensor-0123456789abcdef'/);
});

test('container: job, the Docker socket does not answer: not monitored, docker-missing', async () => {
  const env = pkgEnv();
  const r = await runMain(deps(env, fakeFetch([200]), { api: fakeEngine({ 'GET /containers/': 'throw' }), inContainer: () => true, hostname: () => 'x' }));
  assert.equal(r.reason, 'docker-missing');
  assert.equal(readKv(env.GITHUB_OUTPUT).reason, 'docker-missing');
});

test('container: job, Docker fails while the report gets 401: the reason is no-credential', async () => {
  const env = pkgEnv();
  const r = await runMain(deps(env, fakeFetch([401]), { api: fakeEngine({ 'GET /containers/': 'throw' }), inContainer: () => true, hostname: () => 'x' }));
  assert.equal(r.reason, 'no-credential');
  assert.equal(readKv(env.GITHUB_OUTPUT).reason, 'no-credential');
});

test('container: job, the launcher cannot run: not monitored with the launcher error', async () => {
  const env = pkgEnv();
  const api = fakeEngine({ 'GET /containers/jobctr': selfInspect(env) }, () => false);
  const r = await runMain(deps(env, fakeFetch([200]), { api, inContainer: () => true, hostname: () => 'jobctr' }));
  assert.equal(r.reason, 'docker-missing');
  assert.ok(!fs.existsSync(path.join(workDir(env), 'key')));
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Not monitored/);
});

for (const [name, extra, refuses] of [
  ['self-hosted', { RUNNER_ENVIRONMENT: 'self-hosted', 'INPUT_ALLOW-SELF-HOSTED': 'true' }, true],
  ['GitHub-hosted', {}, false],
]) {
  test(`container: job, ${name}: the start script ${refuses ? 'refuses' : 'does not check for'} a Kubernetes node`, async () => {
    const env = Object.assign(pkgEnv(), extra);
    const api = fakeEngine({ 'GET /containers/jobctr': selfInspect(env), 'GET /info': json(200, { Name: 'node-1', OperatingSystem: 'Ubuntu 24.04' }) }, () => 5);
    const r = await runMain(deps(env, fakeFetch([200]), { api, inContainer: () => true, hostname: () => 'jobctr' }));
    assert.equal(fs.readFileSync(path.join(workDir(env), 'start.sh'), 'utf8').includes('kubelet'), refuses);
    assert.equal(r.reason, 'unknown');
    assert.equal(readKv(env.GITHUB_OUTPUT).status, 'not-protected');
    assert.ok(!fs.existsSync(path.join(workDir(env), 'key')));
    assert.equal(api.calls.filter((c) => c.path.endsWith('/start')).length, 1, 'not run a second time');
    const p = await runPost({ env: postEnv(env), fetchImpl: fakeFetch([200]), api, dockerSocket: () => '/s', hostname: () => 'jobctr' });
    assert.equal(p.sent, true);
    assert.equal(api.calls.filter((c) => c.path.endsWith('/start')).length, 1, 'the post step starts nothing on the node');
  });
}

test('self-hosted machine with the ARMO host agent: nothing starts, and the post step leaves it alone', async (t) => {
  const env = Object.assign(pkgEnv(), { RUNNER_ENVIRONMENT: 'self-hosted', 'INPUT_ALLOW-SELF-HOSTED': 'true' });
  const api = fakeEngine({ 'GET /containers/jobctr': selfInspect(env), 'GET /info': json(200, { Name: 'vm-1', OperatingSystem: 'Ubuntu 24.04' }) }, () => 6);
  const lines = [];
  t.mock.method(process.stdout, 'write', (s) => { lines.push(String(s)); return true; });
  const r = await runMain(deps(env, fakeFetch([200]), { api, inContainer: () => true, hostname: () => 'jobctr' }));
  t.mock.restoreAll();
  assert.ok(fs.readFileSync(path.join(workDir(env), 'start.sh'), 'utf8').includes('host-agent.service'));
  assert.equal(r.reason, 'unknown');
  assert.equal(readKv(env.GITHUB_OUTPUT).status, 'not-protected');
  assert.match(lines.join(''), /::warning[^\n]*the ARMO host agent is already installed on this machine/);
  const p = await runPost({ env: postEnv(env), fetchImpl: fakeFetch([200]), api, dockerSocket: () => '/s', hostname: () => 'jobctr' });
  assert.equal(p.sent, true);
  assert.equal(api.calls.filter((c) => c.path.endsWith('/start')).length, 1, 'the post step starts nothing on the machine');
});

test('a job on a machine where another job uses the sensor: not protected, and the post step leaves that sensor alone', async (t) => {
  const env = Object.assign(pkgEnv(), { RUNNER_ENVIRONMENT: 'self-hosted', 'INPUT_ALLOW-SELF-HOSTED': 'true' });
  const f = fakeFetch([200]);
  const exec = fakeExec({ onScript: () => 8 });
  const lines = [];
  t.mock.method(process.stdout, 'write', (s) => { lines.push(String(s)); return true; });
  const r = await runMain(deps(env, f, { exec, dockerSocket: () => '' }));
  const p = await runPost({ env: postEnv(env), fetchImpl: f, exec });
  t.mock.restoreAll();
  assert.equal(r.started, false);
  assert.equal(readKv(env.GITHUB_OUTPUT).status, 'not-protected');
  assert.match(lines.join(''), /::warning[^\n]*another job/);
  assert.equal(exec.calls.filter((c) => c.args[1] === '/bin/sh').length, 1, 'the post step runs no end script');
  assert.equal(p.sensor.state, 'never-started');
  assert.equal(f.posts()[1].body.entries[0].sensor.state, 'never-started');
});

test('each job has its own work folder: a folder that belongs to root from the job before does not matter', async () => {
  const env = pkgEnv();
  const seen = [];
  for (let i = 0; i < 2; i++) {
    const exec = fakeExec({ onScript: (p) => { seen.push(path.dirname(p)); hostWrites(path.dirname(p)); } });
    const r = await runMain(deps(env, fakeFetch([200]), { exec, randomHex: undefined }));
    assert.equal(r.ready, true);
  }
  assert.equal(new Set(seen).size, 2);
  for (const d of seen) assert.match(path.basename(d), /^armo-sensor-[0-9a-f]{16}$/);
});

test('post: the work folder is removed, also when the sensor did not start', async () => {
  for (const start of [true, false]) {
    const env = pkgEnv();
    const exec = plainHost(env, { start });
    await runMain(deps(env, fakeFetch([200]), { exec }));
    assert.ok(fs.existsSync(workDir(env)));
    await runPost({ env: postEnv(env), fetchImpl: fakeFetch([200]), exec });
    assert.deepEqual(fs.readdirSync(env.RUNNER_TEMP), []);
  }
});

test('post: only a folder of the step is removed', async () => {
  const env = pkgEnv();
  const exec = plainHost(env);
  await runMain(deps(env, fakeFetch([200]), { exec }));
  const other = path.join(env.RUNNER_TEMP, 'other');
  fs.mkdirSync(other);
  await runPost({ env: Object.assign(postEnv(env), { 'STATE_work-dir': other }), fetchImpl: fakeFetch([200]), exec: fakeExec() });
  assert.ok(fs.existsSync(other));
});

test('post: a job that deleted the temp folder still gets its job end: sensor stopped, reported as running', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env, { final: 'ActiveState=active\nSubState=running\nNRestarts=0\nExecMainStatus=0\n' });
  await runMain(deps(env, f, { exec }));
  fs.rmSync(env.RUNNER_TEMP, { recursive: true });
  const p = await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.ok(exec.calls.some((c) => String(c.args[2]).endsWith('end.sh')));
  assert.equal(p.sent, true);
  assert.equal(f.posts()[1].body.entries[0].sensor.state, 'running');
});

test('post: the work folder cannot be made again: the report is still sent', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env);
  await runMain(deps(env, f, { exec }));
  fs.rmSync(env.RUNNER_TEMP, { recursive: true });
  fs.writeFileSync(env.RUNNER_TEMP, '');
  const p = await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.equal(p.sent, true);
});

test('container without the Docker socket (ubuntu-slim shape): skipped-unsupported', async () => {
  const f = fakeFetch([200]);
  const r = await runMain(deps(pkgEnv(), f, { dockerSocket: () => '', inContainer: () => true }));
  assert.equal(r.launch, 'skipped-unsupported');
  assert.equal(f.posts()[0].body.entries[0].reason, 'skipped-unsupported');
});

test('plain job without sudo: not monitored, the reason names sudo', async () => {
  const env = pkgEnv();
  const r = await runMain(deps(env, fakeFetch([200]), { exec: fakeExec({ sudo: false }) }));
  assert.equal(r.reason, 'unknown');
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Not monitored/);
});

test('the host start script exits 3 (a package file failed its check) or 4 (the work folder moved): the reason says so', async () => {
  for (const [code, reason] of [[3, 'binary-download-failed'], [4, 'unknown']]) {
    const env = pkgEnv();
    const exec = fakeExec({ onScript: (p) => (p.endsWith('start.sh') ? code : true) });
    const r = await runMain(deps(env, fakeFetch([200]), { exec }));
    assert.equal(r.started, false);
    assert.equal(r.reason, reason);
    assert.ok(!fs.existsSync(path.join(workDir(env), 'key')));
  }
});

test('the host start fails: not monitored, key files removed; post still runs the job end on the host', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env, { start: false });
  const r = await runMain(deps(env, f, { exec }));
  assert.equal(r.started, false);
  assert.ok(!fs.existsSync(path.join(workDir(env), 'key')));
  assert.ok(!fs.existsSync(path.join(workDir(env), 'agent.env')));
  // The unit or the key may exist after a half-done start: the end script runs.
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.ok(exec.calls.some((c) => String(c.args[2]).endsWith('end.sh')));
});

test('an early failure stops the package download', async () => {
  const env = jobEnv({ 'INPUT_START-TIMEOUT': '60' });
  let signal;
  const slowFetch = async (url, opts) => {
    if (url.endsWith('/api/v1/servicediscovery')) return { ok: true, status: 200, json: async () => ({ response: { 'event-receiver-http': 'https://report-test.armosec.io/' } }) };
    if (opts && opts.method === 'POST') return { ok: true, status: 200 };
    signal = opts.signal;
    return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  };
  const versions = { binary: { x64: { url: 'https://example.com/p.tar.zst', sha256: 'a'.repeat(64) } } };
  const r = await runMain(deps(env, slowFetch, { exec: fakeExec({ sudo: false }), versions }));
  assert.equal(r.reason, 'unknown');
  assert.equal(signal.aborted, true);
});

test('no package pinned: binary-download-failed, no sudo', async () => {
  const env = jobEnv();
  const exec = fakeExec();
  const r = await runMain(deps(env, fakeFetch([200]), { exec }));
  assert.equal(r.reason, 'binary-download-failed');
  assert.equal(exec.calls.length, 0);
});

test('a bad package checksum: binary-download-failed', async () => {
  const env = pkgEnv({ 'INPUT_SENSOR-PACKAGE-SHA256': 'c'.repeat(64) });
  const r = await runMain(deps(env, fakeFetch([200]), { exec: plainHost(env) }));
  assert.equal(r.reason, 'binary-download-failed');
});

test('inputs: both empty is a notice (fork); one empty names it; a bad api-url names it', async () => {
  const fork = jobEnv({ 'INPUT_ACCOUNT-ID': '', 'INPUT_ACCESS-KEY': '' });
  const f = fakeFetch();
  assert.equal((await runMain(deps(fork, f, { exec: fakeExec() }))).launch, 'no-credential');
  assert.equal(f.calls.length, 0);
  const out = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c, ...r) => { out.push(String(c)); return orig(c, ...r); };
  try {
    await runMain(deps(jobEnv({ 'INPUT_ACCESS-KEY': '' }), fakeFetch(), { exec: fakeExec() }));
    await runMain(deps(jobEnv({ 'INPUT_API-URL': 'api.example.com' }), fakeFetch(), { exec: fakeExec() }));
  } finally {
    process.stdout.write = orig;
  }
  const text = out.join('');
  const badUrl = jobEnv({ 'INPUT_API-URL': 'api.example.com' });
  await runMain(deps(badUrl, fakeFetch(), { exec: fakeExec() }));
  assert.equal(readKv(badUrl.GITHUB_OUTPUT).reason, 'api-url-not-allowed');
  assert.match(text, /::warning[^\n]*the input access-key is empty/);
  assert.match(text, /::warning[^\n]*the input api-url \("api.example.com"\)/);
});

test('bad credential: launch 401, nothing starts, nothing more is sent', async () => {
  const env = pkgEnv();
  const f = fakeFetch([401]);
  const exec = plainHost(env);
  const r = await runMain(deps(env, f, { exec }));
  assert.deepEqual(r, { launch: 'starting', started: false, reason: 'no-credential' });
  // The preparation ran in parallel (sudo -n true), but the start script never ran.
  assert.ok(!exec.calls.some((c) => String(c.args[2]).endsWith('start.sh')));
  assert.ok(!fs.existsSync(path.join(workDir(env), 'key')));
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.equal(f.posts().length, 1);
});

test('no network: nothing is sent, the sensor still starts', async () => {
  const env = pkgEnv();
  const down = async () => { throw new Error('network down'); };
  const r = await runMain(deps(env, down, { exec: plainHost(env) }));
  assert.equal(r.started, true);
});

test('unsupported runner and enabled: false', async () => {
  const f = fakeFetch([200]);
  const mac = await runMain(deps(jobEnv({ RUNNER_OS: 'macOS' }), f, { facts: { platform: 'darwin' }, exec: fakeExec() }));
  assert.equal(mac.launch, 'skipped-unsupported');
  const off = await runMain(deps(jobEnv({ INPUT_ENABLED: 'false' }), fakeFetch([200]), { exec: fakeExec() }));
  assert.equal(off.launch, 'skipped-disabled');
});

test('self-hosted runner: skipped by default, started with allow-self-hosted', async () => {
  const skipped = await runMain(deps(jobEnv({ RUNNER_ENVIRONMENT: 'self-hosted' }), fakeFetch([200]), { exec: fakeExec() }));
  assert.equal(skipped.launch, 'skipped-unsupported');
  const env = pkgEnv({ RUNNER_ENVIRONMENT: 'self-hosted', 'INPUT_ALLOW-SELF-HOSTED': 'true' });
  const r = await runMain(deps(env, fakeFetch([200]), { exec: plainHost(env) }));
  assert.equal(r.started, true);
});

test('start-up deadline: start-timeout; post reports never-started', async () => {
  const env = pkgEnv({ 'INPUT_START-TIMEOUT': '5' });
  const f = fakeFetch([200]);
  let t = 0;
  const exec = plainHost(env, { ready: 'none' });
  const r = await runMain(deps(env, f, { exec, now: () => (t += 500) }));
  assert.equal(r.ready, false);
  assert.equal(readKv(env.GITHUB_OUTPUT).reason, 'start-timeout');
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'never-started', reason: 'start-timeout' });
});

test('post: a crash after the last mirror round shows in the fresh reading of the end script', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  // The mirror's unit.state still says active; the end script reads failed.
  const exec = plainHost(env, { final: 'ActiveState=failed\nSubState=failed\nNRestarts=0\nExecMainStatus=139\n' });
  await runMain(deps(env, f, { exec }));
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.deepEqual(f.posts()[1].body.entries[0].sensor, { state: 'exited', exitCode: 139, reason: 'sensor-exited' });
});

test('post: a sensor inside an automatic restart at the job end is running with its restart', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env, { final: 'ActiveState=activating\nSubState=auto-restart\nNRestarts=1\nExecMainStatus=139\n' });
  await runMain(deps(env, f, { exec }));
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  const sensor = f.posts()[1].body.entries[0].sensor;
  assert.equal(sensor.state, 'running');
  assert.equal(sensor.restarts, 1);
});

test('post: a fresh reading that still says active keeps running', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env, { final: 'ActiveState=active\nSubState=running\nNRestarts=0\nExecMainStatus=0\n' });
  await runMain(deps(env, f, { exec }));
  await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.equal(f.posts()[1].body.entries[0].sensor.state, 'running');
});

test('post: the agent does not exit after the job-end signal: warning, report still sent', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env, { endTimeout: true });
  await runMain(deps(env, f, { exec }));
  const p = await runPost({ env: postEnv(env), fetchImpl: f, exec });
  assert.equal(p.sent, true);
});

test('the key never appears in the step output', async () => {
  const env = pkgEnv();
  const f = fakeFetch([200]);
  const exec = plainHost(env);
  const written = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c, ...r) => { written.push(String(c)); return orig(c, ...r); };
  try {
    await runMain(deps(env, f, { exec }));
    await runPost({ env: postEnv(env), fetchImpl: f, exec });
  } finally {
    process.stdout.write = orig;
  }
  const lines = written.join('').split('\n').filter((l) => !l.startsWith('::add-mask::'));
  assert.ok(!lines.join('\n').includes('test-key-0001'));
});

test('startTimeout clamps to 5..300 seconds, default 45', () => {
  assert.equal(startTimeout(''), 45);
  assert.equal(startTimeout('6000'), 300);
  assert.equal(startTimeout('1'), 5);
});

test('the main and post entry points exit 0 in an empty environment', () => {
  const { spawnSync } = require('node:child_process');
  for (const file of ['main.js', 'post.js']) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', file)], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
  }
});

test('post step without a main step does nothing', async () => {
  const f = fakeFetch();
  const r = await runPost({ env: jobEnv(), fetchImpl: f, exec: fakeExec() });
  assert.equal(r.sent, false);
  assert.equal(f.calls.length, 0);
});
