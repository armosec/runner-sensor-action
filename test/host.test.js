'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const host = require('../src/host');
const { fakeEngine, hostWrites, json } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'host-'));

test('envFile: systemd format, quotes escaped, bad names dropped', () => {
  const f = host.envFile({ A: 'say "hi"\\', 'BAD-NAME': 'x', EMPTY: '', B: '{"a":1}' });
  assert.equal(f, 'A="say \\"hi\\"\\\\"\nB="{\\"a\\":1}"\n');
});

test('startScript: unit with restart on failure, not after SIGUSR1; key moved to a root-only file', () => {
  const sha = 'a'.repeat(64);
  const s = host.startScript('/home/runner/work/_temp/armo-sensor', sha);
  assert.match(s, /D='\/home\/runner\/work\/_temp\/armo-sensor'/);
  assert.match(s, new RegExp(`BINSHA='${sha}'`));
  // No --collect on the agent unit: a failed unit keeps its exit status and restart count.
  // A stop sends SIGUSR1 to the main process only and waits 5 s for the flush.
  assert.match(s, /systemd-run --quiet --no-block --unit=armo-sensor -p Restart=on-failure -p RestartSec=1 -p RestartPreventExitStatus=SIGUSR1 -p KillMode=mixed -p KillSignal=SIGUSR1 -p TimeoutStopSec=5/);
  // The package files are moved into a root-only staging folder, checked
  // there (regular file, not a link), and only then get owner and mode.
  assert.match(s, /S=\$\(mktemp -d \/usr\/sbin\/\.armo-stage\.XXXXXX\)/);
  // The working folder is pinned to the real $D first; a moved folder is exit 4.
  const pinAt = s.indexOf('cd -P -- "$D" 2>/dev/null && [ "$(pwd -P)" = "$D" ] || {');
  const moveAt = s.indexOf('mv -fT "$f" "$S/$f"');
  const checkAt = s.indexOf('if [ -L "$S/$f" ] || [ ! -f "$S/$f" ]');
  const shaAt = s.indexOf('sha256sum -c');
  const chownAt = s.indexOf('chown 0:0 "$S"/*');
  assert.ok(pinAt > 0 && pinAt < moveAt && moveAt < checkAt && checkAt < shaAt && shaAt < chownAt, s);
  assert.match(s, /exit 4; \}/);
  // The package folder is pinned the same way.
  assert.match(s, /cd -P -- pkg && \[ "\$\(pwd -P\)" = "\$D\/pkg" \]/);
  // All six job-side files go through the staging folder.
  assert.match(s, /for f in host-agent config.json ig-config.yaml key agent.env mirror.sh; do/);
  // No root action names a path under $D: only pinned relative names.
  assert.ok(!/(chown|chmod|mv|rm|install|cp)[^\n]*"\$D\//.test(s), s);
  assert.match(s, /mv -fT "\$S\/host-agent" \/usr\/sbin\/host-agent/);
  assert.match(s, /mv -fT "\$S\/key" \/run\/armo-key\/access-key/);
  assert.match(s, /install -d -m 0700 \/run\/armo\/runner-sensor/);
  assert.ok(s.indexOf('systemctl stop') < s.indexOf('rm -f /run/armo/runner-sensor/status.json'));
  // The staging folder is cleaned on any exit, without rm -rf.
  // ... and the trap turns set -e off and keeps the script's exit status.
  assert.match(s, /trap 'rc=\$\?; set \+e; rm -f "\$S"\/\* 2>\/dev\/null; rmdir "\$S" 2>\/dev\/null; exit \$rc' EXIT/);
  assert.ok(!s.includes('rm -rf "$S"'));
  // A timeout (TERM), INT or HUP also exits through the EXIT trap.
  assert.match(s, /trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP/);
  assert.ok(s.indexOf("trap 'exit 143' TERM") < s.indexOf('for f in key agent.env mirror.sh'));
  assert.match(s, /--unit=armo-sensor-mirror/);
  assert.ok(!s.includes('test-key'));
});

test('endScript: a stop request (no restart), a 5 s wait, key and staging leftovers deleted', () => {
  const s = host.endScript('/w', 5);
  // A stop, not a kill: systemd never restarts a stopped unit.
  assert.ok(!s.includes('systemctl kill'));
  const stopAt = s.indexOf('systemctl stop --no-block armo-sensor 2>');
  assert.ok(stopAt > 0);
  // The wait counts a flushing (deactivating) unit as busy.
  assert.match(s, /active\|activating\|deactivating\|reloading\) true/);
  assert.match(s, /-lt 50/);
  // The key and any staging folder a killed start left behind.
  const rmAt = s.indexOf('rm -rf /run/armo-key /usr/sbin/.armo-stage.*');
  assert.ok(rmAt > stopAt);
  assert.ok(rmAt < s.indexOf('systemctl stop --no-block armo-sensor armo-sensor-mirror'));
  // Work-folder copies go by relative name, only in the pinned real folder.
  assert.match(s, /if cd -P -- "\$D" 2>\/dev\/null && \[ "\$\(pwd -P\)" = "\$D" \]; then rm -f key agent.env; fi/);
  // One fresh reading of the unit before the stop request (the mirror's copy can be 2 s old).
  const readAt = s.indexOf('| put unit.final');
  assert.ok(readAt > 0 && readAt < stopAt);
  assert.match(s, /if s=\$\(systemctl show armo-sensor -p ActiveState [^\n]*\) && \[ -n "\$s" \]; then/);
});
test('root writes into the work folder go through put (no write through a planted link)', () => {
  const scripts = [host.startScript('/w'), host.mirrorScript(), host.endScript('/w', 5)];
  for (const s of scripts) {
    // put works inside a new root-only folder and only renames into $D.
    assert.match(s, /cd -P -- "\$D" 2>\/dev\/null && \[ "\$\(pwd -P\)" = "\$D" \]/);
    assert.match(s, /t=\$\(mktemp -d \.armo\.XXXXXX/);
    assert.match(s, /cat > f && mv -fT f "\.\.\/\$1"/);
    // No redirect, copy or touch into $D outside put.
    const outside = s.replace(/put\(\) \([\s\S]*?\n\)/, '');
    assert.ok(!/>\s*"\$D\//.test(outside), s);
    assert.ok(!/cp -f [^\n]*"\$D\//.test(outside), s);
  }
  assert.match(host.mirrorScript(), /\| put unit.state/);
  assert.match(host.endScript('/w', 5), /\| put end.result/);
  assert.match(host.startScript('/w'), /unit\.state unit\.final status\.json/);
});

// Runs the mirror loop with stub systemctl and sleep; the stub sleep logs its
// argument and stops the loop after `rounds` rounds. Returns the sleeps.
function mirrorSleeps(statusJson, rounds, prepareWorkDir, systemctlBody, extraBin) {
  const { execFileSync } = require('node:child_process');
  const d = fs.realpathSync(tmp());
  if (prepareWorkDir) prepareWorkDir(d);
  const run = fs.realpathSync(tmp());
  const bin = fs.realpathSync(tmp());
  const log = path.join(bin, 'sleeps');
  if (statusJson !== undefined) fs.writeFileSync(path.join(run, 'status.json'), statusJson);
  fs.writeFileSync(path.join(bin, 'systemctl'), systemctlBody || '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(bin, 'sleep'),
    `#!/bin/sh\necho "$1" >> ${log}\n[ "$(wc -l < ${log})" -ge ${rounds} ] && kill $PPID\nexit 0\n`,
    { mode: 0o755 },
  );
  const script = path.join(bin, 'mirror.sh');
  fs.writeFileSync(script, host.mirrorScript({ runDir: run, logFile: path.join(run, 'agent.log') }));
  try {
    // dash, as /bin/sh in production on Ubuntu: bash differs in test -nt
    // (true when the marker is missing). /bin/sh where dash is not installed.
    const sh = fs.existsSync('/usr/bin/dash') ? '/usr/bin/dash' : '/bin/sh';
    execFileSync(sh, [script, d], {
      env: { ...process.env, PATH: `${extraBin ? extraBin + ':' : ''}${bin}:${process.env.PATH}` },
      stdio: 'ignore',
      timeout: 10000,
    });
  } catch (err) {
    // The stub ends the loop with a signal.
  }
  const copied = fs.existsSync(path.join(d, 'status.json')) ? fs.readFileSync(path.join(d, 'status.json'), 'utf8') : undefined;
  const unitState = fs.existsSync(path.join(d, 'unit.state')) ? fs.readFileSync(path.join(d, 'unit.state'), 'utf8') : undefined;
  return { sleeps: fs.readFileSync(log, 'utf8').trim().split('\n'), copied, unitState };
}

test('mirror: every 0.1 s during the start, every 2 s once the state is final', () => {
  assert.deepEqual(mirrorSleeps(undefined, 3).sleeps, ['0.1', '0.1', '0.1']);
  const starting = mirrorSleeps('{"state":"starting"}', 3);
  assert.deepEqual(starting.sleeps, ['0.1', '0.1', '0.1']);
  assert.equal(starting.copied, '{"state":"starting"}');
  const ready = mirrorSleeps('{"state":"ready","readyAt":"x"}', 2);
  assert.deepEqual(ready.sleeps, ['2', '2']);
  assert.equal(ready.copied, '{"state":"ready","readyAt":"x"}');
  assert.deepEqual(mirrorSleeps('{"state": "error","error":"probes-failed"}', 2).sleeps, ['2', '2']);
});

test('mirror: unit.state is written only when the reading changes', () => {
  // awk runs only when unit.state is written; the stub logs each call.
  // The stub systemctl reports a restart from its third call on.
  const extra = fs.realpathSync(tmp());
  const sc = `#!/bin/sh\necho x >> ${extra}/calls\nif [ "$(wc -l < ${extra}/calls)" -ge 3 ]; then printf 'ActiveState=active\\nNRestarts=1\\n'; else printf 'ActiveState=active\\nNRestarts=0\\n'; fi\n`;
  fs.writeFileSync(path.join(extra, 'awk'), `#!/bin/sh\necho x >> ${extra}/writes\necho 1\n`, { mode: 0o755 });
  const r = mirrorSleeps('{"state":"ready","readyAt":"x"}', 5, undefined, sc, extra);
  const lines = (f) => fs.readFileSync(path.join(extra, f), 'utf8').trim().split('\n').length;
  assert.equal(lines('calls'), 5);
  assert.equal(lines('writes'), 2);
  assert.match(r.unitState, /NRestarts=1/);
});

test('mirror: a fast round forks no systemctl; every fifth round is a full round', () => {
  const src = host.mirrorScript();
  assert.match(src, /if \[ "\$n" -ge 300 \] \|\| \[ \$\(\(n % 5\)\) -eq 0 \]; then\n {4}if s=\$\(systemctl show/);
  assert.match(src, /\[ ! -e '\/run\/armo\/runner-sensor\/\.status\.mirrored' \] \|\| \[ '\/run\/armo\/runner-sensor\/status\.json' -nt '\/run\/armo\/runner-sensor\/\.status\.mirrored' \]/);
});

test('mirror: a planted future-time copy in the work folder does not stop the copy', () => {
  const r = mirrorSleeps('{"state":"ready","readyAt":"x"}', 2, (d) => {
    const p = path.join(d, 'status.json');
    fs.writeFileSync(p, '{"state":"starting"}');
    const future = new Date(Date.now() + 3600 * 1000);
    fs.utimesSync(p, future, future);
  });
  assert.equal(r.copied, '{"state":"ready","readyAt":"x"}');
});

test('mirror and start scripts never set a file time (the agent alerts on touch)', () => {
  for (const src of [host.mirrorScript(), host.startScript('/w'), host.endScript('/w', 5)]) {
    assert.ok(!/\btouch\b/.test(src), src);
  }
});

test('mirror: a status written after the first copy is copied too', () => {
  const { execFileSync } = require('node:child_process');
  const d = fs.realpathSync(tmp());
  const run = fs.realpathSync(tmp());
  const bin = fs.realpathSync(tmp());
  fs.writeFileSync(path.join(run, 'status.json'), '{"state":"starting"}');
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // The stub sleep writes ready after the first round and ends the loop after the third.
  const log = path.join(bin, 'sleeps');
  fs.writeFileSync(
    path.join(bin, 'sleep'),
    `#!/bin/sh\necho x >> ${log}\nn=$(wc -l < ${log})\n` +
      `[ "$n" -eq 1 ] && { /bin/sleep 0.02; printf '{"state":"ready"}' > ${run}/status.json; }\n` +
      `[ "$n" -ge 3 ] && kill $PPID\nexit 0\n`,
    { mode: 0o755 },
  );
  const script = path.join(bin, 'mirror.sh');
  fs.writeFileSync(script, host.mirrorScript({ runDir: run, logFile: path.join(run, 'agent.log') }));
  const sh = fs.existsSync('/usr/bin/dash') ? '/usr/bin/dash' : '/bin/sh';
  try {
    execFileSync(sh, [script, d], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'ignore', timeout: 10000 });
  } catch (err) {
    // The stub ends the loop with a signal.
  }
  assert.equal(fs.readFileSync(path.join(d, 'status.json'), 'utf8'), '{"state":"ready"}');
});

test('mirror: never opens a file in the work folder as root (a planted link or FIFO)', () => {
  const src = host.mirrorScript();
  // Only test -e / -nt (a stat) may name "$D/..."; no read of it.
  assert.ok(!/(grep|cat|head|<)[^\n]*"\$D\//.test(src), src);
  assert.match(src, /grep -qE [^\n]* '\/run\/[^']*\/status\.json' 2>\/dev\/null/);
});

test('writeWorkFiles: key and env 0600, never in the scripts', () => {
  const dir = tmp();
  host.writeWorkFiles(dir, { env: { A: '1' }, accessKey: 'secret-value' });
  assert.equal(fs.statSync(path.join(dir, 'key')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'agent.env')).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(dir, 'mirror.sh'), 'utf8').includes('secret-value'));
});

test('inspectSelf: the job image and the host path of the work folder', async () => {
  const api = fakeEngine({
    'GET /containers/abc': json(200, {
      Config: { Image: 'node:22-alpine' },
      Mounts: [
        { Source: '/home/runner/work', Destination: '/__w' },
        { Source: '/home/runner/work/_temp', Destination: '/__w/_temp' },
      ],
    }),
  });
  const r = await host.inspectSelf(api, 'abc', '/__w/_temp/armo-sensor', 1000);
  assert.deepEqual(r, { ok: true, image: 'node:22-alpine', hostDir: '/home/runner/work/_temp/armo-sensor' });
  const none = await host.inspectSelf(api, 'abc', '/elsewhere', 1000);
  assert.equal(none.ok, false);
});

test('launcherBody: host nsenter through the host loader, root, privileged, host PID; any image', () => {
  const b = host.launcherBody('gcr.io/distroless/base-debian12', '/home/runner/work/_temp/armo-sensor/start.sh', 'arm64', true);
  assert.equal(b.User, '0:0');
  assert.deepEqual(b.Entrypoint, ['/armo-host/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1']);
  assert.deepEqual(b.Cmd.slice(0, 3), ['--library-path', '/armo-host/usr/lib/aarch64-linux-gnu', '/armo-host/usr/bin/nsenter']);
  // The script runs through a wrapper that never passes on 126 or 127.
  assert.deepEqual(b.Cmd.slice(-6, -3), ['--', '/bin/sh', '-c']);
  assert.match(b.Cmd.at(-3), /-eq 126 \] \|\| \[ "\$s" -eq 127 \]; then exit 1/);
  assert.deepEqual(b.Cmd.slice(-2), ['armo-host', '/home/runner/work/_temp/armo-sensor/start.sh']);
  assert.equal(b.HostConfig.Privileged, true);
  assert.equal(b.HostConfig.PidMode, 'host');
  assert.deepEqual(b.HostConfig.Mounts, [{ Type: 'bind', Source: '/', Target: '/armo-host', ReadOnly: true }]);
  const own = host.launcherBody('ubuntu:24.04', '/x/start.sh', 'x64', false);
  assert.deepEqual(own.Entrypoint, ['nsenter']);
  assert.equal(own.HostConfig.Mounts, undefined);
});

test('launcherRunner: falls back to the image nsenter only when the loader was not found', async () => {
  let n = 0;
  const api = fakeEngine({}, () => (++n === 1 ? 127 : true));
  const r = host.launcherRunner(api, { image: 'i', hostDir: '/h/armo-sensor', workDir: '/w/armo-sensor', arch: 'x64' });
  const ok = await r.runScript('/w/armo-sensor/start.sh', 5000);
  assert.equal(ok.ok, true);
  const creates = api.calls.filter((c) => c.path.startsWith('/containers/create'));
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[0].opts.json.Cmd.slice(-1), ['/h/armo-sensor/start.sh']);
  assert.deepEqual(creates[1].opts.json.Entrypoint, ['nsenter']);
  const both = host.launcherRunner(fakeEngine({}, () => 127), { image: 'i', hostDir: '/h', workDir: '/w', arch: 'x64' });
  const fail = await both.runScript('/w/start.sh', 5000);
  assert.equal(fail.ok, false);
  assert.match(fail.detail, /exit 127.*with the image's nsenter: exit 127/);
});

test('launcherRunner: prepare creates early; runScript of the same path only starts it', async () => {
  const api = fakeEngine();
  const r = host.launcherRunner(api, { image: 'i', hostDir: '/h', workDir: '/w', arch: 'x64' });
  r.prepare('/w/start.sh', 5000);
  await new Promise((resolve) => setImmediate(resolve));
  const createsBefore = api.calls.filter((c) => c.path.startsWith('/containers/create')).length;
  assert.equal(createsBefore, 1);
  const ok = await r.runScript('/w/start.sh', 5000);
  assert.equal(ok.ok, true);
  assert.equal(api.calls.filter((c) => c.path.startsWith('/containers/create')).length, 1);
  assert.equal(ok.attempts[0].way, 'host-nsenter');
  assert.match(host.describeAttempt(ok.attempts[0]), /^host-nsenter \d+\.\d s ok \(delete/);
});

test('launcherRunner: a failed early create goes to the image nsenter; another path is not taken from prepare', async () => {
  let creates = 0;
  const api = fakeEngine({ 'POST /containers/create': () => (++creates === 1 ? json(500, { message: 'no' }) : json(201, { Id: 'x' })) });
  const r = host.launcherRunner(api, { image: 'i', hostDir: '/h', workDir: '/w', arch: 'x64' });
  r.prepare('/w/start.sh', 5000);
  const ok = await r.runScript('/w/start.sh', 5000);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.attempts.map((a) => a.way), ['host-nsenter', 'image-nsenter']);
  const api2 = fakeEngine();
  const r2 = host.launcherRunner(api2, { image: 'i', hostDir: '/h', workDir: '/w', arch: 'x64' });
  r2.prepare('/w/start.sh', 5000);
  await r2.runScript('/w/end.sh', 5000);
  const last = api2.calls.filter((c) => c.path.startsWith('/containers/create')).at(-1);
  assert.equal(last.opts.json.Cmd.at(-1), '/h/end.sh');
});

test('launcherRunner: discard removes an early-created launcher', async () => {
  const api = fakeEngine();
  const r = host.launcherRunner(api, { image: 'i', hostDir: '/h', workDir: '/w', arch: 'x64' });
  r.prepare('/w/start.sh', 5000);
  await r.discard();
  assert.ok(api.calls.at(-1).method === 'DELETE' && api.calls.at(-1).path.startsWith('/containers/armo-sensor-launch'));
});

test('launcherRunner: one name per runner: it removes its own leftover, never the launcher of another runner', async () => {
  const nameOf = async (hostDir) => {
    const api = fakeEngine();
    const r = host.launcherRunner(api, { image: 'i', hostDir, workDir: '/w/_temp/armo-sensor-a', arch: 'x64' });
    await r.runScript('/w/_temp/armo-sensor-a/start.sh', 5000);
    const names = new Set(api.calls.map((c) => c.path.match(/armo-sensor-launch[a-z0-9-]*/)[0]));
    assert.equal(names.size, 1);
    return [...names][0];
  };
  const first = await nameOf('/r1/_temp/armo-sensor-a');
  assert.match(first, /^armo-sensor-launch-[0-9a-f]{12}$/);
  assert.equal(await nameOf('/r1/_temp/armo-sensor-b'), first);
  assert.notEqual(await nameOf('/r2/_temp/armo-sensor-c'), first);
});

test('startScript: no shell arithmetic after the units start; readStartTimes computes the parts', () => {
  const s = host.startScript('/w');
  assert.ok(!s.slice(s.indexOf('systemd-run')).includes('$(('));
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'start.times'), '1000 1005 1015 1021 1036\n');
  assert.equal(host.readStartTimes(dir), 'stop-old 5 install 10 key 6 units 15');
  fs.writeFileSync(path.join(dir, 'start.times'), '0 0 0 0 0\n');
  assert.equal(host.readStartTimes(dir), undefined);
});

test('launcherRunner: a script that ran and failed is not run a second time', async () => {
  const api = fakeEngine({}, () => false);
  const r = host.launcherRunner(api, { image: 'i', hostDir: '/h', workDir: '/w', arch: 'x64' });
  const fail = await r.runScript('/w/start.sh', 5000);
  assert.equal(fail.ok, false);
  assert.equal(api.calls.filter((c) => c.path.startsWith('/containers/create')).length, 1);
});

test('sudoRunner: sudo -n /bin/sh <script>', async () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; };
  const r = host.sudoRunner(exec);
  assert.equal(r.available().ok, true);
  assert.equal((await r.runScript('/w/start.sh', 1000)).ok, true);
  assert.deepEqual(calls[1], ['sudo', '-n', '/bin/sh', '/w/start.sh']);
});

test('waitReady: ready from the log line or the status file, only when the unit is active', async () => {
  const a = tmp();
  hostWrites(a);
  assert.equal((await host.waitReady(a, { deadlineAt: Date.now() + 1000, pollMs: 1 })).ready, true);
  const b = tmp();
  hostWrites(b, { ready: 'none', status: { state: 'ready' }, restarts: 1 });
  const rb = await host.waitReady(b, { deadlineAt: Date.now() + 1000, pollMs: 1 });
  assert.deepEqual([rb.ready, rb.restarts], [true, 1]);
  const c = tmp();
  hostWrites(c, { ready: 'none', status: { state: 'error', error: 'probes-failed' } });
  assert.equal((await host.waitReady(c, { deadlineAt: Date.now() + 1000, pollMs: 1 })).reason, 'probes-failed');
});

test('waitReady: a unit that was active and stopped is sensor-exited; nothing is start-timeout', async () => {
  const dir = tmp();
  hostWrites(dir, { ready: 'none' });
  let flips = 0;
  const fsx = {
    readFileSync: (p, e) => {
      if (p.endsWith('unit.state') && ++flips > 1) return 'ActiveState=failed\nNRestarts=0\nExecMainStatus=2\n';
      return fs.readFileSync(p, e);
    },
    existsSync: fs.existsSync,
  };
  const r = await host.waitReady(dir, { deadlineAt: Date.now() + 1000, pollMs: 1 }, fsx);
  assert.deepEqual([r.reason, r.exitCode], ['sensor-exited', 2]);
  const empty = await host.waitReady(tmp(), { deadlineAt: Date.now() + 30, pollMs: 5 });
  assert.equal(empty.reason, 'start-timeout');
});

test('waitReady: failed is final even if active was never seen; inactive after restarts too; deactivating is not', async () => {
  const write = (dir, state, restarts) => fs.writeFileSync(path.join(dir, 'unit.state'), `ActiveState=${state}\nNRestarts=${restarts}\nExecMainStatus=1\n`);
  const a = tmp();
  write(a, 'failed', 5);
  assert.deepEqual((await host.waitReady(a, { deadlineAt: Date.now() + 1000, pollMs: 1 })).reason, 'sensor-exited');
  const b = tmp();
  write(b, 'inactive', 2);
  assert.deepEqual((await host.waitReady(b, { deadlineAt: Date.now() + 1000, pollMs: 1 })).reason, 'sensor-exited');
  const c = tmp();
  write(c, 'deactivating', 1);
  assert.equal((await host.waitReady(c, { deadlineAt: Date.now() + 30, pollMs: 5 })).reason, 'start-timeout');
});

test('readUnitState: a reading without ActiveState is no reading; no restart time in the future', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'unit.state'), 'UptimeUs=100\nNowMs=5\n');
  assert.equal(host.readUnitState(dir), undefined);
  fs.writeFileSync(path.join(dir, 'unit.state'), 'ActiveState=active\nNRestarts=1\nExecMainStartTimestampMonotonic=500\nUptimeUs=100\nNowMs=1000\n');
  assert.equal(host.readUnitState(dir).lastRestartAt, undefined);
});

test('readEndResult', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'end.result'), 'exited 12\n');
  assert.deepEqual(host.readEndResult(dir), { exited: true, waitedMs: 1200 });
  fs.writeFileSync(path.join(dir, 'end.result'), 'timeout\n');
  assert.deepEqual(host.readEndResult(dir), { exited: false });
});

test('startScript on a Kubernetes node: exit 5 before anything is installed; a kubelet of kind is not the host\'s', () => {
  const run = (procs) => {
    const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
    for (const [pid, [comm, ns]] of Object.entries(procs)) {
      fs.mkdirSync(path.join(proc, pid, 'ns'), { recursive: true });
      fs.writeFileSync(path.join(proc, pid, 'comm'), `${comm}\n`);
      fs.symlinkSync(`pid:[${ns}]`, path.join(proc, pid, 'ns/pid'));
    }
    return spawnSync('/bin/sh', ['-c', `set -e\n${host.refuseNodeLines(proc).join('\n')}\nexit 0`]).status;
  };
  assert.equal(run({ 1: ['systemd', 1], 20: ['dockerd', 1] }), 0);
  assert.equal(run({ 1: ['systemd', 1], 20: ['kubelet', 1] }), 5);
  assert.equal(run({ 1: ['systemd', 1], 20: ['k3s-server', 1] }), 5);
  assert.equal(run({ 1: ['systemd', 1], 20: ['kubelet', 2] }), 0);
  assert.ok(host.startScript('/w', '', { refuseNode: true }).startsWith(host.refuseNodeLines()[0]));
  assert.doesNotMatch(host.startScript('/w'), /kubelet/);
});

test('startScript on a machine with the ARMO host agent: exit 6 before anything is installed', () => {
  const root = tmp();
  const run = () => spawnSync('/bin/sh', ['-c', `set -e\n${host.refuseHostAgentLines(root).join('\n')}\nexit 0`]).status;
  assert.equal(run(), 0);
  for (const d of ['etc', 'lib', 'usr/lib']) {
    const dir = path.join(root, d, 'systemd/system');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'host-agent.service'), '');
    assert.equal(run(), 6, d);
    fs.rmSync(path.join(dir, 'host-agent.service'));
  }
  assert.ok(host.startScript('/w', '', { refuseHostAgent: true }).startsWith(host.refuseHostAgentLines()[0]));
  assert.doesNotMatch(host.startScript('/w'), /host-agent\.service/);
});

// Runs the claim of the start script on a fake /proc. workers: { pid: start time }.
function claim(runDir, workDir, workers, state = 'S') {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  for (const [pid, start] of Object.entries(Object.assign({ 1: undefined }, workers))) {
    fs.mkdirSync(path.join(proc, pid));
    const comm = start === undefined ? 'systemd' : 'Runner.Worker';
    fs.writeFileSync(path.join(proc, pid, 'comm'), `${comm}\n`);
    fs.writeFileSync(path.join(proc, pid, 'stat'), `${pid} (${comm}) ${state} ${'0 '.repeat(18)}${start || 1} 0 0\n`);
  }
  const r = spawnSync('/bin/sh', ['-c', `set -e\n${host.claimLines(workDir, { proc, runDir }).join('\n')}\nexit 0`], { encoding: 'utf8' });
  const owner = path.join(runDir, 'owner');
  return { status: r.status, stderr: r.stderr, owner: fs.existsSync(owner) ? fs.readFileSync(owner, 'utf8').split('\n')[0] : undefined };
}

test('claim: a second job does not take the sensor of a job that still runs (exit 8)', () => {
  const run = path.join(tmp(), 'run');
  assert.deepEqual(claim(run, '/r1/_temp/armo-sensor-a', { 100: 5000 }), { status: 0, stderr: '', owner: '/r1/_temp/armo-sensor-a' });
  const second = claim(run, '/r2/_temp/armo-sensor-b', { 100: 5000, 200: 6000 });
  assert.equal(second.status, 8);
  assert.match(second.stderr, /another job/);
  assert.equal(second.owner, '/r1/_temp/armo-sensor-a');
});

test('claim: the sensor of a killed runner is taken, also when its process number is used again', () => {
  for (const workers of [{ 200: 6000 }, { 100: 9000, 200: 6000 }]) {
    const run = path.join(tmp(), 'run');
    claim(run, '/r1/_temp/armo-sensor-a', { 100: 5000 });
    assert.deepEqual(claim(run, '/r2/_temp/armo-sensor-b', workers), { status: 0, stderr: '', owner: '/r2/_temp/armo-sensor-b' });
  }
});

test('claim: a dead runner process that nobody reaped (a zombie) does not count as running', () => {
  const run = path.join(tmp(), 'run');
  claim(run, '/r1/_temp/armo-sensor-a', { 100: 5000 });
  assert.equal(claim(run, '/r2/_temp/armo-sensor-b', { 100: 5000 }, 'Z').owner, '/r2/_temp/armo-sensor-b');
});

test('claim: it waits for a start or a job end that holds the lock', { skip: process.platform !== 'linux' && 'needs flock' }, async () => {
  const run = path.join(tmp(), 'run');
  fs.mkdirSync(run);
  const holder = spawn('flock', [path.join(run, 'lock'), 'sh', '-c', 'echo held; sleep 1; echo end >> "$0"', path.join(run, 'log')]);
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  assert.equal(claim(run, '/r1/_temp/armo-sensor-a', { 100: 5000 }).status, 0);
  assert.equal(fs.readFileSync(path.join(run, 'log'), 'utf8'), 'end\n');
});

test('claim: the same runner always takes its own earlier sensor (it runs one job at a time)', () => {
  const run = path.join(tmp(), 'run');
  claim(run, '/r1/_temp/armo-sensor-a', { 100: 5000, 200: 6000 });
  assert.equal(claim(run, '/r1/_temp/armo-sensor-c', { 200: 6000, 300: 7000 }).owner, '/r1/_temp/armo-sensor-c');
});

test('startScript claims the machine before it stops an old sensor or installs a file', () => {
  const s = host.startScript('/w', '', { refuseHostAgent: true });
  const at = s.indexOf(host.claimLines('/w').join('\n'));
  assert.ok(at > s.indexOf('host-agent.service'), s);
  assert.ok(at < s.indexOf('systemctl stop') && at < s.indexOf('mktemp -d /usr/sbin'), s);
});

test('startScript removes the work folders that earlier jobs left as root, and only those', () => {
  const temp = fs.realpathSync(tmp());
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'keep'), '');
  for (const d of ['armo-sensor', 'armo-sensor-old/pkg', 'armo-sensor-new', 'other']) fs.mkdirSync(path.join(temp, d), { recursive: true });
  fs.symlinkSync(outside, path.join(temp, 'armo-sensor-link'));
  const d = path.join(temp, 'armo-sensor-new');
  const r = spawnSync('/bin/sh', ['-c', `set -e\nD=${host.shq(d)}\n${host.OLD_FOLDERS}\npwd -P`], { cwd: d, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), d);
  assert.deepEqual(fs.readdirSync(temp).sort(), ['armo-sensor-new', 'other']);
  assert.ok(fs.existsSync(path.join(outside, 'keep')));
  assert.ok(host.startScript(d).includes(host.OLD_FOLDERS));
});

test('startScript: a temp folder that the job swaps for a link does not lead root to another folder', () => {
  const root = fs.realpathSync(tmp());
  for (const d of ['_temp/armo-sensor-new', '_temp/armo-sensor-old', 'other/armo-sensor-live']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const d = path.join(root, '_temp/armo-sensor-new');
  const r = spawnSync('/bin/sh', ['-c', `D=${host.shq(d)}\ncd -P -- "$D"\nmv ${root}/_temp ${root}/moved\nln -s ${root}/other ${root}/_temp\n${host.OLD_FOLDERS}`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(path.join(root, 'other')), ['armo-sensor-live']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'moved')), ['armo-sensor-new']);
});

// Runs the end script with a stub systemctl. Returns its calls and what stays.
function endOn(workDir, owner) {
  const root = fs.realpathSync(tmp());
  const [runDir, keyDir, bin] = ['run', 'key', 'bin'].map((n) => path.join(root, n));
  for (const x of [runDir, keyDir, bin]) fs.mkdirSync(x);
  if (owner) fs.writeFileSync(path.join(runDir, 'owner'), `${owner}\n100:5000\n`);
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\necho "$1" >> ${root}/calls\n[ "$1" != show ] || echo ActiveState=active\n[ "$1" != is-active ] || echo inactive\n`, { mode: 0o755 });
  const r = spawnSync('/bin/sh', ['-c', host.endScript(workDir, 1, { runDir, keyDir, stage: path.join(root, 'stage') })], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  const calls = fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8') : '';
  return { status: r.status, stopped: /^stop$/m.test(calls), key: fs.existsSync(keyDir), owner: fs.existsSync(path.join(runDir, 'owner')) };
}

test('endScript stops its own sensor and frees the machine', () => {
  const d = fs.realpathSync(tmp());
  assert.deepEqual(endOn(d, d), { status: 0, stopped: true, key: false, owner: false });
  // A start that failed before its claim: as before.
  assert.deepEqual(endOn(d), { status: 0, stopped: true, key: false, owner: false });
  assert.equal(host.readUnitState(d, undefined, 'unit.final').active, true);
});

test('endScript leaves the sensor of another job alone and does not call it its own', () => {
  const d = fs.realpathSync(tmp());
  assert.deepEqual(endOn(d, '/r2/_temp/armo-sensor-b'), { status: 0, stopped: false, key: true, owner: true });
  assert.equal(host.readUnitState(d, undefined, 'unit.final').active, false);
});
