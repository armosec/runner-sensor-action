'use strict';
// Main step: check, send "start attempted" (launch), start the sensor, wait
// until it is ready (action design, section 1). Fail open: one deadline for
// the whole step, a watchdog, and exit code 0 on every path.

// Installed before any require, so a load error or a stray exception also
// ends with exit code 0.
if (require.main === module) {
  const failOpen = (err) => {
    const why = String((err && err.message) || err).replace(/[\r\n%]+/g, ' ').slice(0, 300);
    process.stdout.write(`::warning title=ARMO sensor::The ARMO sensor step failed open: ${why}. The job continues.\n`);
    process.exitCode = 0;
  };
  process.on('uncaughtException', failOpen);
  process.on('unhandledRejection', failOpen);
}

const fs = require('node:fs');
const gh = require('./gh');
const identity = require('./identity');
const report = require('./report');
const sensor = require('./sensor');
const docker = require('./docker');
const ctx = require('./context');

const DISCOVERY_TIMEOUT_MS = 5000;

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

// 5 to 300 seconds for the whole main step (design D6, default 45).
function startTimeout(value) {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n)) return 45;
  return Math.min(300, Math.max(5, n));
}

function outcome(env, status, reason) {
  gh.setOutput('status', status, env);
  if (reason) gh.setOutput('reason', reason, env);
}

// deps lets the tests replace the outside world.
async function runMain(deps) {
  const d = Object.assign(
    {
      env: process.env,
      fetchImpl: globalThis.fetch,
      api: undefined, // Docker Engine API; built from the socket when absent
      facts: undefined,
      dockerSocket,
      inContainer,
      randomHex: undefined,
      now: Date.now,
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
  const delivery = (gh.getInput('delivery', env) || 'auto').toLowerCase();
  const timeoutSec = startTimeout(gh.getInput('start-timeout', env));
  const deadlineAt = startedMs + timeoutSec * 1000;
  const left = () => Math.max(1000, deadlineAt - d.now());
  const image = gh.getInput('sensor-image', env);
  const archive = gh.getInput('sensor-image-archive', env);
  const keyInEnv = gh.getBooleanInput('key-in-env', false, env);
  const ci = identity.readCiIdentity(env, gh.getInput('check-run-id', env));
  const unitId = identity.makeUnitId(ci, d.randomHex);
  const action = ctx.actionInfo(env);

  gh.saveState('unit-id', unitId, env);
  gh.saveState('step-started-at', stepStartedAt, env);
  gh.setOutput('unit-id', unitId, env);

  // 1. Check: start, or skip with a reason (design section 4).
  let skip; // { reason, detail }
  const socket = d.dockerSocket();
  if (!enabled) {
    skip = { reason: 'skipped-disabled', detail: 'the workflow turned the sensor off (enabled: false)' };
  } else {
    const det = identity.detectRunner(env, d.facts);
    if (!det.supported) {
      skip = { reason: 'skipped-unsupported', detail: det.detail };
    } else if (!socket && d.inContainer()) {
      skip = {
        reason: 'skipped-unsupported',
        detail: 'the job runs in a container with no Docker socket (for example ubuntu-slim). Move the job to a standard GitHub-hosted runner, for example ubuntu-24.04',
      };
    }
  }

  // 2. The credential and the report host.
  const haveCredential = Boolean(customerGuid && accessKey);
  if (!haveCredential) {
    gh.notice('No ARMO credential (account-id and access-key). A pull request from a fork gets no secrets. The sensor does not run and nothing is reported.');
    gh.saveState('launch', 'no-credential', env);
    outcome(env, 'not-protected', 'no-credential');
    return { launch: 'no-credential' };
  }
  if (!report.apiHostAllowed(apiUrl)) {
    gh.warning('api-url is not an ARMO API host. Nothing is sent and the sensor does not run.');
    gh.saveState('launch', 'api-url-not-allowed', env);
    outcome(env, 'not-protected', 'unknown');
    return { launch: 'api-url-not-allowed' };
  }
  let receiverUrl;
  try {
    receiverUrl = await report.discoverReceiver(apiUrl, d.fetchImpl, Math.min(DISCOVERY_TIMEOUT_MS, left()));
    gh.saveState('receiver-url', receiverUrl, env);
  } catch (err) {
    gh.warning(`Cannot find the ARMO report receiver (${report.errorCode(err)}). ARMO will show this job as not reported.`);
  }

  // 3. "Start attempted": before the sensor starts, also when it is skipped.
  let credentialRejected = false;
  if (receiverUrl) {
    const msg = report.envelope({
      actionVersion: action.version,
      stepStartedAt,
      node: ctx.nodeName(),
      now: ctx.nowIso(),
      entry: report.launchEntry({ reason: skip ? skip.reason : 'starting', unitId, launchedAt: stepStartedAt, action, ci }),
    });
    const res = await report.send({ receiverUrl, customerGuid, accessKey, message: msg, fetchImpl: d.fetchImpl, timeLimitMs: Math.min(report.TOTAL_TIME_LIMIT_MS, left()) });
    if (res.ok) {
      gh.info(`ARMO: start attempted, reported (HTTP ${res.status}).`);
    } else if (res.stop) {
      gh.warning(`ARMO rejected the credential (HTTP ${res.status}). Check the account-id and access-key secrets. The sensor does not start and nothing more is reported.`);
      gh.saveState('credential-rejected', 'true', env);
      credentialRejected = true;
    } else {
      gh.warning(`ARMO: the start-attempted report failed (${res.error}). The sensor still starts.`);
    }
  }

  if (skip) {
    gh.saveState('launch', skip.reason, env);
    outcome(env, 'skipped');
    if (skip.reason === 'skipped-unsupported') gh.notice(`The sensor does not run on this runner: ${skip.detail}.`);
    else gh.info(`ARMO: ${skip.detail}.`);
    return { launch: skip.reason };
  }
  gh.saveState('launch', 'starting', env);

  const fail = (reason, detail) => {
    gh.saveState('sensor-reason', reason, env);
    outcome(env, 'not-protected', reason);
    gh.warning(`The ARMO sensor did not start (${reason}): ${detail}. The job continues without monitoring.`);
    gh.addSummary(`### ARMO sensor\n\n:warning: Not protected: the sensor did not start (\`${reason}\`). The job result is not changed.\n`, env);
    return { launch: 'starting', started: false, reason };
  };
  if (credentialRejected) return fail('no-credential', 'ARMO rejected the credential');

  // 4. Start: the image through the Docker Engine API (design section 3).
  // The sudo binary needs a binary package of the sensor artifact; not published yet.
  if (delivery === 'binary') return fail('binary-download-failed', 'the binary delivery is not available yet');
  if (!socket) return fail('docker-missing', 'no Docker socket, and the binary delivery is not available yet');
  const api = d.api || docker.connect(socket);
  const pinged = await sensor.ping(api, Math.min(5000, left()));
  if (!pinged.ok) return fail('docker-missing', pinged.detail);
  gh.saveState('delivery-mode', 'image', env);

  const prepared = await sensor.prepareImage(api, { image, archive, timeoutMs: left() });
  if (!prepared.ok) return fail(prepared.reason, prepared.detail);
  gh.saveState('sensor-ref', prepared.sensorRef || '', env);
  if (prepared.noId) gh.warning('ARMO: the sensor image ID could not be read. The report has no sensor reference.');
  if (!archive && !image.includes('@sha256:')) {
    gh.warning('sensor-image is not pinned by digest. Pin it as <image>@sha256:<digest>.');
  }

  // The agent's whole environment (design D8 and section 6). Nothing is
  // inherited from the job.
  const agentEnv = {
    ARMO_RUNNER_MODE: 'github-hosted',
    ARMO_UNIT_ID: unitId,
    ARMO_CI: JSON.stringify(ci),
    ARMO_DELIVERY_MODE: 'image',
    ARMO_SENSOR_REF: prepared.sensorRef,
    ARMO_ACTION_STARTED_AT: stepStartedAt,
    ARMO_KEY_FILE: sensor.KEY_FILE,
    ARMO_STARTUP_GRACE: '2s',
    // Read by the host agent today.
    NODE_NAME: ctx.nodeName(),
    CUSTOMERGUID: customerGuid,
    API_URL: report.apiHostPort(apiUrl),
  };
  if (keyInEnv) {
    // Test builds of the agent without runner mode read the key only from
    // the environment. Never use it with a real key outside tests.
    agentEnv.X_API_KEY = accessKey;
  }
  const started = await sensor.startContainer(api, { image: prepared.image, env: agentEnv, accessKey, timeoutMs: left() });
  if (!started.ok) return fail(started.reason, started.detail);
  gh.info(`ARMO: sensor container ${started.containerId} started.`);

  // 5. Wait for ready, inside the deadline.
  const ready = await sensor.waitReady(api, { deadlineAt }, d.now);
  if (ready.ready) {
    const at = new Date(d.now()).toISOString();
    gh.saveState('ready-at', at, env);
    gh.info(`ARMO: sensor ready after ${(ready.waitedMs / 1000).toFixed(1)} s.`);
    gh.addSummary(`### ARMO sensor\n\nProtected from ${at}.\n`, env);
    outcome(env, 'protected');
    return { launch: 'starting', started: true, ready: true };
  }
  if (ready.reason === 'start-timeout') {
    // The design reports a start that missed the deadline as start-timeout;
    // the agent keeps starting and the post step reads its real state.
    gh.saveState('sensor-reason', 'start-timeout', env);
    gh.warning(`The ARMO sensor is not ready after ${timeoutSec} s. The job continues; steps before it is ready are not monitored.`);
    outcome(env, 'not-protected', 'start-timeout');
    return { launch: 'starting', started: true, ready: false };
  }
  const reason = ready.reason === 'sensor-exited' ? 'sensor-exited' : ready.reason;
  gh.saveState('sensor-reason', reason, env);
  outcome(env, 'not-protected', reason);
  const code = ready.exitCode === undefined ? '' : ` (exit code ${ready.exitCode})`;
  gh.warning(`The ARMO sensor stopped during start-up${code} (${reason}). The job continues without monitoring.`);
  gh.addSummary(`### ARMO sensor\n\n:warning: Not protected: the sensor stopped during start-up (\`${reason}\`). The job result is not changed.\n`, env);
  return { launch: 'starting', started: false, reason };
}

module.exports = { runMain, startTimeout };

if (require.main === module) {
  // Watchdog (design D6): the step never outlives its deadline by more than 5 s.
  const sec = startTimeout(gh.getInput('start-timeout'));
  setTimeout(() => {
    process.stdout.write('::warning title=ARMO sensor::The ARMO sensor step reached its time limit. The job continues.\n');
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
      gh.warning(`The ARMO sensor step failed open: ${err && err.message}. The job continues.`);
    })
    .finally(() => {
      process.exitCode = 0;
    });
}
