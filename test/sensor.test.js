'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sensor = require('../src/sensor');
const { fakeDocker, healthyDocker } = require('./helpers');

test('runArgs passes values by name only', () => {
  const args = sensor.runArgs('img:1', ['X_API_KEY', 'CUSTOMERGUID']);
  assert.equal(args[0], 'run');
  assert.ok(args.includes('--privileged'));
  assert.ok(args.includes('--pid=host'));
  const i = args.indexOf('X_API_KEY');
  assert.equal(args[i - 1], '-e');
  assert.equal(args[args.length - 1], 'img:1');
  assert.ok(!args.some((a) => a.includes('=') && a.startsWith('X_API_KEY')));
});

test('startContainer puts secrets in the child env, not in the arguments', () => {
  const run = healthyDocker();
  const r = sensor.startContainer('img:1', { X_API_KEY: 'secret-value', EMPTY: '', MISSING: undefined }, run);
  assert.equal(r.ok, true);
  const call = run.calls[0];
  assert.ok(!call.args.join(' ').includes('secret-value'));
  assert.equal(call.env.X_API_KEY, 'secret-value');
  assert.ok(!call.args.includes('EMPTY'));
  assert.ok(!call.args.includes('MISSING'));
});

test('prepareImage loads an archive and reports the image ID', () => {
  const r = sensor.prepareImage({ archive: '/tmp/a.tar.gz' }, healthyDocker());
  assert.equal(r.ok, true);
  assert.equal(r.image, 'host-agent:test');
  assert.match(r.sensorRef, /^sha256:1{64}$/);
});

test('prepareImage keeps the pinned digest as the sensor ref', () => {
  const pinned = 'quay.example.com/sensor@sha256:' + '2'.repeat(64);
  const r = sensor.prepareImage({ image: pinned }, healthyDocker());
  assert.equal(r.sensorRef, 'sha256:' + '2'.repeat(64));
});

test('prepareImage reports a failed pull', () => {
  const r = sensor.prepareImage({ image: 'x' }, healthyDocker({ pull: { status: 1, stderr: 'denied\n' } }));
  assert.deepEqual(r, { ok: false, reason: 'image-pull-failed', detail: 'denied' });
});

test('prepareImage with nothing to start fails with a reason', () => {
  assert.equal(sensor.prepareImage({}, healthyDocker()).ok, false);
});

test('dockerAvailable reports a missing daemon', () => {
  const r = sensor.dockerAvailable(fakeDocker({ version: { status: 1, stderr: 'Cannot connect to the Docker daemon\n' } }));
  assert.equal(r.ok, false);
  assert.match(r.detail, /Cannot connect/);
});

test('waitReady returns ready when the log line appears', async () => {
  const r = await sensor.waitReady({ timeoutMs: 1000, pollMs: 1 }, healthyDocker());
  assert.equal(r.ready, true);
});

test('waitReady returns sensor-exited with the exit code', async () => {
  const run = healthyDocker({ inspect: { stdout: '{"Running":false,"ExitCode":3}|1\n' } });
  const r = await sensor.waitReady({ timeoutMs: 1000, pollMs: 1 }, run);
  assert.deepEqual([r.ready, r.reason, r.exitCode], [false, 'sensor-exited', 3]);
});

test('waitReady stops at the time limit', async () => {
  const run = healthyDocker({ logs: { stdout: 'starting\n' } });
  const r = await sensor.waitReady({ timeoutMs: 30, pollMs: 5 }, run);
  assert.deepEqual([r.ready, r.reason], [false, 'start-timeout']);
});

test('runArgs has no restart policy and binds the given socket', () => {
  const args = sensor.runArgs('img:1', [], '/run/docker.sock');
  assert.ok(!args.includes('--restart'));
  assert.ok(args.includes('type=bind,src=/run/docker.sock,dst=/run/docker.sock,readonly'));
});

test('inspectContainer: a restarting container is not running', () => {
  const r = sensor.inspectContainer(healthyDocker({ inspect: { stdout: '{"Running":true,"Restarting":true,"ExitCode":1}|3\n' } }));
  assert.deepEqual([r.running, r.exitCode, r.restarts], [false, 1, 3]);
});

test('waitReady: a slow docker inspect is not "exited"', async () => {
  const run = healthyDocker({ inspect: { status: null, timedOut: true }, logs: { stdout: 'starting\n' } });
  const r = await sensor.waitReady({ timeoutMs: 30, pollMs: 5 }, run);
  assert.deepEqual([r.ready, r.reason], [false, 'start-timeout']);
});

test('inspectContainer reads restarts', () => {
  const r = sensor.inspectContainer(healthyDocker({ inspect: { stdout: '{"Running":true}|2\n' } }));
  assert.deepEqual([r.exists, r.running, r.restarts], [true, true, 2]);
  assert.equal(sensor.inspectContainer(fakeDocker({ inspect: { status: 1 } })).exists, false);
});
