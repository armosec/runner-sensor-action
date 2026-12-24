'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const report = require('../src/report');
const { fakeFetch } = require('./helpers');

const base = { receiverUrl: 'https://report.example.com', customerGuid: 'acct', accessKey: 'key', message: { a: 1 } };

test('discoverReceiver reads event-receiver-http', async () => {
  const f = fakeFetch();
  assert.equal(await report.discoverReceiver('api-test.armosec.io', f, 1000), 'https://report-test.armosec.io');
  assert.equal(f.calls[0].url, 'https://api-test.armosec.io/api/v1/servicediscovery');
});

test('discoverReceiver refuses a receiver outside the ARMO domain', async () => {
  const other = async () => ({ ok: true, status: 200, json: async () => ({ response: { 'event-receiver-http': 'https://report.example.com' } }) });
  await assert.rejects(report.discoverReceiver('api-test.armosec.io', other, 1000), /not an ARMO host/);
  const us = async () => ({ ok: true, status: 200, json: async () => ({ response: { 'event-receiver-http': 'https://cloud-report.us.armosec.io' } }) });
  assert.equal(await report.discoverReceiver('api.us.armosec.io', us, 1000), 'https://cloud-report.us.armosec.io');
});

test('apiHostPort keeps only the host and port', () => {
  assert.equal(report.apiHostPort('https://u@api.armosec.io/x?y=1'), 'api.armosec.io');
  assert.equal(report.apiHostPort('API.armosec.io:8443'), 'api.armosec.io:8443');
  assert.equal(report.apiHostPort('api-dev.armosec.io/'), 'api-dev.armosec.io');
  // WHATWG URL reads a backslash as a slash: the host stays the ARMO host.
  assert.equal(report.apiHostPort('https://api.armosec.io\\@example.com'), 'api.armosec.io');
});

test('apiHostAllowed: ARMO API hosts over https only', () => {
  for (const ok of ['api.armosec.io', 'api.us.armosec.io', 'https://api.us.armosec.io/', 'API.US.ARMOSEC.IO', 'api-dev.armosec.io', 'api-stage.armosec.io', 'https://api.armosec.io/', 'API.ARMOSEC.IO']) {
    assert.equal(report.apiHostAllowed(ok), true, ok);
  }
  for (const bad of ['api.example.com', 'http://api.armosec.io', 'api.armosec.io.example.com', 'evilapi.armosec.io', '', 'cloud-report.armosec.io', 'api.armosec.io@example.com', 'ftp://api.armosec.io',
    // The region is one plain label between api and armosec.io, never another host.
    'api.us.armosec.io.example.com', 'evilapi.us.armosec.io', 'http://api.us.armosec.io', 'api.us.armosec.io@example.com', 'cloud-report.us.armosec.io',
    'us.armosec.io', 'api..armosec.io', 'api.-us.armosec.io', 'api.us-.armosec.io', 'api.a.b.armosec.io', 'api.us.evilarmosec.io', 'api.usarmosec.io', 'api.us.armosec.io.']) {
    assert.equal(report.apiHostAllowed(bad), false, bad);
  }
});

test('discoverReceiver refuses plain http', async () => {
  await assert.rejects(report.discoverReceiver('http://api.example.com', fakeFetch(), 1000), /not https/);
  const httpReceiver = async () => ({ ok: true, status: 200, json: async () => ({ response: { 'event-receiver-http': 'http://report.example.com' } }) });
  await assert.rejects(report.discoverReceiver('api.example.com', httpReceiver, 1000), /not https/);
});

test('errorCode never returns the raw message of a fetch error', () => {
  const err = new TypeError('Failed to parse URL from https://report.example.com/x?customerGUID=secret');
  assert.equal(report.errorCode(err), 'TypeError');
  const net = new TypeError('fetch failed');
  net.cause = { code: 'ENOTFOUND' };
  assert.equal(report.errorCode(net), 'ENOTFOUND');
});

test('send posts to the monitored units endpoint with the key in a header', async () => {
  const f = fakeFetch([200]);
  const res = await report.send(Object.assign({ fetchImpl: f }, base));
  assert.deepEqual(res, { ok: true, status: 200, stop: false });
  const [p] = f.posts();
  assert.equal(p.url, 'https://report.example.com/cloud/v1/monitoredUnits?customerGUID=acct');
  assert.equal(p.headers['X-API-KEY'], 'key');
  assert.deepEqual(p.body, { a: 1 });
  assert.equal(f.calls.at(-1).opts.redirect, 'error');
});

test('send retries once after an error', async () => {
  const f = fakeFetch([503, 200]);
  const res = await report.send(Object.assign({ fetchImpl: f }, base));
  assert.equal(res.ok, true);
  assert.equal(f.posts().length, 2);
});

test('send gives up after one retry and never throws', async () => {
  const f = fakeFetch(['throw']);
  const res = await report.send(Object.assign({ fetchImpl: f }, base));
  assert.equal(res.ok, false);
  assert.equal(f.posts().length, 2);
});

for (const status of [401, 402, 403]) {
  test(`send stops at once on ${status}`, async () => {
    const f = fakeFetch([status]);
    const res = await report.send(Object.assign({ fetchImpl: f }, base));
    assert.equal(res.stop, true);
    assert.equal(f.posts().length, 1);
  });
}

test('send respects the time limit', async () => {
  const slow = async (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
  });
  const t0 = Date.now();
  const res = await report.send(Object.assign({ fetchImpl: slow, timeLimitMs: 200 }, base));
  assert.equal(res.ok, false);
  assert.ok(Date.now() - t0 < 1500);
});

test('launch and report entries match the message shape', () => {
  const ci = { provider: 'github', github: { runId: 1 } };
  const launch = report.launchEntry({ reason: 'starting', unitId: 'u', launchedAt: 't', action: { version: 'v0.1.0' }, ci });
  assert.deepEqual(launch, {
    type: 'launch', reason: 'starting', unit: { kind: 'host-job', id: 'u' }, launchedAt: 't', action: { version: 'v0.1.0' }, ci,
  });
  const rep = report.reportEntry({ unitId: 'u', reportedAt: 't', action: { version: 'v0.1.0', ref: 'abc' }, sensor: { state: 'exited', exitCode: 2, reason: 'sensor-exited' }, ci });
  assert.deepEqual(rep.sensor, { state: 'exited', exitCode: 2, reason: 'sensor-exited' });
  assert.equal(rep.type, 'report');
  assert.equal(rep.reason, 'job-end');
  const env = report.envelope({ actionVersion: 'v0.1.0', stepStartedAt: 's', node: 'n', now: 'x', entry: launch });
  assert.equal(env.sender, 'action');
  assert.equal(env.intervalSeconds, 0);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.clusterName, undefined);
});
