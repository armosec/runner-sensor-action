'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { buildPin, parseSums, BASE } = require('../scripts/update-sensor-pin');
const { makePackage } = require('./helpers');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// A fake public host: SHA256SUMS plus the two packages of v0.0.7.
function host({ sums, packages }) {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url === `${BASE}/v0.0.7/SHA256SUMS`) return new Response(sums);
    const name = url.slice(`${BASE}/v0.0.7/`.length);
    if (packages[name]) return new Response(packages[name]);
    return new Response('', { status: 404 });
  };
  return { fetchImpl, seen };
}

function goodRelease() {
  const amd = fs.readFileSync(makePackage('gz'));
  const arm = fs.readFileSync(makePackage('gz'));
  const packages = {
    'host-agent-runner_0.0.7_linux_amd64.tar.gz': amd,
    'host-agent-runner_0.0.7_linux_arm64.tar.gz': arm,
  };
  const sums = Object.entries(packages).map(([n, b]) => `${sha(b)}  ${n}`).join('\n') + '\n';
  return { sums, packages, amd, arm };
}

test('the pin points at both public packages with their checksums', async () => {
  const r = goodRelease();
  const pin = await buildPin('v0.0.7', host(r).fetchImpl);
  assert.deepEqual(pin.binary.x64, { url: `${BASE}/v0.0.7/host-agent-runner_0.0.7_linux_amd64.tar.gz`, sha256: sha(r.amd), format: 'gz' });
  assert.deepEqual(pin.binary.arm64, { url: `${BASE}/v0.0.7/host-agent-runner_0.0.7_linux_arm64.tar.gz`, sha256: sha(r.arm), format: 'gz' });
  assert.match(pin.binary.x64.url, /^https:\/\/package-distribution\.armosec\.io\//);
});

test('a package whose bytes do not match SHA256SUMS stops the update', async () => {
  const r = goodRelease();
  r.packages['host-agent-runner_0.0.7_linux_arm64.tar.gz'] = fs.readFileSync(makePackage('gz', { 'host-agent': 'other', 'config.json': '{}', 'ig-config.yaml': 'a' }));
  await assert.rejects(buildPin('v0.0.7', host(r).fetchImpl), /arm64.*checksum mismatch/);
});

test('a package without the required files stops the update', async () => {
  const r = goodRelease();
  const bad = fs.readFileSync(makePackage('gz', { 'host-agent': 'x', 'config.json': '{}' }));
  r.packages['host-agent-runner_0.0.7_linux_amd64.tar.gz'] = bad;
  r.sums = r.sums.replace(/^[0-9a-f]{64}(  host-agent-runner_0\.0\.7_linux_amd64)/m, `${sha(bad)}$1`);
  await assert.rejects(buildPin('v0.0.7', host(r).fetchImpl), /has no ig-config\.yaml/);
});

test('a package missing from SHA256SUMS stops the update', async () => {
  const r = goodRelease();
  r.sums = r.sums.split('\n').filter((l) => !l.includes('arm64')).join('\n');
  await assert.rejects(buildPin('v0.0.7', host(r).fetchImpl), /arm64\.tar\.gz is not in SHA256SUMS/);
});

test('a bad tag or a missing release is refused before any download of a package', async () => {
  await assert.rejects(buildPin('latest', async () => assert.fail('no fetch')), /bad release tag/);
  const { fetchImpl, seen } = host({ sums: '', packages: {} });
  const missing = async (url) => (url.endsWith('SHA256SUMS') ? new Response('', { status: 404 }) : fetchImpl(url));
  await assert.rejects(buildPin('v0.0.7', missing), /SHA256SUMS: HTTP 404/);
  assert.equal(seen.length, 0);
});

test('parseSums reads sha256sum lines and ignores anything else', () => {
  const h = 'a'.repeat(64);
  assert.deepEqual(parseSums(`${h}  one.tar.gz\n${h} *two.tar.gz\nnot a line\n${'A'.repeat(64)}  upper.tar.gz\n`), { 'one.tar.gz': h, 'two.tar.gz': h });
});
