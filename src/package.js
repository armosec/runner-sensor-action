'use strict';
// The sensor package (plan 23.14): download, checksum and unpack in one
// stream, in Node, so the job image needs no zstd or tar. The package is a
// tar, compressed with zstd (.tar.zst) or gzip (.tar.gz), with host-agent,
// config.json and ig-config.yaml.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const REQUIRED = ['host-agent', 'config.json', 'ig-config.yaml'];
// The checksum is known only at the end of the stream, so a wrong or hostile
// package must not fill the runner's disk or memory before that.
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_NAME_BYTES = 4096;

// The pinned package for this CPU type, or a local test package.
// Returns { file } | { url, sha256 } (+ format) | undefined.
function packageFor(arch, versions, testFile, testSha256) {
  const b = versions && versions.binary && versions.binary[arch];
  if (testFile) {
    // A local copy of the pinned package is checked against the pin, unless
    // the test gives its own checksum.
    const pinned = b && formatOf(b.url) === formatOf(testFile) ? b.sha256 : undefined;
    return { file: testFile, sha256: testSha256 || pinned || undefined, format: formatOf(testFile) };
  }
  if (b && b.url && /^[0-9a-f]{64}$/.test(b.sha256 || '')) return { url: b.url, sha256: b.sha256, format: b.format || formatOf(b.url) };
  return undefined;
}

function formatOf(name) {
  return /\.zst$/i.test(String(name)) ? 'zst' : 'gz';
}

function readVersions(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return {};
  }
}

function octal(buf) {
  const s = buf.toString('ascii').replace(/\0.*$/s, '').trim();
  return s ? parseInt(s, 8) : 0;
}

// A safe relative path inside the target folder, or undefined.
function safeName(name) {
  const n = String(name).replace(/^\.\/+/, '');
  if (!n || n.startsWith('/') || n.split('/').includes('..')) return undefined;
  return n;
}

// A Writable that unpacks a tar stream into dir. Regular files and folders
// only: links and devices are refused, so the package cannot point the
// install at another file of the runner.
function tarExtractor(dir, maxTotal) {
  const limit = maxTotal || MAX_TOTAL_BYTES;
  let total = 0;
  let buf = Buffer.alloc(0);
  let file = null; // { fd, left, pad }
  let skip = 0; // bytes of a header extension to skip
  let longName = null;
  let gnuLong = null; // { left, chunks }
  let ended = false;
  const files = [];
  const fileSha = {};
  const next = () => {
    for (;;) {
      if (ended) return;
      if (file) {
        if (buf.length === 0) return;
        const n = Math.min(file.left, buf.length);
        if (n > 0) {
          fs.writeSync(file.fd, buf, 0, n);
          if (file.hash) file.hash.update(buf.subarray(0, n));
        }
        file.left -= n;
        buf = buf.subarray(n);
        if (file.left > 0) return;
        if (buf.length < file.pad) {
          file.pad -= buf.length;
          buf = Buffer.alloc(0);
          if (file.pad > 0) return;
        } else {
          buf = buf.subarray(file.pad);
        }
        fs.closeSync(file.fd);
        if (file.hash) fileSha[file.name] = file.hash.digest('hex');
        file = null;
        continue;
      }
      if (gnuLong) {
        const n = Math.min(gnuLong.left, buf.length);
        gnuLong.chunks.push(buf.subarray(0, n));
        gnuLong.left -= n;
        buf = buf.subarray(n);
        if (gnuLong.left > 0) return;
        longName = Buffer.concat(gnuLong.chunks).toString('utf8').replace(/\0.*$/s, '');
        skip = gnuLong.pad;
        gnuLong = null;
        continue;
      }
      if (skip > 0) {
        const n = Math.min(skip, buf.length);
        skip -= n;
        buf = buf.subarray(n);
        if (skip > 0) return;
        continue;
      }
      if (buf.length < 512) return;
      const h = buf.subarray(0, 512);
      buf = buf.subarray(512);
      if (h.every((b) => b === 0)) {
        ended = true;
        return;
      }
      const size = octal(h.subarray(124, 136));
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('the package has a bad tar header');
      total += size;
      if (total > limit) throw new Error('the package is larger than the limit');
      const type = String.fromCharCode(h[156] || 48);
      const pad = (512 - (size % 512)) % 512;
      let name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
      const prefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
      if (prefix) name = `${prefix}/${name}`;
      if (longName) {
        name = longName;
        longName = null;
      }
      if (type === 'L') {
        if (size > MAX_NAME_BYTES) throw new Error('the package has a too long file name');
        gnuLong = { left: size, pad, chunks: [] };
        continue;
      }
      if (type === 'x' || type === 'g') {
        skip = size + pad;
        continue;
      }
      const rel = safeName(name);
      if (type === '5') {
        if (rel) fs.mkdirSync(path.join(dir, rel), { recursive: true });
        continue;
      }
      if (type !== '0' && type !== '7') {
        throw new Error(`the package holds a link or a special file: ${name}`);
      }
      if (!rel) throw new Error(`the package holds an unsafe path: ${name}`);
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const mode = octal(h.subarray(100, 108)) & 0o755;
      // The agent binary's own sha256, as written, for the root-side check.
      const hash = rel === 'host-agent' ? crypto.createHash('sha256') : undefined;
      file = { fd: fs.openSync(target, 'w', mode || 0o644), left: size, pad, name: rel, hash };
      files.push(rel);
      if (size === 0 && hash) fileSha[rel] = hash.digest('hex');
    }
  };
  const closeFile = () => {
    if (file) {
      try {
        fs.closeSync(file.fd);
      } catch (err) {
        // already closed
      }
      file = null;
    }
  };
  const w = new Writable({
    write(chunk, enc, cb) {
      try {
        if (ended) return cb(); // data after the end marker is ignored
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        next();
        cb();
      } catch (err) {
        cb(err);
      }
    },
    final(cb) {
      if (file) {
        closeFile();
        return cb(new Error('the package ended in the middle of a file'));
      }
      return cb();
    },
    destroy(err, cb) {
      closeFile();
      cb(err);
    },
  });
  w.files = files;
  w.fileSha = fileSha;
  return w;
}

function hasher(hash) {
  return new Transform({
    transform(chunk, enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
}

function decompressor(format) {
  if (format === 'zst') {
    if (typeof zlib.createZstdDecompress !== 'function') throw new Error('this Node has no zstd support');
    return zlib.createZstdDecompress();
  }
  return zlib.createGunzip();
}

// Downloads (or reads) the package, checks its sha256 and unpacks it into dir,
// all in one stream. Returns { ok, sha256, ms } or { ok: false, reason, detail }.
// `abort` (an AbortSignal) lets the caller stop the download early.
async function fetchAndUnpack(pkg, dir, fetchImpl, timeoutMs, abort) {
  const fail = (detail) => ({ ok: false, reason: 'binary-download-failed', detail });
  const t0 = Date.now();
  const timer = AbortSignal.timeout(timeoutMs);
  const signal = abort ? AbortSignal.any([timer, abort]) : timer;
  try {
    fs.mkdirSync(dir, { recursive: true });
    let source;
    if (pkg.file) {
      source = fs.createReadStream(pkg.file);
    } else {
      if (!/^https:\/\//i.test(pkg.url)) return fail('the package URL is not https');
      const res = await fetchImpl(pkg.url, { signal });
      if (!res.ok) return fail(`HTTP ${res.status}`);
      source = Readable.fromWeb(res.body);
    }
    const hash = crypto.createHash('sha256');
    const out = tarExtractor(dir);
    await pipeline(source, hasher(hash), decompressor(pkg.format), out, { signal });
    const sum = hash.digest('hex');
    if (pkg.sha256 && sum !== pkg.sha256) return fail('checksum mismatch');
    for (const f of REQUIRED) {
      if (!out.files.includes(f)) return fail(`the package has no ${f}`);
    }
    return { ok: true, sha256: sum, binSha: out.fileSha['host-agent'], ms: Date.now() - t0 };
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return fail('timeout');
    return fail(String((err && err.message) || err).slice(0, 200));
  }
}

module.exports = { packageFor, readVersions, formatOf, tarExtractor, fetchAndUnpack, safeName, REQUIRED };
