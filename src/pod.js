'use strict';
// Runs the sensor inside a runner pod of Actions Runner Controller in dind mode
// (Docker-in-Docker). The pod has a privileged container with its own Docker
// daemon, and the job may use that daemon. The step asks it for one privileged
// container, `armo-sensor`, which enters the namespaces of the dind container
// and runs the sensor there. No change in the cluster, no image download.
// eBPF sees the whole node: ARMO_POD_MNTNS tells the sensor its own pod, and the
// sensor drops all other events.
// The pod has no systemd: podScript supervises the sensor and writes the same
// state files into the work folder as the units on a host (host.js).

const fs = require('node:fs');
const path = require('node:path');
const docker = require('./docker');
const host = require('./host');

const CONTAINER = 'armo-sensor';
const IMAGE = 'armo-sensor-launch:local';
const AGENT = '/usr/sbin/host-agent';
// As systemd's default start limit: this many starts in this time end it.
const START_LIMIT = 5;
const START_LIMIT_SEC = 10;
const CLEANUP_MS = 3000;

// True when the daemon behind the socket is the runner pod's own daemon, and not
// the Docker of a node (a socket mounted from the node): the sensor must never
// start outside its pod. The daemon must say that it runs in a container, and
// have the pod's host name (the containers of a pod share it, also with the
// node's network, where it is the node's name). `inJobContainer`: a `container:`
// job has a host name of its own; the runner pod is named after the runner.
async function isPodDaemon(api, { hostname, runnerName, inJobContainer }, timeoutMs) {
  try {
    const res = await api.request('GET', '/info', { timeoutMs });
    if (res.status !== 200) return false;
    const info = JSON.parse(res.body.toString('utf8'));
    return Boolean(info.Name) && info.Name === (inJobContainer ? runnerName : hostname) &&
      /\(containerized\)$/.test(info.OperatingSystem || '');
  } catch (err) {
    return false;
  }
}

// The number of the step's own mount namespace: the runner container, or the job
// container of a `container:` job.
function mountNamespace(stat = fs.statSync) {
  return String(stat('/proc/self/ns/mnt').ino);
}

// A sensor without pod mode ignores ARMO_POD_MNTNS and reports every pod of the
// node: it must not start. The binary holds the name of each variable it reads.
function hasPodMode(binary) {
  return fs.readFileSync(binary).includes('ARMO_POD_MNTNS');
}

// A file that /bin/sh reads. Single quotes: the values hold text of the job (a
// branch name), which must never run as a command.
function shellEnv(env) {
  return Object.entries(env)
    .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && v !== undefined && v !== '')
    .map(([k, v]) => `export ${k}=${host.shq(String(v).replace(/[\r\n]+/g, ' '))}\n`)
    .join('');
}

// Installs the sensor in the dind container, then supervises it until the job
// end (TERM). It restarts the sensor after a failure, not after a clean exit.
// Exit 3 and 4 as in host.startScript.
// In { }: sh reads all of it before it runs, so a job step that changes the file
// later cannot change this root script.
function podScript(hd, binSha) {
  return [
    '{',
    ...host.installLines(hd, binSha, { files: ['key', 'agent.env'] }),
    'trap - EXIT TERM INT HUP',
    'set +e',
    ...superviseLines(),
    '}',
    '',
  ].join('\n');
}

// The supervisor. The tests run it with other paths.
function superviseLines({ agent = AGENT, runDir = host.RUN_DIR, keyDir = host.KEY_DIR, envFile = host.ENV_FILE, logFile = host.LOG_FILE } = {}) {
  const status = host.shq(`${runDir}/status.json`);
  const marker = host.shq(`${runDir}/.status.mirrored`);
  return [
    'up() { awk \'{printf "%.0f", $1*1000000}\' /proc/uptime; }',
    `run() { ( . ${envFile}; export HOME=/root; umask 077; exec ${agent} ) >>${logFile} 2>&1 & pid=$!; started=$(up); st=active; }`,
    // The lines that host.readUnitState reads.
    'unit() { printf \'ActiveState=%s\\nNRestarts=%s\\nExecMainStatus=%s\\nExecMainStartTimestampMonotonic=%s\\nUptimeUs=%s\\nNowMs=%s000\\n\' "$st" "$restarts" "$code" "$started" "$(up)" "$(date +%s)" | put "$1"; }',
    // In the background with wait: TERM ends the wait at once.
    // Z: the sensor has exited, and the kernel still removes its probes. That can take seconds.
    'alive() { grep -q "^State:.[^Z]" "/proc/$pid/status" 2>/dev/null; }',
    'nap() { sleep "$1" & wait $!; }',
    'restarts=0; code=0; starts=1; stop=; last=; n=0',
    "trap 'stop=1' TERM",
    'run; window=$started',
    't4=$(ms)',
    'echo "$t0 $t1 $t2 $t3 $t4" | put start.times',
    'while [ -z "$stop" ]; do',
    '  if [ "$st" = active ] && ! kill -0 "$pid" 2>/dev/null; then',
    '    wait "$pid"; code=$?',
    `    if [ $(( ($(up) - window) / 1000000 )) -ge ${START_LIMIT_SEC} ]; then window=$(up); starts=0; fi`,
    '    if [ "$code" -eq 0 ]; then st=inactive',
    `    elif [ "$starts" -ge ${START_LIMIT} ]; then st=failed`,
    '    else st=activating; unit unit.state; nap 1; [ -n "$stop" ] && break; restarts=$((restarts+1)); starts=$((starts+1)); run; fi',
    '  fi',
    '  if [ "$st $restarts" != "$last" ]; then last="$st $restarts"; unit unit.state; fi',
    // As in host.mirrorScript: read the root-owned source only.
    `  if [ -f ${status} ] && { [ ! -e ${marker} ] || [ ${status} -nt ${marker} ]; }; then`,
    `    : > ${marker}`,
    `    put status.json < ${status}`,
    `    if grep -qE '"state": *"(ready|error)"' ${status}; then n=300; fi`,
    '  fi',
    `  if [ "$n" -lt 300 ]; then n=$((n+1)); nap 0.1; else nap ${host.MIRROR_SLOW_SEC}; fi`,
    'done',
    // The job end: the state as the job left it, then the last flush.
    'if [ "$st" = active ] && ! alive; then',
    '  st=failed; code=; i=0',
    '  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 20 ]; do nap 0.1; i=$((i+1)); done',
    '  kill -0 "$pid" 2>/dev/null || { wait "$pid"; code=$?; }',
    'fi',
    'unit unit.final',
    'i=0',
    'if [ "$st" = active ]; then',
    '  kill -USR1 "$pid"',
    '  while alive && [ "$i" -lt 50 ]; do nap 0.1; i=$((i+1)); done',
    'fi',
    'if [ "$st" = active ] && alive; then echo timeout | put end.result; kill -9 "$pid"; else echo "exited $i" | put end.result; fi',
    `rm -rf ${keyDir}`,
    'exit 0',
  ];
}

// Runs `sh <shArgs>` in the dind container. The dind image has busybox, and it
// runs through the image's own loader, so the sensor's container needs no
// files: its image is empty.
// PID 1 must be the dind container's own. In a pod with hostPID it is the node's,
// and with shareProcessNamespace the pod's pause container: exit 7, nothing runs.
// (5 and 6 are host.startScript's own refusals.)
const ENTER = [
  'l=$1; shift',
  `b() { "$l" --library-path ${host.HOST_ROOT}/lib:${host.HOST_ROOT}/usr/lib ${host.HOST_ROOT}/bin/busybox "$@"; }`,
  `if [ "$(b stat -c %d:%i /proc/1/root/)" != "$(b stat -c %d:%i ${host.HOST_ROOT}/)" ]; then echo "PID 1 is not in the dind container (hostPID or shareProcessNamespace)" >&2; exit 7; fi`,
  // exec: the signals of the Docker API reach the script itself.
  `exec "$l" --library-path ${host.HOST_ROOT}/lib:${host.HOST_ROOT}/usr/lib ${host.HOST_ROOT}/bin/busybox nsenter -t 1 -m -u -i -n -- /bin/sh "$@"`,
].join('\n');

function containerBody(shArgs, arch) {
  const cpu = arch === 'arm64' ? 'aarch64' : 'x86_64';
  const root = host.HOST_ROOT;
  const loader = `${root}/lib/ld-musl-${cpu}.so.1`;
  return {
    Image: IMAGE,
    User: '0:0',
    Entrypoint: [loader],
    Cmd: ['--library-path', `${root}/lib:${root}/usr/lib`, `${root}/bin/busybox`, 'sh', '-c', ENTER, 'armo', loader, ...shArgs],
    HostConfig: {
      Privileged: true,
      PidMode: 'host',
      NetworkMode: 'host',
      CgroupnsMode: 'host',
      Mounts: [{ Type: 'bind', Source: '/', Target: root, ReadOnly: true }],
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// hostDir: the work folder as the dind container sees it.
function podRunner(api, { hostDir, workDir, arch, now = Date.now, pollMs = 100 }) {
  const remove = (timeoutMs = 5000) => api.request('DELETE', `/containers/${CONTAINER}?force=1`, { timeoutMs }).catch(() => {});

  async function inspect(timeoutMs) {
    const res = await api.request('GET', `/containers/${CONTAINER}/json`, { timeoutMs });
    if (res.status !== 200) return { running: false };
    const s = JSON.parse(res.body.toString('utf8')).State || {};
    return { running: Boolean(s.Running), code: s.ExitCode };
  }

  async function mustBe(want, what, method, p, opts) {
    const res = await api.request(method, p, opts);
    if (res.status !== want) throw new Error(`${what}: ${host.apiError(res)}`);
  }

  async function importImage(left) {
    const [repo, tag] = IMAGE.split(':');
    await mustBe(200, 'image', 'POST', `/images/create?fromSrc=-&repo=${repo}&tag=${tag}`, { buffer: docker.tarOneFile('armo', 'armo\n'), timeoutMs: left() });
  }

  async function start(shArgs, left) {
    await mustBe(201, 'create', 'POST', `/containers/create?name=${CONTAINER}`, { json: containerBody(shArgs, arch), timeoutMs: left() });
    await mustBe(204, 'start', 'POST', `/containers/${CONTAINER}/start`, { timeoutMs: left() });
  }

  // Deletes the key when podScript could not: its container was removed or
  // stopped by force. Returns false when the key may still be there.
  async function deleteKey(left) {
    for (const f of ['key', 'agent.env']) fs.rmSync(path.join(workDir, f), { force: true });
    await remove(left());
    try {
      await importImage(left); // a job step can have pruned it
      await start(['-c', `rm -rf ${host.KEY_DIR} ${host.RUN_STAGE}.*`], left);
      const res = await api.request('POST', `/containers/${CONTAINER}/wait`, { timeoutMs: left() });
      return res.status === 200 && JSON.parse(res.body.toString('utf8')).StatusCode === 0;
    } catch (err) {
      return false;
    } finally {
      await remove(left());
    }
  }

  return {
    kind: 'pod',
    hostDir,
    // Starts the sensor's container. Returns when podScript has started the
    // sensor, or has failed.
    async runScript(scriptPath, timeoutMs) {
      const end = now() + timeoutMs;
      const left = () => Math.max(1000, end - now());
      const timesFile = path.join(workDir, 'start.times');
      try {
        fs.rmSync(timesFile, { force: true });
        await remove(); // an earlier start in the same job
        await importImage(left);
        await start([hostDir + scriptPath.slice(workDir.length)], left);
        while (!fs.existsSync(timesFile)) {
          const c = await inspect(left());
          if (!c.running) {
            const logs = await api.request('GET', `/containers/${CONTAINER}/logs?stdout=1&stderr=1&tail=5`, { timeoutMs: left() }).catch(() => undefined);
            const text = logs && logs.status === 200 ? logs.body.toString('utf8').replace(/[^\x20-\x7e\n]/g, '') : '';
            await remove();
            return { ok: false, code: c.code, detail: `exit ${c.code}${text ? `: ${host.lastLine(text)}` : ''}` };
          }
          if (now() >= end) throw new Error('timed out');
          await sleep(pollMs);
        }
        return { ok: true };
      } catch (err) {
        await deleteKey(() => 3000);
        return { ok: false, detail: (err && (err.code || err.message)) || 'the Docker daemon failed' };
      }
    },
    // The job end: podScript sends the last events and deletes the key.
    // `ran`: the sensor still ran when the job ended. The cleanup after a failure
    // has its own short time: the job end report must still go out.
    async finish(timeoutMs) {
      let end = now() + timeoutMs;
      const left = () => Math.max(200, end - now());
      let ran = false;
      try {
        const c = await inspect(left());
        if (!c.running) {
          // A job step stopped or removed the container: podScript wrote no
          // last state, and the state file still says "active".
          host.writeScript(workDir, 'unit.final', `ActiveState=failed\n${Number.isInteger(c.code) ? `ExecMainStatus=${c.code}\n` : ''}`);
          return (await deleteKey(left)) ? { ok: true, ran } : { ok: false, ran, detail: 'the sensor container was gone, and the key file could not be deleted' };
        }
        await mustBe(204, 'stop', 'POST', `/containers/${CONTAINER}/kill?signal=SIGTERM`, { timeoutMs: left() });
        ran = true;
        const res = await api.request('POST', `/containers/${CONTAINER}/wait`, { timeoutMs: left() });
        const code = res.status === 200 ? JSON.parse(res.body.toString('utf8')).StatusCode : undefined;
        if (code !== 0) throw new Error(`the sensor's supervisor ended with exit ${code}`);
        return { ok: true, ran };
      } catch (err) {
        end = now() + CLEANUP_MS;
        await deleteKey(left);
        return { ok: false, ran, detail: (err && (err.code || err.message)) || 'the Docker daemon failed' };
      } finally {
        await remove(Math.max(1000, left()));
      }
    },
  };
}

module.exports = { CONTAINER, isPodDaemon, hasPodMode, mountNamespace, shellEnv, podScript, superviseLines, containerBody, podRunner };
