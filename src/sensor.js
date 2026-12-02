'use strict';
// Starts and inspects the ARMO host agent image through the Docker socket
// (plan section 19: the image is the default delivery). Every Docker call has
// a time limit and never throws: it returns { ok, ... } so the caller can fail
// open.

const { spawnSync } = require('node:child_process');

const CONTAINER = 'armo-sensor';
const STATE_VOLUME = 'armo-sensor-state';
// The agent writes this line when its eBPF tracers are ready (rehearsal of
// 2026-12-01). Interim readiness signal until the agent writes a status file.
const DEFAULT_READY_PATTERN = 'started open tracing';

function defaultRun(args, opts) {
  const r = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: (opts && opts.timeoutMs) || 30000,
    env: (opts && opts.env) || process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    timedOut: Boolean(r.error && r.error.code === 'ETIMEDOUT'),
    error: r.error ? String(r.error.code || r.error.message) : undefined,
  };
}

function firstLine(s) {
  return String(s || '').trim().split('\n')[0].slice(0, 300);
}

function dockerAvailable(run) {
  const r = (run || defaultRun)(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15000 });
  if (r.status === 0 && r.stdout.trim()) return { ok: true, version: r.stdout.trim() };
  return { ok: false, detail: firstLine(r.stderr) || r.error || 'docker is not available' };
}

// Loads the image from a local archive (test builds) or pulls it by reference.
// The archive wins when both are given. Returns { ok, image, sensorRef } or
// { ok: false, reason, detail }.
function prepareImage({ image, archive, timeoutMs }, run) {
  const exec = run || defaultRun;
  let ref;
  let digest;
  if (archive) {
    const r = exec(['load', '--input', archive], { timeoutMs });
    if (r.status !== 0) {
      return { ok: false, reason: 'image-pull-failed', detail: r.timedOut ? 'docker load timed out' : firstLine(r.stderr) };
    }
    const m = r.stdout.match(/Loaded image(?: ID)?: (\S+)/);
    if (!m) return { ok: false, reason: 'image-pull-failed', detail: 'docker load printed no image' };
    ref = m[1];
  } else if (image) {
    const r = exec(['pull', '--quiet', image], { timeoutMs });
    if (r.status !== 0) {
      return { ok: false, reason: 'image-pull-failed', detail: r.timedOut ? 'docker pull timed out' : firstLine(r.stderr) };
    }
    ref = image;
    if (image.includes('@sha256:')) digest = image.slice(image.indexOf('@') + 1);
  } else {
    return { ok: false, reason: 'image-pull-failed', detail: 'no sensor image or image archive was given' };
  }
  const inspect = exec(['image', 'inspect', '--format', '{{.Id}}', ref], { timeoutMs: 15000 });
  const id = inspect.status === 0 ? inspect.stdout.trim() : undefined;
  return { ok: true, image: ref, sensorRef: digest || id };
}

// The documented flags of the host agent image
// (private-node-agent docs/features/host-agent-container-image.md), as used in
// the rehearsal, with one change: no restart policy. One agent run serves one
// job, and a restart would hide a crash (Docker reports a restarting container
// as running). Values pass by name (-e NAME), so no value is on the command line.
function runArgs(image, envNames, socketPath) {
  const args = [
    'run', '--detach', '--name', CONTAINER,
    '--read-only', '--privileged', '--pid=host', '--network=host', '--stop-timeout=30',
    '--mount', 'type=bind,src=/,dst=/host,readonly',
    '--mount', 'type=bind,src=/proc,dst=/proc,readonly,bind-recursive=readonly,bind-propagation=rprivate',
    '--mount', 'type=bind,src=/sys,dst=/sys,readonly,bind-recursive=readonly,bind-propagation=rprivate',
    '--mount', 'type=bind,src=/sys/fs/bpf,dst=/sys/fs/bpf,bind-propagation=rprivate',
    '--mount', 'type=bind,src=/sys/kernel/debug,dst=/sys/kernel/debug,bind-propagation=rprivate',
    '--mount', 'type=bind,src=/sys/kernel/tracing,dst=/sys/kernel/tracing,bind-propagation=rprivate',
    '--mount', `type=bind,src=${socketPath || '/var/run/docker.sock'},dst=/run/docker.sock,readonly`,
    '--mount', `type=volume,src=${STATE_VOLUME},dst=/var/lib/host-agent`,
    '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777',
  ];
  for (const name of envNames) args.push('-e', name);
  args.push(image);
  return args;
}

function startContainer(image, containerEnv, run, socketPath) {
  const names = Object.keys(containerEnv).filter((k) => containerEnv[k] !== undefined && containerEnv[k] !== '');
  const env = Object.assign({}, process.env);
  for (const k of names) env[k] = String(containerEnv[k]);
  const r = (run || defaultRun)(runArgs(image, names, socketPath), { timeoutMs: 60000, env });
  if (r.status === 0) return { ok: true, containerId: r.stdout.trim().slice(0, 12) };
  return { ok: false, reason: 'unknown', detail: r.timedOut ? 'docker run timed out' : firstLine(r.stderr) };
}

// Returns { exists, running, exitCode, restarts, startedAt, finishedAt }.
// A restarting container is not running: it crashed at least once.
function inspectContainer(run, timeoutMs) {
  const r = (run || defaultRun)(
    ['inspect', '--format', '{{json .State}}|{{.RestartCount}}', CONTAINER],
    { timeoutMs: timeoutMs || 15000 },
  );
  if (r.timedOut) return { exists: undefined, timedOut: true };
  if (r.status !== 0) return { exists: false };
  const [stateJson, restarts] = r.stdout.trim().split('|');
  try {
    const s = JSON.parse(stateJson);
    return {
      exists: true,
      running: Boolean(s.Running) && !s.Restarting,
      exitCode: typeof s.ExitCode === 'number' ? s.ExitCode : undefined,
      restarts: Number(restarts) || 0,
      startedAt: s.StartedAt,
      finishedAt: s.FinishedAt,
    };
  } catch (err) {
    return { exists: true, running: false };
  }
}

// Stops the agent at the end of the job so it can flush its last events.
// `docker stop` sends SIGTERM and waits up to flushSec, then kills. The agent's
// bounded last flush (contract 16.5) runs on SIGTERM. Returns { ok, waitedMs, detail? }.
function stopContainer(flushSec, run, nowFn) {
  const now = nowFn || Date.now;
  const start = now();
  const r = (run || defaultRun)(
    ['stop', '--time', String(flushSec), CONTAINER],
    { timeoutMs: (flushSec + 10) * 1000 },
  );
  if (r.status === 0) return { ok: true, waitedMs: now() - start };
  return { ok: false, waitedMs: now() - start, detail: r.timedOut ? 'docker stop timed out' : firstLine(r.stderr) };
}

function logsContain(pattern, run, timeoutMs) {
  const r = (run || defaultRun)(['logs', '--tail', '5000', CONTAINER], { timeoutMs });
  return r.status === 0 && (r.stdout + r.stderr).includes(pattern);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until the agent is ready, the container stops, or the time limit ends.
// Each Docker call gets only the time that is left. Returns
// { ready, reason?, exitCode?, waitedMs }.
async function waitReady({ timeoutMs, pattern, pollMs }, run, nowFn) {
  const now = nowFn || Date.now;
  const start = now();
  const deadline = start + timeoutMs;
  const poll = pollMs || 2000;
  const left = () => Math.max(5000, deadline - now());
  for (;;) {
    const st = inspectContainer(run, left());
    if (st.timedOut) {
      // Docker was slow, not the sensor: the state is unknown, so do not call it exited.
      if (now() >= deadline) return { ready: false, reason: 'start-timeout', waitedMs: now() - start };
      await sleep(Math.min(poll, Math.max(0, deadline - now())));
      continue;
    }
    if (!st.exists || !st.running) {
      return { ready: false, reason: 'sensor-exited', exitCode: st.exitCode, waitedMs: now() - start };
    }
    if (now() >= deadline) return { ready: false, reason: 'start-timeout', waitedMs: now() - start };
    if (logsContain(pattern || DEFAULT_READY_PATTERN, run, left())) return { ready: true, waitedMs: now() - start };
    if (now() >= deadline) return { ready: false, reason: 'start-timeout', waitedMs: now() - start };
    await sleep(Math.min(poll, Math.max(0, deadline - now())));
  }
}

module.exports = {
  CONTAINER,
  DEFAULT_READY_PATTERN,
  dockerAvailable,
  prepareImage,
  runArgs,
  startContainer,
  inspectContainer,
  stopContainer,
  waitReady,
};
