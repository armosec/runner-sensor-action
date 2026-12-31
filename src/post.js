'use strict';
// armo-protection, post step: read
// the sensor's state from the mirror, send the job-end signal and wait for the
// last flush, delete the key, send the job end report, warn in the job
// summary. Fail open, 20 s at most.

// Installed before any require, so a load error or a stray exception also
// ends with exit code 0.
if (require.main === module) {
  const failOpen = (err) => {
    const why = String((err && err.message) || err).replace(/[\r\n%]+/g, ' ').slice(0, 300);
    process.stdout.write(`::warning title=ARMO protection::The ARMO job end report failed open: ${why}.\n`);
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
const cluster = require('./cluster');
const ctx = require('./context');
const pod = require('./pod');

const FLUSH_WAIT_SEC = 5; // wait up to 5 s for the last flush
const POST_LIMIT_MS = 20000; // stop 5 s, send 10 s, margin 5 s
const POST_DEADLINE_MS = 16000; // the step's own work; the watchdog is the backstop

// From what the post step finds to the report's sensor block.
// found: { unit, status, wasReady }
function sensorState(launch, savedReason, found) {
  if (launch !== 'starting') return { state: 'not-launched' };
  const unit = found.unit;
  if (!unit) return { state: 'never-started', reason: savedReason || 'unknown' };
  const st = found.status || {};
  // A restart is the only on-runner sign that something killed the agent
  // (the agent raises no alert when it is killed): report count and time.
  const withRestarts = (s) => (unit.restarts > 0
    ? Object.assign(s, { restarts: unit.restarts }, unit.lastRestartAt ? { lastRestartAt: unit.lastRestartAt } : {})
    : s);
  // A probe failure first: an agent can report it while its unit still runs.
  if (st.state === 'error' && st.error === 'probes-failed') {
    return withRestarts(found.wasReady || st.readyAt
      ? { state: 'exited', exitCode: unit.exitStatus, reason: 'probes-failed' }
      : { state: 'never-started', reason: 'probes-failed' });
  }
  if (unit.active && (st.state === 'ready' || found.wasReady || found.logReady)) {
    return withRestarts({ state: 'running', lastStatusAt: st.updatedAt || ctx.nowIso() });
  }
  if (!unit.active && (found.wasReady || st.readyAt)) {
    return withRestarts({ state: 'exited', exitCode: unit.exitStatus, reason: 'sensor-exited' });
  }
  return withRestarts({ state: 'never-started', reason: savedReason || 'unknown' });
}

// The report's sensor state describes the job, and the post step takes it
// from a reading made right before the job-end stop. So "running" means "ran until the job end", not
// "still runs": the log line must not say "running" after the sensor exited.
const REPORT_WORDS = {
  running: 'the sensor ran until the job end',
  // Also a probe failure while the unit still ran: monitoring ended, the unit may not have.
  exited: 'monitoring ended before the job end',
  'never-started': 'the sensor did not start',
  'not-launched': 'the sensor was not launched',
};

function summaryFor(s) {
  const lines = [];
  if (s.state === 'never-started') {
    lines.push(`:warning: Not monitored: the sensor did not start (\`${s.reason}\`). The job result is not changed.`);
  } else if (s.state === 'exited') {
    const code = s.exitCode === undefined ? '' : ` (exit status ${s.exitCode})`;
    lines.push(`:warning: Monitoring stopped early: the sensor stopped before the job ended${code} (\`${s.reason}\`). The job result is not changed.`);
  }
  if (s.restarts > 0) {
    const when = s.lastRestartAt ? `, the last one at ${s.lastRestartAt}` : '';
    lines.push(`:warning: The sensor stopped and restarted ${s.restarts} time(s)${when}. Something may have killed it. Each restart is a short gap in monitoring.`);
  }
  return lines.length ? `### ARMO protection\n\n${lines.join('\n\n')}\n` : undefined;
}

async function runPost(deps) {
  const d = Object.assign(
    {
      env: process.env,
      fetchImpl: globalThis.fetch,
      api: undefined,
      exec: undefined,
      fsx: undefined,
      dockerSocket: () => ['/var/run/docker.sock', '/run/docker.sock'].find((p) => fs.existsSync(p)) || '',
      hostname: os.hostname,
      now: Date.now,
    },
    deps || {},
  );
  const env = d.env;
  const deadlineAt = d.now() + POST_DEADLINE_MS;
  const left = () => Math.max(500, deadlineAt - d.now());
  const unitId = gh.getState('unit-id', env);
  if (!unitId) return { sent: false, why: 'no unit' };
  const launch = gh.getState('launch', env);
  const workDir = gh.getState('work-dir', env) || os.tmpdir();

  let s = { state: 'not-launched' };
  if (launch === 'starting') {
    const found = {
      unit: host.readUnitState(workDir, d.fsx),
      status: host.readStatus(workDir, d.fsx),
      wasReady: Boolean(gh.getState('ready-at', env)),
      logReady: host.logReady(workDir, d.fsx),
    };
    s = sensorState(launch, gh.getState('sensor-reason', env), found);

    // Job end on the host: SIGUSR1, wait for the flush, delete the key, stop.
    // It runs whenever the main step chose a way to the host, also after a
    // start that failed half way: the unit or the key may exist anyway.
    const delivery = gh.getState('delivery', env);
    if (['sudo', 'launcher', 'pod'].includes(delivery)) {
      let runner;
      let hostDir = workDir;
      let why = 'the Docker socket is gone';
      if (delivery !== 'sudo') {
        // Ask Docker again: in a container: job the runner rewrites host
        // paths in the saved state into container paths.
        const socket = d.dockerSocket();
        const api = d.api || (socket ? docker.connect(socket) : undefined);
        // The runner container of a pod shares its work folder with the daemon, at the same path.
        if (api && delivery === 'pod' && cluster.isKubernetesRunner(env, 'linux')) {
          runner = pod.podRunner(api, { hostDir, workDir, arch: identity.normaliseArch(env.RUNNER_ARCH, process.arch), now: d.now });
        } else if (api) {
          let self;
          try {
            self = await host.inspectSelf(api, d.hostname(), workDir, Math.min(5000, left()));
          } catch (err) {
            self = { ok: false, detail: (err && err.code) || 'the Docker socket does not answer' };
          }
          if (self.ok) {
            hostDir = self.hostDir;
            const arch = identity.normaliseArch(env.RUNNER_ARCH, process.arch);
            runner = delivery === 'pod'
              ? pod.podRunner(api, { hostDir, workDir, arch, now: d.now })
              : host.launcherRunner(api, { image: self.image, hostDir, workDir, arch, now: d.now });
          } else {
            why = self.detail;
          }
        }
      } else {
        runner = host.sudoRunner(d.exec);
      }
      if (runner) {
        // A job step can delete the temp folder: the end script and its answers need it.
        try {
          fs.mkdirSync(workDir, { recursive: true });
        } catch (err) {
          // A pod stops its sensor without the folder; the end script reports the failure.
        }
        const endMs = Math.min((FLUSH_WAIT_SEC + 5) * 1000, left());
        let ran;
        try {
          ran = runner.finish
            ? await runner.finish(endMs)
            : await runner.runScript(host.writeScript(workDir, 'end.sh', host.endScript(hostDir, FLUSH_WAIT_SEC)), endMs);
        } catch (err) {
          ran = { ok: false, detail: (err && err.code) || 'the work folder cannot be written' };
        }
        const end = host.readEndResult(workDir, d.fsx);
        // The mirror's unit state can be up to 2 s old. The end script read
        // the unit again right before the stop: a sensor that crashed in the
        // last seconds of the job is not reported as running.
        // It is the only reading when the job deleted the temp folder.
        if (ran.ok && (s.state === 'running' || !found.unit)) {
          const fresh = host.readUnitState(workDir, d.fsx, 'unit.final');
          // activating or deactivating: inside an automatic restart, not a
          // final stop, so it still ran; the reading adds a late restart.
          const restarting = fresh && (fresh.state === 'activating' || fresh.state === 'deactivating');
          const unit = restarting ? Object.assign({}, fresh, { active: true }) : fresh;
          if (unit) s = sensorState(launch, gh.getState('sensor-reason', env), Object.assign({}, found, { unit }));
        }
        // The pod's Docker is gone, and the sensor with it: the state file still says "active".
        if (!ran.ok && ran.ran === false && s.state === 'running') {
          s = sensorState(launch, gh.getState('sensor-reason', env), Object.assign({}, found, { unit: Object.assign({}, found.unit, { active: false, exitStatus: undefined }) }));
        }
        if (!ran.ok) gh.warning(`ARMO: the job-end step failed (${ran.detail}). The last events can be lost, and the key file may remain until the runner is discarded.`);
        else if (end && end.exited && s.state === 'running') gh.info(`ARMO: sensor sent its last events and exited (${(end.waitedMs / 1000).toFixed(1)} s).`);
        else if (end && !end.exited) gh.warning('ARMO: the sensor did not exit within 5 s of the job-end signal. The last events can be lost.');
      } else {
        gh.warning(`ARMO: the job-end signal was not sent (${why}).`);
      }
    }
    // Nothing stays on a self-hosted machine. In a `container:` job this step is
    // root, and the runner itself could not delete the folder later.
    if (path.basename(workDir).startsWith('armo-sensor-')) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (err) {
        // The next start on this machine removes it (host.js).
      }
    }
  }

  const text = summaryFor(s);
  if (text) {
    gh.addSummary(text, env);
    gh.warning(text.replace(/^### ARMO protection\n\n/, '').replace(/:warning: /g, '').replace(/\n+/g, ' ').trim());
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
  // The report keeps at least 3 s even when the job end was slow.
  const sendMs = Math.max(3000, Math.min(report.TOTAL_TIME_LIMIT_MS, deadlineAt - d.now()));
  const res = await report.send({ receiverUrl, customerGuid, accessKey, message: msg, fetchImpl: d.fetchImpl, timeLimitMs: sendMs });
  if (res.ok) gh.info(`ARMO: job end report sent (${REPORT_WORDS[s.state] || `sensor ${s.state}`}).`);
  else gh.warning(`ARMO: the job end report failed (${res.error}).`);
  return { sent: res.ok, sensor: s };
}

module.exports = { runPost, sensorState, summaryFor };

if (require.main === module) {
  setTimeout(() => {
    process.stdout.write('::warning title=ARMO protection::The ARMO job end report reached its time limit.\n');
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
