'use strict';
// Runs the sensor on the host as the systemd unit `armo-sensor`.
// One host script for both job types:
//   - plain job: the script runs with `sudo -n`;
//   - `container:` job: a launcher container from the job's own image,
//     privileged and in the host PID namespace, runs the host's own nsenter
//     through the host's dynamic loader, so the job image needs no sh or
//     nsenter (distroless works). The agent itself always runs on the host.
// A small mirror unit copies the unit state and the agent's status file into
// the work folder, so the action reads the same files on both job types.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const UNIT = 'armo-sensor';
const MIRROR_UNIT = 'armo-sensor-mirror';
const RUN_DIR = '/run/armo/runner-sensor';
const KEY_DIR = '/run/armo-key';
const KEY_FILE = `${KEY_DIR}/access-key`;
const ENV_FILE = `${KEY_DIR}/agent.env`;
const LOG_FILE = `${RUN_DIR}/agent.log`;
const READY_LINE = 'started open tracing'; // agents without a status file
const LAUNCHER = 'armo-sensor-launch';
// Staging folders for the package files, on the same file system as
// /usr/sbin, so the move into place stays a rename.
const RUN_STAGE = '/usr/sbin/.armo-stage';
const HOST_ROOT = '/armo-host';

function shq(v) {
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
}

// systemd EnvironmentFile format: KEY="value" with C escapes.
function envFile(env) {
  return Object.entries(env)
    .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && v !== undefined && v !== '')
    .map(([k, v]) => `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`)
    .join('\n') + '\n';
}

// `put NAME` writes stdin to $D/NAME as root without ever opening a path
// that job code can change. In a subshell: enter $D (and check that it is
// $D, not a link to another folder), create a new 0700 root folder there
// (mktemp -d), enter it (the job cannot add or swap anything inside), write
// the file there, then rename it over ../NAME (-T: never into a folder). The
// rename replaces a planted link; it never writes through it. Never fails
// the calling script.
// The temp folder is checked after it is entered (real path, owned by root),
// so a job that renames it and plants a link of the same name is refused.
const PUT = [
  'put() (',
  '  cd -P -- "$D" 2>/dev/null && [ "$(pwd -P)" = "$D" ] || { cat >/dev/null; echo "armo: the work folder moved; $1 not written" >&2; exit 0; }',
  '  t=$(mktemp -d .armo.XXXXXX 2>/dev/null) || { cat >/dev/null; exit 0; }',
  '  cd -P -- "$t" 2>/dev/null && [ "$(pwd -P)" = "$D/$t" ] && [ -O . ] || { cat >/dev/null; exit 0; }',
  '  umask 022',
  '  cat > f && mv -fT f "../$1"; rm -f f',
  '  cd .. && rmdir -- "$t" 2>/dev/null',
  '  exit 0',
  ')',
].join('\n');

// Pins the shell's working folder to the real $D (checked after entering it),
// so every later relative name resolves inside it even if the job swaps the
// path $D for a link afterwards.
const PIN = 'cd -P -- "$D" 2>/dev/null && [ "$(pwd -P)" = "$D" ]';

// The start script. `hd` is the work folder as the host sees it; `binSha` is
// the sha256 of the agent binary as the action unpacked it (checked again
// after root moved it out of reach of the job).
// Exit 3: a package file is not what the action unpacked. Exit 4: the work
// folder moved. Exit 5: see refuseNodeLines (only with `refuseNode`). Exit 6:
// see refuseHostAgentLines (only with `refuseHostAgent`). Exit 8: see claimLines.
function startScript(hd, binSha, { refuseNode = false, refuseHostAgent = false } = {}) {
  return [
    ...(refuseNode ? refuseNodeLines() : []),
    ...(refuseHostAgent ? refuseHostAgentLines() : []),
    ...claimLines(hd),
    ...installLines(hd, binSha, {
      files: ['key', 'agent.env', 'mirror.sh'],
      // An earlier start in the same job: stop it before its files go. Only
      // when a unit exists: systemctl on an unknown unit costs time.
      stopOld: [
        `if systemctl list-units --all --plain --no-legend ${UNIT}.service ${MIRROR_UNIT}.service | grep -q .; then`,
        `  systemctl stop ${UNIT} ${MIRROR_UNIT} 2>/dev/null || true`,
        `  systemctl reset-failed ${UNIT} ${MIRROR_UNIT} 2>/dev/null || true`,
        'fi',
        OLD_FOLDERS,
      ],
    }),
    ...UNIT_LINES,
    '',
  ].join('\n');
}

// Ends the script with exit 5 when the host is a Kubernetes node. A `container:`
// job of a runner pod that uses the node's Docker looks like one on a VM, but the
// sensor would run on the node and report every pod. A kubelet in a PID namespace
// of its own is a test cluster in Docker (kind), not this host's.
function refuseNodeLines(proc = '/proc') {
  return [
    `for p in ${proc}/[0-9]*; do`,
    '  case "$(cat "$p/comm" 2>/dev/null)" in kubelet|kubelite|k3s-server|k3s-agent) ;; *) continue ;; esac',
    `  if [ "$(readlink "$p/ns/pid")" = "$(readlink ${proc}/1/ns/pid)" ]; then echo "this host is a Kubernetes node" >&2; exit 5; fi`,
    'done',
  ];
}

// Ends the script with exit 6 when the ARMO host agent is installed on the machine
// (its deb or rpm package). The sensor uses the same paths, so a start would replace
// the binary and the config of that agent, and they stay after the job.
function refuseHostAgentLines(root = '') {
  return [
    `for d in ${['/etc', '/lib', '/usr/lib'].map((d) => `${root}${d}/systemd/system`).join(' ')}; do`,
    '  if [ -e "$d/host-agent.service" ]; then echo "the ARMO host agent is installed on this machine" >&2; exit 6; fi',
    'done',
  ];
}

// Runs the rest of the script under a lock, so a start never runs during another
// start or during a job end (its last flush takes up to 5 s). Without flock it runs
// without the lock.
function lockLines(runDir, waitSec) {
  return [
    `install -d -m 0700 ${runDir}`,
    `if true > ${runDir}/lock; then exec 9> ${runDir}/lock; flock -w ${waitSec} 9 2>/dev/null || true; fi`,
  ];
}

// One machine has one sensor, and it belongs to one job. The file `owner` in the run
// folder names that job: its work folder, then the runner processes that ran when it
// started ("pid:start time", one per line). Ends the script with exit 8 when the owner
// is a job of another runner and one of these processes still runs: a start would stop
// that job's sensor. An owner with no such process was killed: its sensor is replaced.
// The list has the processes of all runners, because a `container:` job cannot tell
// which one is its own. So after a kill, a job that already ran then delays the new start.
// An owner with the same temp folder is an earlier job of this runner, or this job.
function claimLines(hd, { proc = '/proc', runDir = RUN_DIR } = {}) {
  const owner = `${runDir}/owner`;
  return [
    `D=${shq(hd)}`,
    ...lockLines(runDir, 10),
    // Fields 3 and 22 of stat: the state and the start time. Z: dead, and nobody reaped it.
    `w=$(for c in $(grep -lxF Runner.Worker ${proc}/[0-9]*/comm 2>/dev/null); do p=\${c%/comm}; s=$(cut -d' ' -f3,22 "$p/stat" 2>/dev/null) || continue; case "$s" in Z*|'') ;; *) echo "\${p##*/}:\${s#* }" ;; esac; done)`,
    `o=$(head -n 1 ${owner} 2>/dev/null) || o=`,
    'if [ -n "$o" ] && [ "${o%/*}" != "${D%/*}" ]; then',
    `  for x in $w; do if grep -qxF "$x" ${owner}; then echo "the sensor of another job runs on this machine" >&2; exit 8; fi; done`,
    'fi',
    `printf '%s\\n' "$D" $w > ${owner}`,
  ];
}

// Removes the work folders of earlier jobs next to $D. A `container:` job that was
// killed leaves one that belongs to root, and the runner cannot delete it. rm never
// follows a link, and cd -P goes to the real parent: a plain `cd ..` in dash goes by
// the path name, which job code can change.
const OLD_FOLDERS = '( cd -P .. && for f in armo-sensor armo-sensor-*; do [ "$f" = "${D##*/}" ] || rm -rf -- "$f"; done ) || true';

// The part of the start that a host and a runner pod (src/pod.js) share: check
// the package files, install them, and put the key in a root-only folder.
// `files`: the files of the action itself, next to pkg/.
function installLines(hd, binSha, { files, stopOld = [] }) {
  const own = files.join(' ');
  return [
    'set -e',
    `D=${shq(hd)}`,
    `BINSHA=${shq(binSha || '')}`,
    PUT,
    `${PIN} || { echo "the work folder moved" >&2; exit 4; }`,
    // Milliseconds since the epoch, for the start-up measurement. Never fails:
    // a date without %3N gives 0, and the parts are computed in Node.
    `ms() { v=$(date +%s%3N 2>/dev/null) || v=0; case "$v" in *[!0-9]*|'') v=0 ;; esac; echo "$v"; }`,
    't0=$(ms)',
    ...stopOld,
    't1=$(ms)',
    // All input files are in folders the job can change. Move them (no
    // copy: the binary is large) into a new root-only staging folder first.
    // Only there, where the job cannot swap them any more, check that each is
    // a regular file (not a link), that the binary is the one the action
    // unpacked, and only then change owner and mode. Relative names: the
    // working folder is pinned to the real $D (and pkg is pinned the same way).
    `S=$(mktemp -d ${RUN_STAGE}.XXXXXX)`,
    // set -e also applies inside the trap: on success $S is already gone and
    // rmdir fails. So the trap turns it off and keeps the script's own status
    // (exit 3 or 4 must stay).
    `trap 'rc=$?; set +e; rm -f "$S"/* 2>/dev/null; rmdir "$S" 2>/dev/null; exit $rc' EXIT`,
    // A timeout sends TERM (sudo passes it on): exit, so the EXIT trap still
    // cleans $S. A SIGKILL skips all traps; the end script removes leftovers.
    "trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP",
    '( cd -P -- pkg && [ "$(pwd -P)" = "$D/pkg" ] && for f in host-agent config.json ig-config.yaml; do mv -fT "$f" "$S/$f"; done ) || { echo "the package folder moved" >&2; exit 4; }',
    `for f in ${own}; do mv -fT "$f" "$S/$f"; done`,
    `for f in host-agent config.json ig-config.yaml ${own}; do`,
    '  if [ -L "$S/$f" ] || [ ! -f "$S/$f" ]; then echo "$f is not a regular file" >&2; exit 3; fi',
    'done',
    'if [ -n "$BINSHA" ] && ! echo "$BINSHA  $S/host-agent" | sha256sum -c >/dev/null 2>&1; then echo "host-agent changed after the checksum check" >&2; exit 3; fi',
    'chown 0:0 "$S"/*',
    'chmod 0755 "$S/host-agent"',
    'chmod 0644 "$S/config.json" "$S/ig-config.yaml"',
    'chmod 0400 "$S/key" "$S/agent.env"',
    'mkdir -p /etc/host-agent /root/.ig',
    'mv -fT "$S/host-agent" /usr/sbin/host-agent',
    'mv -fT "$S/config.json" /etc/host-agent/config.json',
    'mv -fT "$S/ig-config.yaml" /root/.ig/config.yaml',
    't2=$(ms)',
    // Root-only: the agent log may hold secrets of the job.
    `install -d -m 0700 ${RUN_DIR}`,
    'install -d -m 0755 /var/lib/host-agent/profiles',
    `install -d -m 0700 ${KEY_DIR}`,
    `mv -fT "$S/key" ${KEY_FILE}`,
    `mv -fT "$S/agent.env" ${ENV_FILE}`,
    `if [ -f "$S/mirror.sh" ]; then mv -fT "$S/mirror.sh" ${RUN_DIR}/mirror.sh; fi`,
    'rmdir "$S"',
    `rm -f ${RUN_DIR}/status.json ${RUN_DIR}/.status.mirrored ${LOG_FILE} unit.state unit.final status.json log-ready end.result`,
    't3=$(ms)',
  ];
}

const UNIT_LINES = [
  // Restart after a crash, not after the job-end signal (SIGUSR1). No
  // --collect: a failed unit stays loaded, so its exit status and restart
  // count stay readable. The job end is a stop request: systemd sends
  // SIGUSR1 to the main process only (KillMode=mixed), never restarts a
  // stopped unit, and kills what is left after 5 s (the flush wait).
  // --no-block: do not wait for systemd's job queue.
  `systemd-run --quiet --no-block --unit=${UNIT} -p Restart=on-failure -p RestartSec=1 ` +
    `-p RestartPreventExitStatus=SIGUSR1 -p KillMode=mixed -p KillSignal=SIGUSR1 -p TimeoutStopSec=5 ` +
    `-p UMask=0077 -p EnvironmentFile=${ENV_FILE} ` +
    `-p StandardOutput=append:${LOG_FILE} -p StandardError=append:${LOG_FILE} /usr/sbin/host-agent`,
  `systemd-run --quiet --no-block --unit=${MIRROR_UNIT} --collect -p UMask=0022 /bin/sh ${RUN_DIR}/mirror.sh "$D"`,
  't4=$(ms)',
  // Raw stamps only: no arithmetic after the units started, so a timing
  // problem can never turn a good start into a failed one.
  'echo "$t0 $t1 $t2 $t3 $t4" | put start.times || true',
];

// "stop-old 3 install 40 key 12 units 210" (ms), or undefined.
function readStartTimes(dir, fsx) {
  try {
    const t = String((fsx || fs).readFileSync(path.join(dir, 'start.times'), 'utf8')).trim().split(/\s+/).map(Number);
    if (t.length !== 5 || t.some((n) => !Number.isFinite(n) || n <= 0)) return undefined;
    return `stop-old ${t[1] - t[0]} install ${t[2] - t[1]} key ${t[3] - t[2]} units ${t[4] - t[3]}`;
  } catch (err) {
    return undefined;
  }
}

// Copies the unit state, the status file and a "log ready" marker into $1.
// Root-owned copy under /run, so job steps cannot change it.
// During the start (until the status file holds a final state, ready or
// error, or for MIRROR_FAST_ROUNDS rounds) a round runs every 0.1 s, so the
// action sees ready soon after the agent writes it. Such a round only checks
// with the shell's own -nt test whether the status file changed, and copies
// it if so: the agent starts on 2 vCPUs, and a full round forks about 8
// processes. Every fifth round, and every round after the start (one every
// 2 s), is a full round: the unit state and the "log ready" marker too.
const MIRROR_FAST_ROUNDS = 300;
// After the start, one round every 2 s. Each round forks processes, and the
// agent handles every process start and file open as an event, so a 0.5 s
// loop made about 30 % of the agent's events in a build (2026-12-16 profile).
const MIRROR_SLOW_SEC = 2;
// One reading of the agent unit, in the format readUnitState reads.
// ExecMainStartTimestampMonotonic: when the current agent process started
// (after a restart: the restart time), in microseconds since boot. UptimeUs
// and NowMs are taken with the reading, so a file that is not rewritten
// still dates the last restart.
const UNIT_SHOW = `systemctl show ${UNIT} -p ActiveState -p SubState -p NRestarts -p MainPID -p ExecMainStatus -p ExecMainCode -p ExecMainStartTimestampMonotonic 2>/dev/null`;
const UNIT_PUT = (name) => `{ printf '%s\\n' "$s"; echo "UptimeUs=$(awk '{printf "%.0f", $1*1000000}' /proc/uptime)"; echo "NowMs=$(date +%s%3N)"; } | put ${name}`;
function mirrorScript(opts = {}) {
  const runDir = opts.runDir || RUN_DIR;
  const logFile = opts.logFile || LOG_FILE;
  return [
    'D="$1"',
    PUT,
    'n=0',
    'last=',
    'while :; do',
    `  if [ "$n" -ge ${MIRROR_FAST_ROUNDS} ] || [ $((n % 5)) -eq 0 ]; then`,
    // Only a successful reading replaces unit.state: a failed systemctl call
    // must not look like a stopped unit. Written only when the reading changes.
    `    if s=$(${UNIT_SHOW}) && [ -n "$s" ] && [ "$s" != "$last" ]; then last=$s; ${UNIT_PUT('unit.state')}; fi`,
    `    if [ ! -e "$D/log-ready" ] && grep -qF ${shq(READY_LINE)} ${shq(logFile)} 2>/dev/null; then : | put log-ready; fi`,
    '  fi',
    // Copy when the source is newer than a root-owned marker under the run
    // folder, never than the copy: job steps control $D and could give the
    // copy a future time to stop all later copies. The missing marker needs
    // its own test: in dash (/bin/sh on Ubuntu) -nt is false when a file is
    // missing. The marker is written (time: now) before the copy, so a write
    // during the copy is copied in the next round, unless it gets the same
    // file time (the kernel's file clock steps every few ms; the agent
    // writes starting and ready seconds apart). A plain write, not touch -r:
    // setting a file time explicitly raises the agent's touch alert.
    `  if [ -f ${shq(runDir + '/status.json')} ] && { [ ! -e ${shq(runDir + '/.status.mirrored')} ] || [ ${shq(runDir + '/status.json')} -nt ${shq(runDir + '/.status.mirrored')} ]; }; then`,
    `    : > ${shq(runDir + '/.status.mirrored')}`,
    `    put status.json < ${shq(runDir + '/status.json')}`,
    // Read the root-owned source, never the copy: job steps control $D, so a
    // planted link or FIFO there must not be opened as root.
    `    if [ "$n" -lt ${MIRROR_FAST_ROUNDS} ] && grep -qE '"state": *"(ready|error)"' ${shq(runDir + '/status.json')} 2>/dev/null; then n=${MIRROR_FAST_ROUNDS}; fi`,
    '  fi',
    `  if [ "$n" -lt ${MIRROR_FAST_ROUNDS} ]; then n=$((n+1)); sleep 0.1; else sleep ${MIRROR_SLOW_SEC}; fi`,
    'done',
    '',
  ].join('\n');
}

// The end script: one fresh reading of the agent unit into unit.final (the
// mirror's copy can be up to 2 s old, so a crash right before the job end
// would still read as running), a stop request (systemd sends the job-end signal SIGUSR1
// and never restarts a stopped unit), a wait of up to waitSec for the last
// flush, then the key and any staging folder of a killed start are deleted
// and both units stopped. Idempotent: it also runs after a start that failed
// half way. When the machine's sensor belongs to another job (claimLines), it
// leaves it alone and writes that this job has none.
function endScript(hd, waitSec, { runDir = RUN_DIR, keyDir = KEY_DIR, stage = RUN_STAGE } = {}) {
  const tenths = Math.max(1, Math.round(waitSec * 10));
  // Active, or still flushing after the stop request.
  const busy = `case "$(systemctl is-active ${UNIT} 2>/dev/null)" in active|activating|deactivating|reloading) true ;; *) false ;; esac`;
  return [
    `D=${shq(hd)}`,
    PUT,
    // Relative names in the pinned work folder; a moved folder only skips this.
    `if ${PIN}; then rm -f key agent.env; fi`,
    ...lockLines(runDir, 3),
    `if [ -f ${runDir}/owner ] && [ "$(head -n 1 ${runDir}/owner)" != "$D" ]; then echo ActiveState=inactive | put unit.final; exit 0; fi`,
    // Before the stop request, so the reading shows the unit as the job left it.
    `if s=$(${UNIT_SHOW}) && [ -n "$s" ]; then ${UNIT_PUT('unit.final')}; fi`,
    `systemctl stop --no-block ${UNIT} 2>/dev/null || true`,
    'i=0',
    `while ${busy} && [ "$i" -lt ${tenths} ]; do sleep 0.1; i=$((i+1)); done`,
    `if ${busy}; then echo timeout | put end.result; else echo "exited $i" | put end.result; fi`,
    `rm -rf ${keyDir} ${stage}.*`,
    `systemctl stop --no-block ${UNIT} ${MIRROR_UNIT} 2>/dev/null || true`,
    `rm -f ${runDir}/owner`,
    '',
  ].join('\n');
}

// Writes the files the start script needs into the work folder (as the job
// sees it). The key and env files are 0600 and the start script moves them.
// `envText` replaces the systemd form of the environment file (a runner pod has
// no systemd).
function writeWorkFiles(dir, { env, accessKey, envText }) {
  fs.mkdirSync(dir, { recursive: true });
  const w = (name, content, mode) => {
    const p = path.join(dir, name);
    fs.rmSync(p, { force: true });
    fs.writeFileSync(p, content, { mode });
  };
  w('key', accessKey, 0o600);
  w('agent.env', envText || envFile(env), 0o600);
  w('mirror.sh', mirrorScript(), 0o644);
}

function writeScript(dir, name, content) {
  const p = path.join(dir, name);
  fs.rmSync(p, { force: true });
  fs.writeFileSync(p, content, { mode: 0o644 });
  return p;
}

// ---- Plain job: sudo -------------------------------------------------------

function defaultExec(cmd, args, opts) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: (opts && opts.timeoutMs) || 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', timedOut: Boolean(r.error && r.error.code === 'ETIMEDOUT') };
}

// The last line of a tool's output: where sh and sudo put the error.
function lastLine(s) {
  return String(s || '').trim().split('\n').pop().slice(0, 200);
}

function sudoRunner(exec) {
  const run = exec || defaultExec;
  return {
    kind: 'sudo',
    available(timeoutMs) {
      const r = run('sudo', ['-n', 'true'], { timeoutMs: Math.min(5000, timeoutMs || 5000) });
      return r.status === 0 ? { ok: true } : { ok: false, detail: 'sudo is not allowed without a password' };
    },
    async runScript(scriptPath, timeoutMs) {
      const r = run('sudo', ['-n', '/bin/sh', scriptPath], { timeoutMs });
      if (r.status === 0) return { ok: true };
      return { ok: false, code: r.status, detail: r.timedOut ? 'timed out' : lastLine(r.stderr) || `exit ${r.status}` };
    },
  };
}

// ---- container: job: the Docker socket launcher ----------------------------

const LOADERS = {
  x64: { loader: '/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2', libs: '/usr/lib/x86_64-linux-gnu' },
  arm64: { loader: '/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1', libs: '/usr/lib/aarch64-linux-gnu' },
};

function apiError(res) {
  let msg = '';
  try {
    msg = JSON.parse(res.body.toString('utf8')).message || '';
  } catch (err) {
    msg = res.body.toString('utf8');
  }
  return `HTTP ${res.status}${msg ? `: ${String(msg).split('\n')[0].slice(0, 200)}` : ''}`;
}

// The job container's image and the host path of `dir`, from the Docker API.
async function inspectSelf(api, containerId, dir, timeoutMs) {
  const res = await api.request('GET', `/containers/${encodeURIComponent(containerId)}/json`, { timeoutMs });
  if (res.status !== 200) return { ok: false, detail: `inspect of the job container: ${apiError(res)}` };
  const c = JSON.parse(res.body.toString('utf8'));
  let best;
  for (const m of c.Mounts || []) {
    const dest = String(m.Destination || '').replace(/\/+$/, '');
    if (dir === dest || dir.startsWith(`${dest}/`)) {
      if (!best || dest.length > best.dest.length) best = { dest, source: m.Source };
    }
  }
  if (!best) return { ok: false, detail: `the work folder ${dir} is not on a host mount` };
  return { ok: true, image: c.Config && c.Config.Image, hostDir: best.source + dir.slice(best.dest.length) };
}

// The container body that runs `sh <hostScript>` on the host. useHostNsenter:
// the host's nsenter through the host's loader (any job image), else the
// image's own nsenter.
// The host script never exits 126 or 127 through this wrapper, so those two
// codes always mean "the loader, nsenter or /bin/sh did not run", and the
// fallback can never run a script a second time.
const NO_127 = '/bin/sh "$1"; s=$?; if [ "$s" -eq 126 ] || [ "$s" -eq 127 ]; then exit 1; fi; exit "$s"';

function launcherBody(image, hostScript, arch, useHostNsenter) {
  const ns = ['-t', '1', '-m', '-u', '-i', '-n', '-p', '--', '/bin/sh', '-c', NO_127, 'armo-host', hostScript];
  const l = LOADERS[arch] || LOADERS.x64;
  const body = {
    Image: image,
    User: '0:0',
    Entrypoint: useHostNsenter ? [`${HOST_ROOT}${l.loader}`] : ['nsenter'],
    Cmd: useHostNsenter ? ['--library-path', `${HOST_ROOT}${l.libs}`, `${HOST_ROOT}/usr/bin/nsenter`, ...ns] : ns,
    HostConfig: { Privileged: true, PidMode: 'host', NetworkMode: 'none' },
  };
  if (useHostNsenter) body.HostConfig.Mounts = [{ Type: 'bind', Source: '/', Target: HOST_ROOT, ReadOnly: true }];
  return body;
}

// Runs one launcher container until it exits or `end` passes.
// Returns { ok } or { ok: false, detail, ran }: `ran` is false when the script
// surely did not run (create or start failed, or the loader or nsenter was
// not found: exit 126 or 127), so a second way may try it.
// A stopwatch: times[name] = milliseconds since the previous lap.
function stopwatch(now) {
  const clock = now || Date.now;
  const times = {};
  let mark = clock();
  return {
    times,
    lap(name) {
      const t = clock();
      times[name] = t - mark;
      mark = t;
    },
  };
}

// Creates the launcher container (it does not start it).
// Returns { ok, times } or { ok: false, ran: false, detail, times }.
async function createLauncher(api, name, body, end, now) {
  const clock = now || Date.now;
  const left = () => Math.max(1000, end - clock());
  const sw = stopwatch(now);
  await api.request('DELETE', `/containers/${name}?force=1`, { timeoutMs: left() }).catch(() => {});
  sw.lap('delete');
  let created;
  try {
    created = await api.request('POST', `/containers/create?name=${name}`, { json: body, timeoutMs: left() });
  } catch (err) {
    return { ok: false, ran: false, detail: (err && err.code) || 'launcher error', times: sw.times };
  }
  sw.lap('create');
  if (created.status !== 201) return { ok: false, ran: false, detail: `create: ${apiError(created)}`, times: sw.times };
  return { ok: true, times: sw.times };
}

async function runLauncher(api, name, body, end, now) {
  const created = await createLauncher(api, name, body, end, now);
  if (!created.ok) return created;
  return runCreated(api, name, end, now, created.times);
}

// Starts the created launcher, waits for it, removes it.
async function runCreated(api, name, end, now, createTimes) {
  const clock = now || Date.now;
  const left = () => Math.max(1000, end - clock());
  const sw = stopwatch(now);
  const times = sw.times;
  Object.assign(times, createTimes || {});
  const lap = (n) => sw.lap(n);
  const done = (r) => Object.assign(r, { times });
  try {
    const started = await api.request('POST', `/containers/${name}/start`, { timeoutMs: left() });
    lap('start');
    if (started.status !== 204) return done({ ok: false, ran: false, detail: `start: ${apiError(started)}` });
    const waited = await api.request('POST', `/containers/${name}/wait`, { timeoutMs: left() });
    lap('wait');
    const code = waited.status === 200 ? JSON.parse(waited.body.toString('utf8')).StatusCode : -1;
    if (code === 0) return done({ ok: true });
    const logs = await api.request('GET', `/containers/${name}/logs?stdout=1&stderr=1&tail=5`, { timeoutMs: left() }).catch(() => undefined);
    const text = logs && logs.status === 200 ? logs.body.toString('utf8').replace(/[^\x20-\x7e\n]/g, '') : '';
    return done({ ok: false, ran: code !== 126 && code !== 127, code, detail: `exit ${code}${text ? `: ${lastLine(text)}` : ''}` });
  } catch (err) {
    return done({ ok: false, ran: true, detail: (err && err.code) || 'launcher error' });
  } finally {
    await api.request('DELETE', `/containers/${name}?force=1`, { timeoutMs: 5000 }).catch(() => {});
    lap('cleanup');
  }
}

// "host-nsenter 0.5 s ok (delete 0.0, create 0.7 early, start 0.1, wait 0.4, cleanup 0.0)".
// The total counts only what the step waited for: an early create ran in
// parallel with the package download.
function describeAttempt(a) {
  const t = a.times || {};
  const s = (ms) => (ms === undefined ? '-' : (ms / 1000).toFixed(1));
  const waited = Object.entries(t).filter(([k]) => !(a.early && (k === 'delete' || k === 'create')));
  const total = waited.reduce((x, [, y]) => x + y, 0);
  return `${a.way} ${s(total)} s ${a.ok ? 'ok' : `failed (${a.detail})`} ` +
    `(delete ${s(t.delete)}, create ${s(t.create)}${a.early ? ' early' : ''}, start ${s(t.start)}, wait ${s(t.wait)}, cleanup ${s(t.cleanup)})`;
}

function launcherRunner(api, { image, hostDir, workDir, arch, now }) {
  // One name per runner (its temp folder on the host): several runners can use the
  // same Docker, and the next job of a runner removes a launcher that it left.
  const name = `${LAUNCHER}-${crypto.createHash('sha256').update(path.dirname(hostDir)).digest('hex').slice(0, 12)}`;
  return {
    kind: 'launcher',
    hostDir,
    // A script path in the work folder, as the host sees it.
    hostPath(p) {
      return hostDir + p.slice(workDir.length);
    },
    // Creates the first launcher early (in parallel with the package
    // download); runScript of the same path then only starts it.
    prepare(scriptPath, timeoutMs) {
      const end = (now || Date.now)() + timeoutMs;
      const hostScript = hostDir + scriptPath.slice(workDir.length);
      this.prepared = { scriptPath, created: createLauncher(api, name, launcherBody(image, hostScript, arch, true), end, now) };
    },
    // Removes an early-created launcher that will not be started (the main
    // step ended before the start). Best effort; the post step also removes it.
    async discard() {
      const prepared = this.prepared;
      this.prepared = undefined;
      if (!prepared) return;
      await prepared.created.catch(() => undefined);
      await api.request('DELETE', `/containers/${name}?force=1`, { timeoutMs: 5000 }).catch(() => {});
    },
    // Both ways share one deadline. The second way (the image's own nsenter)
    // runs only when the first surely did not run the script, so a script
    // never runs twice.
    async runScript(scriptPath, timeoutMs) {
      const end = (now || Date.now)() + timeoutMs;
      const hostScript = hostDir + scriptPath.slice(workDir.length);
      let firstResult;
      const prepared = this.prepared && this.prepared.scriptPath === scriptPath ? this.prepared : undefined;
      this.prepared = undefined;
      if (prepared) {
        const created = await prepared.created;
        firstResult = created.ok ? await runCreated(api, name, end, now, created.times) : created;
        firstResult.early = true;
      } else {
        firstResult = await runLauncher(api, name, launcherBody(image, hostScript, arch, true), end, now);
      }
      const first = Object.assign(firstResult, { way: 'host-nsenter' });
      if (first.ok || first.ran) return Object.assign({}, first, { attempts: [first] });
      const second = Object.assign(await runLauncher(api, name, launcherBody(image, hostScript, arch, false), end, now), { way: 'image-nsenter' });
      const attempts = [first, second];
      return second.ok
        ? Object.assign({}, second, { attempts })
        : { ok: false, attempts, code: second.code, detail: `${first.detail}; with the image's nsenter: ${second.detail}` };
    },
  };
}

// ---- Reading the mirror ----------------------------------------------------

// name: unit.state (the mirror's copy) or unit.final (the end script's reading).
function readUnitState(dir, fsx, name = 'unit.state') {
  try {
    const out = {};
    for (const line of String((fsx || fs).readFileSync(path.join(dir, name), 'utf8')).split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    const restarts = Number(out.NRestarts) || 0;
    // Wall-clock time of the current process start = now - (uptime - start).
    let lastRestartAt;
    const startUs = Number(out.ExecMainStartTimestampMonotonic);
    const upUs = Number(out.UptimeUs);
    const nowMs = Number(out.NowMs);
    // Only a plausible time: the process started before the sample.
    if (restarts > 0 && startUs > 0 && upUs >= startUs && nowMs > 0) {
      const t = nowMs - Math.round((upUs - startUs) / 1000);
      lastRestartAt = new Date(t).toISOString();
    }
    if (!out.ActiveState) return undefined; // no reading, not "stopped"
    return {
      active: out.ActiveState === 'active',
      state: out.ActiveState,
      restarts,
      lastRestartAt,
      exitStatus: out.ExecMainStatus ? Number(out.ExecMainStatus) : undefined,
    };
  } catch (err) {
    return undefined;
  }
}

function readStatus(dir, fsx) {
  try {
    return JSON.parse((fsx || fs).readFileSync(path.join(dir, 'status.json'), 'utf8'));
  } catch (err) {
    return undefined;
  }
}

function logReady(dir, fsx) {
  return (fsx || fs).existsSync(path.join(dir, 'log-ready'));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until the agent is ready and alive, it fails, or the deadline passes.
async function waitReady(dir, { deadlineAt, pollMs }, fsx, nowFn) {
  const now = nowFn || Date.now;
  const start = now();
  // The mirror copies the files every 0.1 s during the start (mirrorScript).
  const poll = pollMs || 100;
  let everActive = false;
  for (;;) {
    const unit = readUnitState(dir, fsx);
    if (unit) {
      if (unit.active) everActive = true;
      // `failed` is final (start limit reached); `inactive` after restarts too.
      // `activating` and `deactivating` happen inside an auto-restart.
      const final = unit.state === 'failed' || (unit.state === 'inactive' && (everActive || unit.restarts > 0));
      if (final) {
        return { ready: false, reason: 'sensor-exited', exitCode: unit.exitStatus, waitedMs: now() - start };
      }
      const status = readStatus(dir, fsx);
      if (status && status.state === 'error') {
        return { ready: false, reason: status.error === 'probes-failed' ? 'probes-failed' : 'unknown', waitedMs: now() - start };
      }
      if (unit.active && ((status && status.state === 'ready') || (!status && logReady(dir, fsx)))) {
        return { ready: true, restarts: unit.restarts, status, waitedMs: now() - start };
      }
    }
    if (now() >= deadlineAt) return { ready: false, reason: 'start-timeout', waitedMs: now() - start };
    await sleep(Math.min(poll, Math.max(0, deadlineAt - now())));
  }
}

function readEndResult(dir, fsx) {
  try {
    const s = String((fsx || fs).readFileSync(path.join(dir, 'end.result'), 'utf8')).trim();
    if (s === 'timeout') return { exited: false };
    const m = s.match(/^exited (\d+)/);
    return m ? { exited: true, waitedMs: Number(m[1]) * 100 } : undefined;
  } catch (err) {
    return undefined;
  }
}

module.exports = {
  UNIT,
  RUN_DIR,
  KEY_DIR,
  RUN_STAGE,
  LOG_FILE,
  MIRROR_SLOW_SEC,
  HOST_ROOT,
  PUT,
  apiError,
  lastLine,
  installLines,
  KEY_FILE,
  ENV_FILE,
  READY_LINE,
  LAUNCHER,
  shq,
  envFile,
  startScript,
  refuseNodeLines, refuseHostAgentLines, claimLines,
  OLD_FOLDERS,
  mirrorScript,
  endScript,
  writeWorkFiles,
  writeScript,
  sudoRunner,
  inspectSelf,
  launcherBody,
  runLauncher,
  describeAttempt,
  launcherRunner,
  readUnitState,
  readStatus,
  logReady,
  waitReady,
  readEndResult,
  readStartTimes,
};
