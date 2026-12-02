'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sensor = require('../src/sensor');
const docker = require('../src/docker');
const { fakeEngine, statusArchive, json } = require('./helpers');

test('tar round trip: one root-only file', () => {
  const tar = docker.tarOneFile('access-key', 'k-123', 0o400);
  assert.equal(tar.length % 512, 0);
  assert.equal(docker.untarFirstFile(tar).toString(), 'k-123');
  assert.equal(tar.subarray(100, 107).toString(), '0000400');
});

test('splitRef handles digest, tag and none', () => {
  assert.deepEqual(sensor.splitRef('quay.example.com/a/b@sha256:' + '2'.repeat(64)), { fromImage: 'quay.example.com/a/b', tag: 'sha256:' + '2'.repeat(64) });
  assert.deepEqual(sensor.splitRef('quay.example.com:5000/a/b:1.2'), { fromImage: 'quay.example.com:5000/a/b', tag: '1.2' });
  assert.deepEqual(sensor.splitRef('busybox'), { fromImage: 'busybox', tag: 'latest' });
});

test('ping reports a missing socket', async () => {
  assert.equal((await sensor.ping(fakeEngine())).ok, true);
  const r = await sensor.ping(fakeEngine({ 'GET /_ping': 'throw' }));
  assert.deepEqual(r, { ok: false, detail: 'ENOENT' });
});

test('prepareImage loads an archive and reports the image ID', async () => {
  const api = fakeEngine();
  const r = await sensor.prepareImage(api, { archive: '/tmp/a.tar.gz' });
  assert.deepEqual(r, { ok: true, image: 'host-agent:test', sensorRef: 'sha256:' + '1'.repeat(64), noId: false });
  assert.equal(api.calls[0].opts.file, '/tmp/a.tar.gz');
});

test('prepareImage keeps the pinned digest as the sensor ref', async () => {
  const pinned = 'quay.example.com/sensor@sha256:' + '2'.repeat(64);
  const r = await sensor.prepareImage(fakeEngine(), { image: pinned });
  assert.equal(r.sensorRef, 'sha256:' + '2'.repeat(64));
});

test('prepareImage reports a pull error from the stream', async () => {
  const api = fakeEngine({ 'POST /images/create': { status: 200, body: Buffer.from('{"error":"unauthorized"}\n') } });
  assert.deepEqual(await sensor.prepareImage(api, { image: 'x:1' }), { ok: false, reason: 'image-pull-failed', detail: 'unauthorized' });
});

test('createBody: flags of the documented image, init, no restart, key volume, explicit env', () => {
  const b = sensor.createBody('img:1', { A: '1', EMPTY: '', MISSING: undefined });
  assert.deepEqual(b.Env, ['A=1']);
  const h = b.HostConfig;
  assert.equal(h.Privileged, true);
  assert.equal(h.PidMode, 'host');
  assert.equal(h.NetworkMode, 'host');
  assert.equal(h.ReadonlyRootfs, true);
  assert.equal(h.Init, true);
  assert.equal(h.RestartPolicy, undefined);
  assert.ok(h.Mounts.some((m) => m.Type === 'volume' && m.Target === '/run/armo-key'));
  assert.ok(h.Mounts.some((m) => m.Source === '/var/run/docker.sock' && m.ReadOnly));
  assert.deepEqual(h.Binds, ['/run/armo:/run/armo']);
});

test('startContainer copies the key as a root-only file and never puts it in Env', async () => {
  const api = fakeEngine();
  const r = await sensor.startContainer(api, { image: 'img:1', env: { ARMO_KEY_FILE: sensor.KEY_FILE }, accessKey: 'secret-value' });
  assert.equal(r.ok, true);
  const create = api.calls.find((c) => c.path.startsWith('/containers/create'));
  assert.ok(!JSON.stringify(create.opts.json).includes('secret-value'));
  const put = api.calls.find((c) => c.method === 'PUT');
  assert.equal(put.path, '/containers/abcdef1234567890abcdef/archive?path=%2Frun%2Farmo-key');
  assert.equal(docker.untarFirstFile(put.opts.buffer).toString(), 'secret-value');
});

test('startContainer: a name conflict fails open with a reason', async () => {
  const api = fakeEngine({ 'POST /containers/create': json(409, { message: 'Conflict. The container name is in use' }) });
  const r = await sensor.startContainer(api, { image: 'img:1', env: {}, accessKey: 'k' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /409/);
});

test('inspectContainer: a restarting container is not running; a 404 does not exist', async () => {
  const r = await sensor.inspectContainer(fakeEngine({ 'GET /containers/armo-sensor/json': json(200, { State: { Running: true, Restarting: true, ExitCode: 1 } }) }));
  assert.deepEqual([r.exists, r.running, r.exitCode], [true, false, 1]);
  const gone = await sensor.inspectContainer(fakeEngine({ 'GET /containers/armo-sensor/json': json(404, {}) }));
  assert.equal(gone.exists, false);
  const slow = await sensor.inspectContainer(fakeEngine({ 'GET /containers/armo-sensor/json': 'throw' }));
  assert.equal(slow.timedOut, true);
});

test('waitReady: the status file wins over the log line', async () => {
  const api = fakeEngine({ 'GET /containers/armo-sensor/archive': statusArchive({ state: 'ready', readyAt: 't' }), 'GET /containers/armo-sensor/logs': { status: 200, body: Buffer.from('x') } });
  const r = await sensor.waitReady(api, { deadlineAt: Date.now() + 1000, pollMs: 1 });
  assert.equal(r.ready, true);
});

test('waitReady: status error probes-failed', async () => {
  const api = fakeEngine({ 'GET /containers/armo-sensor/archive': statusArchive({ state: 'error', error: 'probes-failed' }) });
  const r = await sensor.waitReady(api, { deadlineAt: Date.now() + 1000, pollMs: 1 });
  assert.deepEqual([r.ready, r.reason], [false, 'probes-failed']);
});

test('waitReady: no status file, the log line of an older agent', async () => {
  const r = await sensor.waitReady(fakeEngine(), { deadlineAt: Date.now() + 1000, pollMs: 1 });
  assert.equal(r.ready, true);
});

test('waitReady: exited, and the deadline', async () => {
  const exited = await sensor.waitReady(fakeEngine({ 'GET /containers/armo-sensor/json': json(200, { State: { Running: false, ExitCode: 3 } }) }), { deadlineAt: Date.now() + 1000, pollMs: 1 });
  assert.deepEqual([exited.reason, exited.exitCode], ['sensor-exited', 3]);
  const late = await sensor.waitReady(fakeEngine({ 'GET /containers/armo-sensor/logs': { status: 200, body: Buffer.from('starting') } }), { deadlineAt: Date.now() + 30, pollMs: 5 });
  assert.equal(late.reason, 'start-timeout');
  const slow = await sensor.waitReady(fakeEngine({ 'GET /containers/armo-sensor/json': 'throw' }), { deadlineAt: Date.now() + 30, pollMs: 5 });
  assert.equal(slow.reason, 'start-timeout');
});

test('jobEnd sends SIGUSR1 and waits with the flush limit', async () => {
  const api = fakeEngine();
  const r = await sensor.jobEnd(api, 5000);
  assert.deepEqual([r.signalled, r.exited], [true, true]);
  assert.equal(api.calls[0].path, '/containers/armo-sensor/kill?signal=SIGUSR1');
  assert.equal(api.calls[1].opts.timeoutMs, 5000);
});

test('jobEnd: the agent does not exit in time', async () => {
  const r = await sensor.jobEnd(fakeEngine({ 'POST /containers/armo-sensor/wait': 'throw' }), 5000);
  assert.deepEqual([r.signalled, r.exited], [true, false]);
});

test('jobEnd: 409 means the agent already exited', async () => {
  const r = await sensor.jobEnd(fakeEngine({ 'POST /containers/armo-sensor/kill': json(409, { message: 'is not running' }) }), 5000);
  assert.deepEqual([r.signalled, r.exited], [true, true]);
});

test('readStatus: 404 is ABSENT, other errors are unknown', async () => {
  assert.equal(await sensor.readStatus(fakeEngine()), sensor.ABSENT);
  assert.equal(await sensor.readStatus(fakeEngine({ 'GET /containers/armo-sensor/archive': { status: 500, body: Buffer.alloc(0) } })), undefined);
  assert.equal(await sensor.readStatus(fakeEngine({ 'GET /containers/armo-sensor/archive': 'throw' })), undefined);
});

test('waitReady: no log fallback when the status file exists but is not readable', async () => {
  const api = fakeEngine({ 'GET /containers/armo-sensor/archive': { status: 500, body: Buffer.alloc(0) } });
  const r = await sensor.waitReady(api, { deadlineAt: Date.now() + 30, pollMs: 5 });
  assert.equal(r.reason, 'start-timeout');
  assert.ok(!api.calls.some((c) => c.path.includes('/logs')));
});

test('cleanup removes the container and the key volume', async () => {
  const api = fakeEngine();
  assert.deepEqual(await sensor.cleanup(api), { container: true, key: true });
  assert.ok(api.calls.some((c) => c.method === 'DELETE' && c.path.startsWith('/volumes/armo-sensor-key')));
});
