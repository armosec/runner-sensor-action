'use strict';
// A small Docker Engine API client over the unix socket. No docker CLI: most
// job container images have none (action design, section 3). Every request
// has a hard time limit.

const fs = require('node:fs');
const http = require('node:http');

// Returns an object with request(method, path, opts) -> Promise<{ status, body: Buffer }>.
// opts: { json, file, buffer, contentType, timeoutMs }. Rejects on a socket
// error or the time limit; callers catch.
function connect(socketPath) {
  function request(method, path, opts) {
    const o = opts || {};
    return new Promise((resolve, reject) => {
      const headers = {};
      let payload;
      if (o.json !== undefined) {
        payload = Buffer.from(JSON.stringify(o.json));
        headers['Content-Type'] = 'application/json';
      } else if (o.buffer) {
        payload = o.buffer;
        headers['Content-Type'] = o.contentType || 'application/x-tar';
      } else if (o.file) {
        headers['Content-Type'] = o.contentType || 'application/x-tar';
      }
      if (payload) headers['Content-Length'] = payload.length;
      const req = http.request({ socketPath, method, path, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode, body: Buffer.concat(chunks) });
        });
        res.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      const timer = setTimeout(() => {
        const err = new Error(`docker API ${method} timed out`);
        err.code = 'ETIMEDOUT';
        req.destroy(err);
      }, o.timeoutMs || 15000);
      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      if (o.file) {
        const stream = fs.createReadStream(o.file);
        stream.on('error', (err) => req.destroy(err));
        stream.pipe(req);
      } else {
        if (payload) req.write(payload);
        req.end();
      }
    });
  }
  return { request, socketPath };
}

// A tar archive with one regular file (ustar), for PUT /containers/{id}/archive.
function tarOneFile(name, content, mode) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
  const header = Buffer.alloc(512, 0);
  const put = (str, offset, len) => header.write(str, offset, len, 'ascii');
  const octal = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(octal(mode || 0o400, 8), 100, 8);
  put(octal(0, 8), 108, 8); // uid root
  put(octal(0, 8), 116, 8); // gid root
  put(octal(data.length, 12), 124, 12);
  put(octal(Math.floor(Date.now() / 1000), 12), 136, 12);
  put('        ', 148, 8); // checksum is computed with spaces here
  put('0', 156, 1); // regular file
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return Buffer.concat([header, data, pad, Buffer.alloc(1024, 0)]);
}

// The content of the first regular file in a tar archive, or undefined.
function untarFirstFile(buf) {
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) return undefined;
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const start = offset + 512;
    if (type === '0' || type === '\0') return buf.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

module.exports = { connect, tarOneFile, untarFirstFile };
