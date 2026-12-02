'use strict';
// Post step (action design, section 1, steps 6 to 9): read the agent's state,
// send the job-end signal and wait for the last flush, delete the key file,
// send the job end report, warn in the job summary. Fail open, 20 s at most.

// Installed before any require, so a load error or a stray exception also
// ends with exit code 0.
if (require.main === module) {
  const failOpen = (err) => {
    const why = String((err && err.message) || err).replace(/[\r\n%]+/g, ' ').slice(0, 300);
    process.stdout.write(`::warning title=ARMO sensor::The ARMO job end report failed open: ${why}.\n`);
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
const binary = require('./binary');
const docker = require('./docker');
const ctx = require('./context');

const FLUSH_WAIT_MS = 5000; // design D7: wait up to 5 s for the last flush
const POST_LIMIT_MS = 20000; // design D6: stop 5 s, send 10 s, margin 5 s
const POST_DEADLINE_MS = 16000; // the step's own work; the watchdog is the backstop

function dockerSocket() {
  for (const p of ['/var/run/docker.sock', '/run/docker.sock']) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

// From what the post step finds to the report's sensor block (design section 7).
// found: { exists, running, exitCode, status, wasReady }
function sensorState(launch, savedReason, found) {
  if (launch !== 'starting') return { state: 'not-launched' };
  if (found.timedOut) {
    // Docker did not answer: the agent's state is unknown. Never call it a crash.
    return found.wasReady ? { state: 'exited', reason: 'unknown' } : { state: 'never-started', reason: savedReason || 'unknown' };
  }
  if (!found.exists) return { state: 'never-started', reason: savedReason || 'unknown' };
  const st = found.status || {};
  if (found.running && (st.state === 'ready' || found.wasReady)) {
    return { state: 'running', lastStatusAt: st.updatedAt || ctx.nowIso() };
  }
  if (st.state === 'error' && st.error === 'probes-failed') {
    return found.wasReady || st.readyAt
      ? { state: 'exited', exitCode: found.exitCode, reason: 'probes-failed' }
      : { state: 'never-started', reason: 'probes-failed' };
  }
  if (!found.running && (found.wasReady || st.readyAt)) {
    return { state: 'exited', exitCode: found.exitCode, reason: 'sensor-exited' };
  }
  return { state: 'never-started', reason: savedReason || 'unknown' };
}

function summaryFor(s) {
  if (s.state === 'running' || s.state === 'not-launched') return undefined;
  if (s.state === 'never-started') {
    return `### ARMO sensor\n\n:warning: The sensor did not start (\`${s.reason}\`). This job was not monitored. The job result is not changed.\n`;
  }
  const code = s.exitCode === undefined ? '' : ` (exit code ${s.exitCode})`;
  return `### ARMO sensor\n\n:warning: The sensor stopped before the job ended${code} (\`${s.reason}\`). Monitoring stopped early. The job result is not changed.\n`;
}

async function runPost(deps) {
  const d = Object.assign({ env: process.env, fetchImpl: globalThis.fetch, api: undefined, dockerSocket, now: Date.now }, deps || {});
  const env = d.env;
  // One deadline for the post step, inside the 20 s watchdog.
  const deadlineAt = d.now() + POST_DEADLINE_MS;
  const left = () => Math.max(500, deadlineAt - d.now());
  const unitId = gh.getState('unit-id', env);
  if (!unitId) return { sent: false, why: 'no unit' };
  const launch = gh.getState('launch', env);

  let s = { state: 'not-launched' };
  if (launch === 'starting' && gh.getState('delivery-mode', env) === 'binary') {
    const pid = binary.readPid(d.fsx);
    const status = pid ? binary.readStatus(d.fsx) : undefined;
    const found = {
      exists: Boolean(pid),
      running: binary.alive(pid, d.fsx),
      status: status && !status.absent ? status : undefined,
      wasReady: Boolean(gh.getState('ready-at', env)),
    };
    s = sensorState(launch, gh.getState('sensor-reason', env), found);
    if (found.running) {
      const end = await binary.jobEnd(pid, Math.min(FLUSH_WAIT_MS, left()), d.exec, d.fsx);
      if (!end.signalled) gh.warning(`ARMO: the job-end signal failed (${end.detail}). The last events can be lost.`);
      else if (end.exited) gh.info(`ARMO: sensor sent its last events and exited (${(end.waitedMs / 1000).toFixed(1)} s).`);
      else gh.warning('ARMO: the sensor did not exit within 5 s of the job-end signal. The last events can be lost.');
    }
    if (!binary.cleanup(d.exec).key) gh.warning('ARMO: the key file could not be deleted.');
  } else if (launch === 'starting') {
    const socket = d.dockerSocket();
    const api = d.api || (socket ? docker.connect(socket) : undefined);
    let found = { exists: false };
    if (api) {
      const inspected = await sensor.inspectContainer(api, Math.min(3000, left()));
      const status = inspected.exists ? await sensor.readStatus(api, Math.min(2000, left())) : undefined;
      found = Object.assign({}, inspected, {
        status: status && !status.absent ? status : undefined,
        wasReady: Boolean(gh.getState('ready-at', env)),
      });
    }
    s = sensorState(launch, gh.getState('sensor-reason', env), found);

    if (api && found.exists !== false) {
      if (found.running) {
        // Job end (design D7): SIGUSR1 = flush and exit with unit-ended.
        const end = await sensor.jobEnd(api, Math.min(FLUSH_WAIT_MS, left()));
        if (!end.signalled) gh.warning(`ARMO: the job-end signal failed (${end.detail}). The last events can be lost.`);
        else if (end.exited) gh.info(`ARMO: sensor sent its last events and exited (${(end.waitedMs / 1000).toFixed(1)} s).`);
        else gh.warning('ARMO: the sensor did not exit within 5 s of the job-end signal. The last events can be lost.');
      }
      // Delete the container and the key file (design D8).
      const cleaned = await sensor.cleanup(api, Math.min(2000, left()));
      // Warn only when the main step got as far as creating the container.
      if (!cleaned.key && gh.getState('container-created', env) === 'true') gh.warning('ARMO: the key file could not be deleted.');
    }
  }

  const text = summaryFor(s);
  if (text) {
    gh.addSummary(text, env);
    gh.warning(text.replace(/^### ARMO sensor\n\n:warning: /, '').trim());
  }

  const customerGuid = gh.getInput('account-id', env);
  const accessKey = gh.getInput('access-key', env);
  const receiverUrl = gh.getState('receiver-url', env);
  if (!customerGuid || !accessKey || !receiverUrl || gh.getState('credential-rejected', env) === 'true') {
    return { sent: false, why: 'not reportable', sensor: s };
  }
  const ci = identity.keyOnly(identity.readCiIdentity(env, gh.getInput('check-run-id', env)));
  const action = ctx.actionInfo(env);
  const msg = report.envelope({
    actionVersion: action.version,
    stepStartedAt: gh.getState('step-started-at', env) || ctx.nowIso(),
    node: ctx.nodeName(),
    now: ctx.nowIso(),
    entry: report.reportEntry({ unitId, reportedAt: ctx.nowIso(), action, sensor: s, ci }),
  });
  // The report keeps at least 3 s even when Docker was slow.
  const sendMs = Math.max(3000, Math.min(report.TOTAL_TIME_LIMIT_MS, deadlineAt - d.now()));
  const res = await report.send({ receiverUrl, customerGuid, accessKey, message: msg, fetchImpl: d.fetchImpl, timeLimitMs: sendMs });
  if (res.ok) gh.info(`ARMO: job end report sent (sensor ${s.state}).`);
  else gh.warning(`ARMO: the job end report failed (${res.error}).`);
  return { sent: res.ok, sensor: s };
}

module.exports = { runPost, sensorState, summaryFor };

if (require.main === module) {
  setTimeout(() => {
    process.stdout.write('::warning title=ARMO sensor::The ARMO job end report reached its time limit.\n');
    process.exit(0);
  }, POST_LIMIT_MS).unref();
  runPost()
    .catch((err) => {
      gh.warning(`The ARMO job end report failed open: ${err && err.message}.`);
    })
    .finally(() => {
      process.exitCode = 0;
    });
}
