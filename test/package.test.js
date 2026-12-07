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
    // The binary's own sha256, as written, for the root-side check.
    assert.equal(r.binSha, require('node:crypto').createHash('sha256').update(PKG_FILES['host-agent']).digest('hex'));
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

test('tar: the extractor refuses a path traversal, a hard link, and too much data; GNU long names and small chunks work', async () => {
  const { tarExtractor } = pkg;
  const { pipeline } = require('node:stream/promises');
  const { Readable } = require('node:stream');
  const { tarOf } = require('./helpers');
  const docker = require('../src/docker');
  const run = async (tar, limit, chunk) => {
    const dir = tmp();
    const parts = [];
    for (let i = 0; i < tar.length; i += chunk || tar.length) parts.push(tar.subarray(i, i + (chunk || tar.length)));
    const out = tarExtractor(dir, limit);
    try {
      await pipeline(Readable.from(parts), out);
      return { ok: true, dir, files: out.files };
    } catch (err) {
      return { ok: false, err: err.message };
    }
  };
  const header = (name, type, size) => {
    const h = docker.tarOneFile(name, Buffer.alloc(size || 0), 0o644).subarray(0, 512);
    h.write(type, 156);
    let sum = 0;
    h.fill(' ', 148, 156);
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return h;
  };
  assert.match((await run(tarOf({ '../evil': 'x' }))).err, /unsafe path/);
  assert.match((await run(Buffer.concat([header('hard', '1'), Buffer.alloc(1024)]))).err, /link or a special file/);
  assert.match((await run(tarOf({ big: 'x'.repeat(2000) }), 1000)).err, /larger than the limit/);
  const longName = 'd/'.repeat(80) + 'host-agent';
  const nameBuf = Buffer.from(longName + '\0');
  const gnu = Buffer.concat([header('././@LongLink', 'L', nameBuf.length), nameBuf, Buffer.alloc((512 - (nameBuf.length % 512)) % 512)]);
  const file = docker.tarOneFile('short', 'agent', 0o755).subarray(0, -1024);
  for (const chunk of [1, 7, 511, 513]) {
    const r = await run(Buffer.concat([gnu, file, Buffer.alloc(1024)]), undefined, chunk);
    assert.equal(r.ok, true, `chunk ${chunk}: ${r.err}`);
    assert.equal(fs.readFileSync(path.join(r.dir, longName), 'utf8'), 'agent');
  }
});

test('fetchAndUnpack: the caller can stop the download', async () => {
  const p = makePackage('zst');
  const body = fs.readFileSync(p);
  const fetchImpl = async (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    setTimeout(() => resolve(new Response(body)), 5000);
  });
  const stop = new AbortController();
  const t0 = Date.now();
  const pending = pkg.fetchAndUnpack({ url: 'https://example.com/p.tar.zst', format: 'zst' }, tmp(), fetchImpl, 10000, stop.signal);
  stop.abort();
  const r = await pending;
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 2000);
});

test('fetchAndUnpack: a broken stream fails, does not throw', async () => {
  const dir = tmp();
  const bad = path.join(dir, 'bad.tar.zst');
  fs.writeFileSync(bad, 'not zstd');
  const r = await pkg.fetchAndUnpack({ file: bad, format: 'zst' }, path.join(dir, 'out'), undefined, 5000);
  assert.equal(r.ok, false);
});
