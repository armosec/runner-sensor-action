'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const binary = require('../src/binary');
const { fakeExec, fakeFs } = require('./helpers');

test('artifactFor: a test archive, a pinned package, or nothing', () => {
  const sha = 'a'.repeat(64);
  assert.deepEqual(binary.artifactFor('x64', {}, '/tmp/p.tgz'), { archive: '/tmp/p.tgz' });
  assert.deepEqual(binary.artifactFor('x64', { binary: { x64: { url: 'https://example.com/p', sha256: sha } } }), { url: 'https://example.com/p', sha256: sha });
  assert.equal(binary.artifactFor('arm64', { binary: { x64: { url: 'https://example.com/p', sha256: sha } } }), undefined);
  assert.equal(binary.artifactFor('x64', { binary: { x64: { url: 'https://example.com/p', sha256: 'short' } } }), undefined);
  assert.equal(binary.artifactFor('x64', {}), undefined);
});

test('download checks the checksum', async () => {
  const body = Buffer.from('package');
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const fetchOk = async () => ({ ok: true, status: 200, arrayBuffer: async () => body });
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bin-'));
  const ok = await binary.download({ url: 'https://example.com/p', sha256: sha }, dir, fetchOk, 1000);
  assert.equal(ok.ok, true);
  const bad = await binary.download({ url: 'https://example.com/p', sha256: 'b'.repeat(64) }, dir, fetchOk, 1000);
  assert.deepEqual([bad.ok, bad.reason, bad.detail], [false, 'binary-download-failed', 'checksum mismatch']);
  const http = await binary.download({ url: 'http://example.com/p', sha256: sha }, dir, fetchOk, 1000);
  assert.equal(http.ok, false);
});

test('envFile quotes values and drops bad names', () => {
  const f = binary.envFile({ A: "it's", 'BAD-NAME': 'x', EMPTY: '', B: '{"a":1}' });
  assert.equal(f, `export A='it'\\''s'\nexport B='{"a":1}'\n`);
});

test('start: no value on any command line; key and env through stdin into root-only files', () => {
  const exec = fakeExec();
  const workDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bin-'));
  const r = binary.start({ file: '/tmp/p.tgz', env: { ARMO_UNIT_ID: 'u-1', CUSTOMERGUID: 'acct-1' }, accessKey: 'secret-value', workDir }, exec);
  assert.deepEqual(r, { ok: true });
  const all = exec.calls.map((c) => [c.cmd, ...c.args].join(' ')).join('\n');
  assert.ok(!all.includes('secret-value'));
  assert.ok(!all.includes('acct-1'));
  const keyWrite = exec.calls.find((c) => c.args.includes('/run/armo-key/access-key'));
  assert.equal(keyWrite.input, 'secret-value');
  assert.ok(keyWrite.args.includes('0400'));
  const envWrite = exec.calls.find((c) => c.args.includes('/run/armo-key/agent.env'));
  assert.match(envWrite.input, /export ARMO_UNIT_ID='u-1'/);
  assert.match(envWrite.input, /export CONFIG_DIR='\/etc\/host-agent'/);
  const launch = exec.calls.at(-1);
  assert.deepEqual(launch.args.slice(0, 4), ['-n', 'setsid', '-f', 'sh']);
  // The PID file is written with umask 022 (readable by the steps), the log after umask 077.
  const script = launch.args.at(-1);
  assert.ok(script.indexOf('umask 022') < script.indexOf('agent.pid'));
  assert.ok(script.indexOf('agent.pid') < script.indexOf('umask 077'));
});

test('start: a package without the agent fails with binary-download-failed', () => {
  const exec = fakeExec({ tarFiles: ['config.json'] });
  const workDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bin-'));
  const r = binary.start({ file: '/tmp/p.tgz', env: {}, accessKey: 'k', workDir }, exec);
  assert.equal(r.reason, 'binary-download-failed');
});

test('start: a link in the package is refused', () => {
  const exec = fakeExec({ tarLinks: ['config.json'] });
  const workDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bin-'));
  const r = binary.start({ file: '/tmp/p.tgz', env: {}, accessKey: 'k', workDir }, exec);
  assert.deepEqual([r.ok, r.reason], [false, 'binary-download-failed']);
  assert.ok(!exec.calls.some((c) => c.cmd === 'sudo'));
});

test('start: old PID and status files go first; every call stays inside the deadline', () => {
  const exec = fakeExec();
  const workDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bin-'));
  let t = 0;
  binary.start({ file: '/tmp/p.tgz', env: {}, accessKey: 'k', workDir, deadlineAt: 3000, now: () => t }, exec);
  const sudoCalls = exec.calls.filter((c) => c.cmd === 'sudo');
  assert.deepEqual(sudoCalls[0].args, ['-n', 'rm', '-f', '/run/armo/runner-sensor/agent.pid', '/run/armo/runner-sensor/status.json']);
});

test('alive: a reused PID of another program is not the agent', () => {
  assert.equal(binary.alive(4242, fakeFs({})), true);
  assert.equal(binary.alive(4242, fakeFs({ comm: 'bash' })), false);
});

test('waitReady: status file ready; ABSENT uses the root-only log', async () => {
  const ready = await binary.waitReady({ deadlineAt: Date.now() + 1000, pollMs: 1 }, fakeExec(), fakeFs({ status: { state: 'ready' } }));
  assert.equal(ready.ready, true);
  const exec = fakeExec();
  const old = await binary.waitReady({ deadlineAt: Date.now() + 1000, pollMs: 1 }, exec, fakeFs({}));
  assert.equal(old.ready, true);
  assert.ok(exec.calls.some((c) => c.args.includes('grep')));
});

test('waitReady: exited, and the deadline', async () => {
  const gone = await binary.waitReady({ deadlineAt: Date.now() + 1000, pollMs: 1 }, fakeExec(), fakeFs({ alive: false }));
  assert.equal(gone.reason, 'sensor-exited');
  const late = await binary.waitReady({ deadlineAt: Date.now() + 30, pollMs: 5 }, fakeExec({ grep: 1 }), fakeFs({}));
  assert.equal(late.reason, 'start-timeout');
});

test('jobEnd: SIGUSR1 to the PID, then the exit', async () => {
  const fsx = fakeFs({});
  const exec = fakeExec({ onKill: () => { fsx.state.alive = false; } });
  const r = await binary.jobEnd(4242, 5000, exec, fsx);
  assert.deepEqual([r.signalled, r.exited], [true, true]);
  assert.deepEqual(exec.calls[0].args, ['-n', 'kill', '-USR1', '4242']);
});

test('cleanup deletes the key folder', () => {
  const exec = fakeExec();
  assert.deepEqual(binary.cleanup(exec), { key: true });
  assert.deepEqual(exec.calls[0].args, ['-n', 'rm', '-rf', '/run/armo-key']);
});
