'use strict';
// Main step: detect the runner, send "start attempted" (launch), start the
// sensor. Fail open: every path ends with exit code 0 and, on a problem, a
// warning. The job never fails because of this step.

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
const ctx = require('./context');

const DISCOVERY_TIMEOUT_MS = 5000;

// Returns the path of the Docker socket, or '' when there is none.
function dockerSocket() {
  for (const p of ['/var/run/docker.sock', '/run/docker.sock']) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

// 1 to 300 seconds. A typo must not hold the first step for an hour.
function startTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || value === '') return 60;
  return Math.min(300, Math.max(1, n));
}

function inContainer() {
  return fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
}

// deps lets the tests replace the outside world.
async function runMain(deps) {
  const d = Object.assign(
    {
      env: process.env,
      fetchImpl: globalThis.fetch,
      run: undefined,
      facts: undefined,
      dockerSocket,
      inContainer,
      randomHex: undefined,
    },
    deps || {},
  );
  const env = d.env;
  const stepStartedAt = ctx.nowIso();
  const customerGuid = gh.getInput('account-id', env);
  const accessKey = gh.getInput('access-key', env);
  gh.setSecret(customerGuid);
  gh.setSecret(accessKey);

  const apiUrl = gh.getInput('api-url', env) || 'api.armosec.io';
  const enabled = gh.getBooleanInput('enabled', true, env);
  const waitForReady = gh.getBooleanInput('wait-for-ready', true, env);
  const startTimeoutSec = startTimeout(gh.getInput('start-timeout-seconds', env));
  const image = gh.getInput('sensor-image', env);
  const archive = gh.getInput('sensor-image-archive', env);
  const ci = identity.readCiIdentity(env, gh.getInput('check-run-id', env));
  const unitId = identity.makeUnitId(ci, d.randomHex);
  const action = ctx.actionInfo(env);

  gh.saveState('unit-id', unitId, env);
  gh.saveState('step-started-at', stepStartedAt, env);
  gh.setOutput('unit-id', unitId, env);

  // 1. Decide: start, or skip with a reason.
  let skip; // { reason, detail }
  if (!enabled) {
    skip = { reason: 'skipped-disabled', detail: 'the workflow turned the sensor off (enabled: false)' };
  } else {
    const det = identity.detectRunner(env, d.facts);
    if (!det.supported) {
      skip = { reason: 'skipped-unsupported', detail: det.detail };
    } else if (!d.dockerSocket() && d.inContainer()) {
      // ubuntu-slim: the job runs in a container with no Docker socket.
      skip = { reason: 'skipped-unsupported', detail: 'the job runs in a container with no Docker socket (for example ubuntu-slim)' };
    }
  }

  // 2. The credential. A fork pull request gets no secret: send nothing.
  const haveCredential = Boolean(customerGuid && accessKey);
  let receiverUrl;
  if (haveCredential) {
    try {
      receiverUrl = await report.discoverReceiver(apiUrl, d.fetchImpl, DISCOVERY_TIMEOUT_MS);
      gh.saveState('receiver-url', receiverUrl, env);
    } catch (err) {
      gh.warning(`Cannot find the ARMO report receiver (${report.errorCode(err)}). ARMO will show this job as not reported.`);
    }
  } else {
    gh.notice('No ARMO credential (account-id and access-key). A pull request from a fork gets no secrets. The sensor does not run and nothing is reported.');
    gh.saveState('sensor-reason', 'no-credential', env);
  }

  // 3. "Start attempted": before the sensor starts, also when it is skipped.
  let credentialRejected = false;
  if (receiverUrl) {
    const msg = report.envelope({
      actionVersion: action.version,
      stepStartedAt,
      node: ctx.nodeName(),
      now: ctx.nowIso(),
      entry: report.launchEntry({
        reason: skip ? skip.reason : 'starting',
        unitId,
        launchedAt: stepStartedAt,
        action,
        ci,
      }),
    });
    const res = await report.send({ receiverUrl, customerGuid, accessKey, message: msg, fetchImpl: d.fetchImpl });
    if (res.ok) {
      gh.info(`ARMO: start attempted, reported (HTTP ${res.status}).`);
    } else if (res.stop) {
      gh.warning(`ARMO rejected the credential (HTTP ${res.status}). Check the account-id and access-key secrets. Nothing more is reported for this job.`);
      gh.saveState('credential-rejected', 'true', env);
      credentialRejected = true;
    } else {
      gh.warning(`ARMO: the start-attempted report failed (${res.error}). The sensor still starts.`);
    }
  }

  if (skip) {
    gh.saveState('launch', skip.reason, env);
    gh.setOutput('sensor-state', 'not-launched', env);
    if (skip.reason === 'skipped-unsupported') {
      gh.notice(`The sensor does not run on this runner: ${skip.detail}.`);
    } else {
      gh.info(`ARMO: ${skip.detail}.`);
    }
    return { launch: skip.reason };
  }
  if (credentialRejected) {
    // An agent with a rejected key cannot report. Do not start it.
    gh.saveState('launch', 'starting', env);
    gh.saveState('sensor-reason', 'no-credential', env);
    gh.setOutput('sensor-state', 'never-started', env);
    return { launch: 'starting', started: false, reason: 'no-credential' };
  }
  if (!haveCredential) {
    gh.saveState('launch', 'no-credential', env);
    gh.setOutput('sensor-state', 'not-launched', env);
    return { launch: 'no-credential' };
  }
  gh.saveState('launch', 'starting', env);

  // 4. Start the sensor: the image through the Docker socket.
  const fail = (reason, detail) => {
    gh.saveState('sensor-reason', reason, env);
    gh.setOutput('sensor-state', 'never-started', env);
    gh.warning(`The ARMO sensor did not start (${reason}): ${detail}. The job continues without monitoring.`);
    return { launch: 'starting', started: false, reason };
  };

  if (!image && !archive) {
    return fail('image-pull-failed', 'no sensor image is set (input sensor-image)');
  }
  const docker = sensor.dockerAvailable(d.run);
  if (!docker.ok) {
    // The sudo binary fallback (plan section 19) waits for a binary package
    // of the sensor artifact.
    return fail('docker-missing', docker.detail);
  }
  gh.saveState('delivery-mode', 'image', env);

  const prepared = sensor.prepareImage({ image, archive, timeoutMs: 180000 }, d.run);
  if (!prepared.ok) return fail(prepared.reason, prepared.detail);
  gh.saveState('sensor-ref', prepared.sensorRef || '', env);
  if (!archive && !image.includes('@sha256:')) {
    gh.warning('sensor-image is not pinned by digest. Pin it as <image>@sha256:<digest>.');
  }

  const containerEnv = {
    NODE_NAME: ctx.nodeName(),
    CUSTOMERGUID: customerGuid,
    X_API_KEY: accessKey,
    API_URL: ctx.apiHost(apiUrl),
    // Runner mode inputs (stream 2 reads them; an older agent ignores them).
    ARMO_RUNNER_MODE: 'github-hosted',
    ARMO_UNIT_ID: unitId,
    ARMO_DELIVERY_MODE: 'image',
    ARMO_SENSOR_REF: prepared.sensorRef,
    ARMO_ACTION_VERSION: action.version,
    ARMO_CHECK_RUN_ID: ci.github.checkRunId,
  };
  for (const name of [
    'GITHUB_REPOSITORY_ID', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'RUNNER_NAME', 'GITHUB_JOB',
    'GITHUB_REPOSITORY', 'GITHUB_WORKFLOW_REF', 'GITHUB_EVENT_NAME', 'GITHUB_REF', 'GITHUB_SHA',
    'GITHUB_ACTOR_ID', 'RUNNER_ENVIRONMENT', 'RUNNER_ARCH', 'ImageOS', 'ImageVersion',
  ]) {
    containerEnv[name] = env[name];
  }
  const started = sensor.startContainer(prepared.image, containerEnv, d.run, d.dockerSocket());
  if (!started.ok) return fail(started.reason, started.detail);
  gh.info(`ARMO: sensor container ${started.containerId} started.`);

  if (!waitForReady) {
    gh.setOutput('sensor-state', 'running', env);
    return { launch: 'starting', started: true, ready: false };
  }
  const ready = await sensor.waitReady({ timeoutMs: startTimeoutSec * 1000 }, d.run);
  if (ready.ready) {
    gh.info(`ARMO: sensor ready after ${(ready.waitedMs / 1000).toFixed(1)} s.`);
    gh.setOutput('sensor-state', 'running', env);
    return { launch: 'starting', started: true, ready: true };
  }
  if (ready.reason === 'start-timeout') {
    gh.warning(`The ARMO sensor is not ready after ${startTimeoutSec} s. It keeps starting; steps before it is ready are not monitored.`);
    gh.setOutput('sensor-state', 'running', env);
    return { launch: 'starting', started: true, ready: false };
  }
  gh.saveState('sensor-reason', 'sensor-exited', env);
  gh.setOutput('sensor-state', 'exited', env);
  const code = ready.exitCode === undefined ? '' : ` (exit code ${ready.exitCode})`;
  gh.warning(`The ARMO sensor exited during start-up${code}. The job continues without monitoring.`);
  return { launch: 'starting', started: false, reason: 'sensor-exited' };
}

module.exports = { runMain, startTimeout };

if (require.main === module) {
  runMain()
    .catch((err) => {
      gh.warning(`The ARMO sensor step failed open: ${err && err.message}. The job continues.`);
    })
    .finally(() => {
      process.exitCode = 0;
    });
}
