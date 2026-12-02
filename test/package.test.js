'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pkg = require('../src/package');
const { makePackage, PKG_FILES } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'unpack-'));
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

test('packageFor: a test file, a pinned package, or nothing', () => {
  const s = 'a'.repeat(64);
  assert.deepEqual(pkg.packageFor('x64', {}, '/tmp/p.tar.zst'), { file: '/tmp/p.tar.zst', sha256: undefined, format: 'zst' });
  const pin = { binary: { x64: { url: 'https://example.com/p.tar.zst', sha256: s } } };
  assert.equal(pkg.packageFor('x64', pin, '/tmp/p.tar.zst').sha256, s);
  assert.equal(pkg.packageFor('x64', pin, '/tmp/p.tar.gz').sha256, undefined);
  assert.equal(pkg.packageFor('x64', pin, '/tmp/p.tar.zst', 'c'.repeat(64)).sha256, 'c'.repeat(64));
  assert.deepEqual(pkg.packageFor('x64', { binary: { x64: { url: 'https://example.com/p.tar.zst', sha256: s } } }), { url: 'https://example.com/p.tar.zst', sha256: s, format: 'zst' });
  assert.equal(pkg.packageFor('arm64', { binary: { x64: { url: 'https://example.com/p', sha256: s } } }), undefined);
  assert.equal(pkg.packageFor('x64', { binary: { x64: { url: 'https://example.com/p', sha256: 'short' } } }), undefined);
});

for (const format of ['zst', 'gz']) {
  test(`fetchAndUnpack: a .tar.${format} unpacks in one stream and the checksum is checked`, async () => {
    const p = makePackage(format);
    const dir = tmp();
    const r = await pkg.fetchAndUnpack({ file: p, sha256: sha(p), format }, dir, undefined, 5000);
    assert.equal(r.ok, true, r.detail);
    for (const [name, content] of Object.entries(PKG_FILES)) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), content);
    assert.equal(fs.statSync(path.join(dir, 'host-agent')).mode & 0o111, 0o111);
  });
}

test('fetchAndUnpack: a wrong checksum fails', async () => {
  const p = makePackage('zst');
  const r = await pkg.fetchAndUnpack({ file: p, sha256: 'b'.repeat(64), format: 'zst' }, tmp(), undefined, 5000);
  assert.deepEqual([r.ok, r.reason, r.detail], [false, 'binary-download-failed', 'checksum mismatch']);
});

test('fetchAndUnpack: from a URL, streamed', async () => {
  const p = makePackage('zst');
  const body = fs.readFileSync(p);
  const fetchImpl = async () => new Response(body, { status: 200 });
  const r = await pkg.fetchAndUnpack({ url: 'https://example.com/p.tar.zst', sha256: sha(p), format: 'zst' }, tmp(), fetchImpl, 5000);
  assert.equal(r.ok, true, r.detail);
  const http = await pkg.fetchAndUnpack({ url: 'http://example.com/p', sha256: sha(p), format: 'zst' }, tmp(), fetchImpl, 5000);
  assert.equal(http.ok, false);
});

test('fetchAndUnpack: a missing file in the package fails', async () => {
  const p = makePackage('zst', { 'host-agent': 'x', 'config.json': '{}' });
  const r = await pkg.fetchAndUnpack({ file: p, format: 'zst' }, tmp(), undefined, 5000);
  assert.deepEqual([r.ok, r.detail], [false, 'the package has no ig-config.yaml']);
});

test('tar: a link or an unsafe path is refused', async () => {
  const link = Buffer.alloc(512, 0);
  link.write('config.json', 0);
  link.write('0000644\0', 100);
  link.write('00000000000\0', 124);
  link.write('2', 156); // symlink
  link.write('/etc/shadow', 157);
  const p = makePackage('zst', { 'host-agent': 'x', 'ig-config.yaml': 'a' }, [link]);
  const r = await pkg.fetchAndUnpack({ file: p, format: 'zst' }, tmp(), undefined, 5000);
  assert.equal(r.ok, false);
  assert.match(r.detail, /link or a special file/);
  assert.equal(pkg.safeName('../x'), undefined);
  assert.equal(pkg.safeName('/etc/x'), undefined);
  assert.equal(pkg.safeName('./host-agent'), 'host-agent');
});

test('fetchAndUnpack: a broken stream fails, does not throw', async () => {
  const dir = tmp();
  const bad = path.join(dir, 'bad.tar.zst');
  fs.writeFileSync(bad, 'not zstd');
  const r = await pkg.fetchAndUnpack({ file: bad, format: 'zst' }, path.join(dir, 'out'), undefined, 5000);
  assert.equal(r.ok, false);
});
