'use strict';
// Post step: the "job end report" (contract section 16.4). It reads the
// sensor's state, sends one report entry and writes a warning into the job
// summary when the sensor did not run for the whole job. Fail open.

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

const gh = require('./gh');
const identity = require('./identity');
const report = require('./report');
const sensor = require('./sensor');
const ctx = require('./context');

// Returns { state, exitCode?, reason?, lastStatusAt? } for the report entry.
function sensorState(launch, savedReason, inspected) {
  if (launch !== 'starting') return { state: 'not-launched' };
  if (!inspected.exists) return { state: 'never-started', reason: savedReason || 'unknown' };
  if (inspected.running) return { state: 'running', lastStatusAt: ctx.nowIso() };
  return { state: 'exited', exitCode: inspected.exitCode, reason: 'sensor-exited' };
}

function summaryFor(s, launch) {
  if (s.state === 'running') return undefined;
  if (s.state === 'not-launched') {
    if (launch === 'no-credential') {
      return '### ARMO sensor\n\n:warning: The sensor did not run: no ARMO credential. A pull request from a fork gets no secrets.\n';
    }
    return undefined; // skipped on purpose: the main step wrote a notice
  }
  if (s.state === 'never-started') {
    return `### ARMO sensor\n\n:warning: The sensor did not start (\`${s.reason}\`). This job was not monitored. The job result is not changed.\n`;
  }
  const code = s.exitCode === undefined ? '' : ` (exit code ${s.exitCode})`;
  return `### ARMO sensor\n\n:warning: The sensor stopped before the job ended${code}. Monitoring stopped early. The job result is not changed.\n`;
}

// Seconds from an input, clamped, with a default.
function seconds(value, def, max) {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(0, n));
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runPost(deps) {
  const d = Object.assign({ env: process.env, fetchImpl: globalThis.fetch, run: undefined, sleep: defaultSleep }, deps || {});
  const env = d.env;
  const unitId = gh.getState('unit-id', env);
  if (!unitId) return { sent: false, why: 'no unit' };
  const launch = gh.getState('launch', env);
  const inspected = launch === 'starting' ? sensor.inspectContainer(d.run) : { exists: false };
  const s = sensorState(launch, gh.getState('sensor-reason', env), inspected);
  if (inspected.exists && inspected.restarts > 0) {
    gh.warning(`The ARMO sensor restarted ${inspected.restarts} time(s) during the job.`);
  }

  // The last flush: the agent ran until the end of the job. Give it a moment
  // for the events of the last step, then stop it with a time limit so it
  // sends what it has queued (spike: an event in the last second was lost in
  // 2 of 4 jobs). The report says "running": the agent ran for the whole job.
  if (s.state === 'running') {
    const graceSec = seconds(gh.getInput('end-grace-seconds', env), 2, 30);
    const flushSec = seconds(gh.getInput('flush-timeout-seconds', env), 5, 30);
    if (graceSec > 0) await d.sleep(graceSec * 1000);
    const stopped = sensor.stopContainer(flushSec, d.run);
    if (stopped.ok) {
      gh.info(`ARMO: sensor stopped after its last flush (${(stopped.waitedMs / 1000).toFixed(1)} s).`);
    } else {
      gh.warning(`ARMO: the sensor did not stop cleanly (${stopped.detail}). Its last events can be lost.`);
    }
  }

  const text = summaryFor(s, launch);
  if (text) {
    gh.addSummary(text, env);
    if (s.state !== 'not-launched') gh.warning(text.replace(/^### ARMO sensor\n\n:warning: /, '').trim());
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
  const res = await report.send({ receiverUrl, customerGuid, accessKey, message: msg, fetchImpl: d.fetchImpl });
  if (res.ok) {
    gh.info(`ARMO: job end report sent (sensor ${s.state}).`);
  } else {
    gh.warning(`ARMO: the job end report failed (${res.error}).`);
  }
  return { sent: res.ok, sensor: s };
}

module.exports = { runPost, sensorState, summaryFor };

if (require.main === module) {
  runPost()
    .catch((err) => {
      gh.warning(`The ARMO job end report failed open: ${err && err.message}.`);
    })
    .finally(() => {
      process.exitCode = 0;
    });
}
