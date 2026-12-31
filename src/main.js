'use strict';
// armo-protection, main step: check the inputs and the runner, send "start
// attempted" (launch), start the sensor binary on the host as a systemd unit,
// wait until it is ready and alive. Plain job
// with sudo, `container:` job with the Docker socket launcher. Fail open: one
// deadline for the step, a watchdog, exit code 0 on every path.

// Installed before any require, so a load error or a stray exception also
// ends with exit code 0.
if (require.main === module) {
  const failOpen = (err) => {
    const why = String((err && err.message) || err).replace(/[\r\n%]+/g, ' ').slice(0, 300);
    process.stdout.write(`::warning title=ARMO protection::The ARMO protection step failed open: ${why}. The job continues.\n`);
    process.exitCode = 0;
  };
  process.on('uncaughtException', failOpen);
  process.on('unhandledRejection', failOpen);
}

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gh = require('./gh');
const identity = require('./identity');
const report = require('./report');
const docker = require('./docker');
const host = require('./host');
const pkgmod = require('./package');
const cluster = require('./cluster');
const pod = require('./pod');
const ctx = require('./context');

const DISCOVERY_TIMEOUT_MS = 5000;
const VERSIONS_FILE = path.join(__dirname, '..', 'sensor-artifact.json');

// Returns the path of the Docker socket, or '' when there is none.
function dockerSocket() {
  for (const p of ['/var/run/docker.sock', '/run/docker.sock']) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

function inContainer() {
  return fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
}

// 5 to 300 seconds for the whole main step (default 45).
function startTimeout(value) {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n)) return 45;
  return Math.min(300, Math.max(5, n));
}

function outcome(env, status, reason) {
  gh.setOutput('status', status, env);
  if (reason) gh.setOutput('reason', reason, env);
}

// The signals that the agent's status file marks as not "ok", in report
// order. An agent that writes no signals (older than this field): none.
const SIGNAL_ORDER = ['exec', 'open', 'connect', 'dns'];
function missingSignals(status) {
  const s = status && status.signals;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return [];
  const keys = [...SIGNAL_ORDER, ...Object.keys(s).filter((k) => !SIGNAL_ORDER.includes(k)).sort()];
  return keys.filter((k) => k in s && s[k] !== 'ok');
}

// A new folder for each job: on a machine that stays, the folder of an earlier
// `container:` job belongs to root, and a plain job could not write there.
// The name ends with the random part of the unit ID.
function workDirOf(env, unitId) {
  return path.join(env.RUNNER_TEMP || os.tmpdir(), `armo-sensor-${unitId.split(':').pop()}`);
}

// deps lets the tests replace the outside world.
async function runMain(deps) {
  const d = Object.assign(
    {
      env: process.env,
      fetchImpl: globalThis.fetch,
      facts: undefined,
      dockerSocket,
      inContainer,
      api: undefined, // Docker Engine API (container: jobs)
      exec: undefined, // child processes (sudo)
      fsx: undefined, // reads of the mirror files
      versions: undefined, // sensor-artifact.json
      hostname: os.hostname,
      randomHex: undefined,
      now: Date.now,
      clusterDns: undefined, // DNS of the cluster (runner pods on Kubernetes)
      mountNamespace: pod.mountNamespace,
      hasPodMode: pod.hasPodMode,
    },
    deps || {},
  );
  const env = d.env;
  const startedMs = d.now();
  const stepStartedAt = new Date(startedMs).toISOString();
  const customerGuid = gh.getInput('account-id', env);
  const accessKey = gh.getInput('access-key', env);
  gh.setSecret(customerGuid);
  gh.setSecret(accessKey);

  const apiUrl = gh.getInput('api-url', env) || 'api.armosec.io';
  const enabled = gh.getBooleanInput('enabled', true, env);
  const allowSelfHosted = gh.getBooleanInput('allow-self-hosted', false, env);
  const timeoutSec = startTimeout(gh.getInput('start-timeout', env));
  const deadlineAt = startedMs + timeoutSec * 1000;
  const left = () => Math.max(1000, deadlineAt - d.now());
  const keyInEnv = gh.getBooleanInput('key-in-env', false, env);
  const ci = identity.readCiIdentity(env, gh.getInput('check-run-id', env));
  const unitId = identity.makeUnitId(ci, d.randomHex);
  const action = ctx.actionInfo(env);
  const workDir = workDirOf(env, unitId);

  gh.saveState('unit-id', unitId, env);
  gh.saveState('step-started-at', stepStartedAt, env);
  gh.saveState('work-dir', workDir, env);
  gh.setOutput('unit-id', unitId, env);

  // 1. Inputs first, with a message that names the missing value.
  const missing = [];
  if (!customerGuid) missing.push('account-id');
  if (!accessKey) missing.push('access-key');
  if (missing.length === 2) {
    gh.notice('ARMO protection is off for this job: the inputs account-id and access-key are empty. A pull request from a fork, or a Dependabot run without Dependabot secrets, gets no secrets. Nothing is reported.');
    gh.saveState('launch', 'no-credential', env);
    outcome(env, 'not-protected', 'no-credential');
    return { launch: 'no-credential' };
  }
  if (missing.length === 1) {
    gh.warning(`ARMO protection is off for this job: the input ${missing[0]} is empty. Set it from a secret, for example ${missing[0] === 'access-key' ? 'secrets.ARMO_ACCESS_KEY' : 'secrets.ARMO_ACCOUNT_ID'}. Nothing is reported.`);
    gh.saveState('launch', 'no-credential', env);
    outcome(env, 'not-protected', 'no-credential');
    return { launch: 'no-credential' };
  }
  if (!report.apiHostAllowed(apiUrl)) {
    gh.warning(`ARMO protection is off for this job: the input api-url ("${report.apiHostPort(apiUrl) || apiUrl}") is not an ARMO API host, for example api.armosec.io or api.us.armosec.io. Nothing is sent.`);
    gh.saveState('launch', 'api-url-not-allowed', env);
    outcome(env, 'not-protected', 'api-url-not-allowed');
    return { launch: 'api-url-not-allowed' };
  }

  // 2. The runner: start, or skip with a reason.
  let skip; // { reason, detail, outcome?, summary?, unsupported? }
  const socket = d.dockerSocket();
  const jobInContainer = d.inContainer();
  const onKubernetes = cluster.isKubernetesRunner(env, (d.facts && d.facts.platform) || process.platform);
  // A runner pod with its own Docker daemon (ARC dind mode): the sensor runs in the pod.
  let api = d.api;
  let podDaemon = false;
  if (enabled && env.RUNNER_ENVIRONMENT === 'self-hosted' && socket) {
    api = api || docker.connect(socket);
    podDaemon = await pod.isPodDaemon(api, { hostname: d.hostname(), runnerName: env.RUNNER_NAME, inJobContainer: !onKubernetes }, Math.min(3000, left()));
  }
  if (!enabled) {
    skip = { reason: 'skipped-disabled', detail: 'the workflow turned it off (enabled: false)' };
  } else if (onKubernetes || podDaemon) {
    // The node-agent already reports this pod: a second sensor would report everything twice.
    const found = await cluster.findNodeAgent(d.clusterDns);
    const c = cluster.describe(found, podDaemon);
    if (found === true || !podDaemon || !allowSelfHosted) {
      skip = { reason: 'skipped-unsupported', detail: c.detail, outcome: c.reason, summary: c.summary };
      // No Docker in the pod: only the node-agent can protect this job, with any input. A pod with Docker is not in Kubernetes mode.
      if (found === false && !socket && !env.DOCKER_HOST) skip.unsupported = 'arc-kubernetes-no-agent';
    // allow-self-hosted asks for the sensor: a gap is worse than a second incident.
    } else if (found === undefined) gh.notice('ARMO: the step could not check if the ARMO node-agent is installed in the cluster, so it starts the sensor in this pod. If the node-agent is installed, an attack can show two incidents. In that case, remove allow-self-hosted.');
  } else {
    const det = identity.detectRunner(env, d.facts, allowSelfHosted);
    if (!det.supported) {
      skip = { reason: 'skipped-unsupported', detail: det.detail };
    } else if (jobInContainer && !socket) {
      skip = {
        reason: 'skipped-unsupported',
        detail: 'the job runs in a container without the Docker socket (for example ubuntu-slim). Move the job to a standard GitHub-hosted runner, for example ubuntu-24.04',
      };
    }
  }

  // 3. The package: start the download now, in parallel with the rest.
  const arch = identity.normaliseArch(env.RUNNER_ARCH, process.arch);
  const versions = d.versions || pkgmod.readVersions(VERSIONS_FILE);
  const pkg = skip ? undefined : pkgmod.packageFor(arch, versions, gh.getInput('sensor-package', env), gh.getInput('sensor-package-sha256', env));
  const stopDownload = new AbortController();
  const download = pkg ? pkgmod.fetchAndUnpack(pkg, path.join(workDir, 'pkg'), d.fetchImpl, left(), stopDownload.signal) : undefined;

  // Seconds from the step start at each phase, for the start-up measurement.
  const phases = {};
  const mark = (name) => {
    phases[name] = ((d.now() - startedMs) / 1000).toFixed(1);
  };

  // 4. "Start attempted": sent now, in parallel with the host preparation;
  // its answer is awaited before the sensor starts (a rejected credential
  // stops the start). Also sent when the sensor is skipped.
  const sendLaunch = async () => {
    let receiverUrl;
    try {
      receiverUrl = await report.discoverReceiver(apiUrl, d.fetchImpl, Math.min(DISCOVERY_TIMEOUT_MS, left()));
      gh.saveState('receiver-url', receiverUrl, env);
    } catch (err) {
      gh.warning(`Cannot find the ARMO report receiver (${report.errorCode(err)}). ARMO will show this job as not reported.`);
    }
    if (!receiverUrl) return { credentialRejected: false };
    const msg = report.envelope({
      actionVersion: action.version,
      stepStartedAt,
      node: ctx.nodeName(),
      now: ctx.nowIso(),
      entry: report.launchEntry({ reason: skip ? skip.reason : 'starting', unsupported: skip && skip.unsupported, unitId, launchedAt: stepStartedAt, action, ci }),
    });
    const res = await report.send({ receiverUrl, customerGuid, accessKey, message: msg, fetchImpl: d.fetchImpl, timeLimitMs: Math.min(report.TOTAL_TIME_LIMIT_MS, left()) });
    if (res.ok) {
      gh.info(`ARMO: start attempted, reported (HTTP ${res.status}).`);
    } else if (res.stop) {
      gh.warning(`ARMO rejected the credential (HTTP ${res.status}). Check the secrets behind account-id and access-key. The sensor does not start and nothing more is reported.`);
      gh.saveState('credential-rejected', 'true', env);
      return { credentialRejected: true };
    } else {
      gh.warning(`ARMO: the start-attempted report failed (${res.error}). The sensor still starts.`);
    }
    return { credentialRejected: false };
  };
  const launching = sendLaunch().catch(() => ({ credentialRejected: false }));

  if (skip) {
    await launching;
    gh.saveState('launch', skip.reason, env);
    outcome(env, 'skipped', skip.outcome);
    if (skip.summary) gh.addSummary(`### ARMO protection\n\n${skip.summary}\n`, env);
    if (skip.outcome === 'node-agent') gh.notice(`ARMO: ${skip.detail}.`);
    else if (skip.reason === 'skipped-unsupported') gh.notice(`ARMO protection does not run on this runner: ${skip.detail}.`);
    else gh.info(`ARMO: ${skip.detail}.`);
    return { launch: skip.reason };
  }
  gh.saveState('launch', 'starting', env);

  let runner; // set in step 5; fail() discards its early-created launcher
  const fail = async (reason, detail) => {
    stopDownload.abort(); // an early end: do not keep downloading the package
    // Remove an early-created launcher before the step ends, so the delete can
    // never hit the post step's own launcher of the same name.
    if (runner && runner.discard) await runner.discard().catch(() => {});
    gh.saveState('sensor-reason', reason, env);
    outcome(env, 'not-protected', reason);
    gh.warning(`ARMO protection did not start (${reason}): ${detail}. The job continues without monitoring.`);
    gh.addSummary(`### ARMO protection\n\n:warning: Not monitored: the sensor did not start (\`${reason}\`). The job result is not changed.\n`, env);
    return { launch: 'starting', started: false, reason };
  };
  // A failure while the report is in flight: wait for its answer, so the
  // messages keep their order and a rejected credential is the reason.
  const failAfterReport = async (reason, detail) => {
    const l = await launching;
    if (l.credentialRejected) return fail('no-credential', 'ARMO rejected the credential');
    return fail(reason, detail);
  };
  if (!pkg) return failAfterReport('binary-download-failed', `no sensor package is pinned for ${arch} in this action release`);

  // 5. How to reach the host: sudo on a plain job, the launcher in a container: job.
  if (jobInContainer && !(podDaemon && onKubernetes)) {
    api = api || docker.connect(socket);
    let self;
    try {
      self = await host.inspectSelf(api, d.hostname(), workDir, Math.min(5000, left()));
    } catch (err) {
      self = { ok: false, detail: (err && err.code) || 'the Docker socket does not answer' };
    }
    if (!self.ok) return failAfterReport('docker-missing', self.detail);
    runner = podDaemon
      ? pod.podRunner(api, { hostDir: self.hostDir, workDir, arch, now: d.now })
      : host.launcherRunner(api, { image: self.image, hostDir: self.hostDir, workDir, arch, now: d.now });
    // The host path is not saved: the runner rewrites host paths in the state
    // of a container: job. The post step asks Docker again.
    gh.saveState('delivery', runner.kind, env);
  } else if (podDaemon) {
    // The runner container and the dind container share the work folder, at the same path.
    runner = pod.podRunner(api, { hostDir: workDir, workDir, arch, now: d.now });
    gh.saveState('delivery', 'pod', env);
  } else {
    runner = host.sudoRunner(d.exec);
    const ok = runner.available(left());
    if (!ok.ok) return failAfterReport('unknown', ok.detail);
    gh.saveState('delivery', 'sudo', env);
  }
  const hostDir = runner.hostDir || workDir;
  // The launcher container is created now, while the package downloads.
  if (runner.prepare) runner.prepare(path.join(workDir, 'start.sh'), left());
  mark('host-access');

  // 6. The agent's whole environment, as a
  // root-only file. Nothing is inherited from the job.
  const agentEnv = {
    ARMO_RUNNER_MODE: 'github-hosted',
    ARMO_UNIT_ID: unitId,
    ARMO_CI: JSON.stringify(ci),
    ARMO_DELIVERY_MODE: 'binary',
    ARMO_SENSOR_REF: pkg.sha256 ? `sha256:${pkg.sha256}` : undefined,
    ARMO_ACTION_STARTED_AT: stepStartedAt,
    ARMO_KEY_FILE: host.KEY_FILE,
    // A safety limit only: the agent reports ready when its first process
    // scan is done (stream 2 build 0.0.618-startup1).
    ARMO_STARTUP_GRACE: '5s',
    // Read by the host agent today.
    NODE_NAME: ctx.nodeName(),
    CUSTOMERGUID: customerGuid,
    API_URL: report.apiHostPort(apiUrl),
    CONFIG_DIR: '/etc/host-agent',
    QUEUE_DIR: '/var/lib/host-agent',
  };
  if (keyInEnv) {
    // Agent builds without runner mode read the key only from the
    // environment.
    agentEnv.X_API_KEY = accessKey;
  }
  if (runner.kind === 'pod') agentEnv.ARMO_POD_MNTNS = d.mountNamespace();
  host.writeWorkFiles(workDir, { env: agentEnv, accessKey, envText: runner.kind === 'pod' ? pod.shellEnv(agentEnv) : undefined });
  const startPath = path.join(workDir, 'start.sh');

  // 7. Wait for the "start attempted" answer: a rejected credential stops here.
  const launched = await launching;
  mark('reported');
  if (launched.credentialRejected) {
    fs.rmSync(path.join(workDir, 'key'), { force: true });
    fs.rmSync(path.join(workDir, 'agent.env'), { force: true });
    return fail('no-credential', 'ARMO rejected the credential');
  }

  // 8. Wait for the package, then start the unit on the host.
  const got = await download;
  if (!got.ok) {
    fs.rmSync(path.join(workDir, 'key'), { force: true });
    fs.rmSync(path.join(workDir, 'agent.env'), { force: true });
    return fail(got.reason, got.detail);
  }
  if (runner.kind === 'pod' && !d.hasPodMode(path.join(workDir, 'pkg', 'host-agent'))) {
    fs.rmSync(path.join(workDir, 'key'), { force: true });
    fs.rmSync(path.join(workDir, 'agent.env'), { force: true });
    return fail('unknown', 'this sensor version cannot run in a runner pod');
  }
  if (!pkg.sha256) gh.warning('The sensor package has no pinned checksum (test package).');
  gh.saveState('sensor-ref', agentEnv.ARMO_SENSOR_REF || `sha256:${got.sha256}`, env);
  mark('package');
  // The script holds the binary's own sha256, so root installs only the
  // bytes this step unpacked, even if the work folder changed since.
  host.writeScript(workDir, 'start.sh', runner.kind === 'pod' ? pod.podScript(hostDir, got.binSha) : host.startScript(hostDir, got.binSha, {
    refuseNode: runner.kind === 'launcher' && env.RUNNER_ENVIRONMENT === 'self-hosted',
    refuseHostAgent: env.RUNNER_ENVIRONMENT === 'self-hosted',
  }));
  const started = await runner.runScript(startPath, left());
  mark('unit');
  for (const a of started.attempts || []) gh.info(`ARMO: launcher ${host.describeAttempt(a)}.`);
  fs.rmSync(path.join(workDir, 'key'), { force: true });
  fs.rmSync(path.join(workDir, 'agent.env'), { force: true });
  if (!started.ok) {
    // start.sh: exit 3 = a package file failed its check; 4 = the work folder moved;
    // 5 = the host is a Kubernetes node; 6 = the ARMO host agent is installed there;
    // 7 = the runner pod has hostPID or shareProcessNamespace (src/pod.js);
    // 8 = the sensor of another job runs on this machine.
    if (started.code === 5) {
      gh.saveState('delivery', '', env); // nothing to stop: the post step leaves the node alone
      return fail('unknown', 'the Docker socket of this job belongs to a Kubernetes node, and the sensor must not run on the node. Install the ARMO node-agent in the cluster to monitor its runners');
    }
    if (started.code === 6) {
      gh.saveState('delivery', '', env); // nothing was started: the post step leaves the machine alone
      return fail('unknown', 'the ARMO host agent is already installed on this machine, and the sensor would replace its files. Remove the step from the jobs of this runner, or uninstall the host agent');
    }
    if (started.code === 7) {
      gh.saveState('delivery', '', env); // nothing was started: the post step has nothing to stop
      return fail('unknown', 'the runner pod uses hostPID or shareProcessNamespace, and the sensor cannot run in such a pod. Remove these settings from the pod template of the runner scale set, or install the ARMO node-agent in the cluster');
    }
    if (started.code === 8) {
      gh.saveState('delivery', '', env); // the sensor belongs to the other job: the post step leaves it alone
      return fail('unknown', 'another job runs on this machine now, and the sensor monitors that job. One machine can monitor one job at a time');
    }
    let reason = runner.kind === 'sudo' ? 'unknown' : 'docker-missing';
    if (started.code === 3) reason = 'binary-download-failed';
    else if (started.code === 4) reason = 'unknown';
    return fail(reason, `the host start failed: ${started.detail}`);
  }
  gh.saveState('unit-started', 'true', env);
  gh.info(`ARMO: sensor unit started (${runner.kind}); package ready after ${(got.ms / 1000).toFixed(1)} s.`);

  // 9. Ready and alive, inside the deadline.
  const ready = await host.waitReady(workDir, { deadlineAt }, d.fsx, d.now);
  if (ready.ready) {
    const at = new Date(d.now()).toISOString();
    gh.saveState('ready-at', at, env);
    gh.info(`ARMO: sensor ready after ${((d.now() - startedMs) / 1000).toFixed(1)} s from the step start.`);
    mark('ready');
    gh.info(`ARMO: timing, seconds from the step start: host access ${phases['host-access']}, report answer and host files ready ${phases.reported}, package ${phases.package}, unit started ${phases.unit}, ready ${phases.ready}; start script ms: ${host.readStartTimes(workDir, d.fsx) || 'n/a'}.`);
    if (ready.restarts > 0) gh.warning(`ARMO: the sensor restarted ${ready.restarts} time(s) during start-up.`);
    // The agent waits up to 5 s for the host rules; false means it gave up
    // and runs with the rules it has (it keeps fetching them).
    const rulesLate = ready.status && ready.status.rulesLoaded === false;
    if (rulesLate) gh.warning('ARMO: the sensor started before its detection rules arrived. Detection may be incomplete for the first seconds of the job.');
    // The agent's self-test result. A missing signal is a gap in the
    // protection: never report it as "protected".
    const missing = missingSignals(ready.status);
    if (missing.length > 0) {
      const list = missing.join(', ');
      gh.warning(`ARMO: the sensor runs, but these signals do not work: ${list}. Attacks seen only through them are not detected in this job.`);
      gh.addSummary(`### ARMO protection\n\n:warning: Partially monitored from ${at}: the ${list} signal${missing.length > 1 ? 's do' : ' does'} not work.${rulesLate ? ' The detection rules arrived late: detection may be incomplete for the first seconds.' : ''}\n`, env);
      outcome(env, 'partially-protected', 'signals-missing');
      gh.setOutput('missing-signals', list, env);
      return { launch: 'starting', started: true, ready: true };
    }
    gh.addSummary(`### ARMO protection\n\nMonitored from ${at}.${rulesLate ? ' The detection rules arrived late: detection may be incomplete for the first seconds.' : ''}\n`, env);
    outcome(env, 'protected');
    return { launch: 'starting', started: true, ready: true };
  }
  if (ready.reason === 'start-timeout') {
    gh.saveState('sensor-reason', 'start-timeout', env);
    gh.warning(`The ARMO sensor is not ready after ${timeoutSec} s. The job continues; steps before it is ready are not monitored.`);
    outcome(env, 'not-protected', 'start-timeout');
    return { launch: 'starting', started: true, ready: false };
  }
  gh.saveState('sensor-reason', ready.reason, env);
  outcome(env, 'not-protected', ready.reason);
  const code = ready.exitCode === undefined ? '' : ` (exit status ${ready.exitCode})`;
  gh.warning(`The ARMO sensor stopped during start-up${code} (${ready.reason}). The job continues without monitoring.`);
  gh.addSummary(`### ARMO protection\n\n:warning: Not monitored: the sensor stopped during start-up (\`${ready.reason}\`). The job result is not changed.\n`, env);
  return { launch: 'starting', started: false, reason: ready.reason };
}

module.exports = { runMain, startTimeout, workDirOf, missingSignals };

if (require.main === module) {
  // Watchdog: the step never outlives its deadline by more than 5 s.
  const sec = startTimeout(gh.getInput('start-timeout'));
  setTimeout(() => {
    process.stdout.write('::warning title=ARMO protection::The ARMO protection step reached its time limit. The job continues.\n');
    try {
      outcome(process.env, 'not-protected', 'start-timeout');
      gh.saveState('sensor-reason', 'start-timeout');
    } catch (err) {
      // fail open
    }
    process.exit(0);
  }, (sec + 5) * 1000).unref();
  runMain()
    .catch((err) => {
      gh.warning(`The ARMO protection step failed open: ${err && err.message}. The job continues.`);
    })
    .finally(() => {
      process.exitCode = 0;
    });
}
