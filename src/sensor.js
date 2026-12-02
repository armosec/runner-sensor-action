'use strict';
// Starts, reads and stops the ARMO host agent image through the Docker Engine
// API (action design, sections 3 and 6). Every call has a time limit and never
// throws: it returns { ok, ... } so the caller can fail open.
//
// `api` is docker.connect(socketPath), or a fake in the tests.

const docker = require('./docker');

const CONTAINER = 'armo-sensor';
const STATE_VOLUME = 'armo-sensor-state';
const KEY_VOLUME = 'armo-sensor-key';
const KEY_DIR = '/run/armo-key';
const KEY_FILE = `${KEY_DIR}/access-key`;
const STATUS_FILE = '/run/armo/runner-sensor/status.json';
// The agent without runner mode writes this line when its tracers are ready
// (rehearsal of 2026-12-01). Used only when there is no status file.
const DEFAULT_READY_PATTERN = 'started open tracing';

function short(err) {
  if (!err) return 'unknown error';
  if (err.code) return String(err.code);
  return String(err.message || err).split('\n')[0].slice(0, 200);
}

function apiError(res) {
  let msg = '';
  try {
    msg = JSON.parse(res.body.toString('utf8')).message || '';
  } catch (err) {
    msg = res.body.toString('utf8');
  }
  return `HTTP ${res.status}${msg ? `: ${msg.split('\n')[0].slice(0, 200)}` : ''}`;
}

async function ping(api, timeoutMs) {
  try {
    const res = await api.request('GET', '/_ping', { timeoutMs: timeoutMs || 5000 });
    return res.status === 200 ? { ok: true } : { ok: false, detail: apiError(res) };
  } catch (err) {
    return { ok: false, detail: short(err) };
  }
}

// The Engine API streams JSON lines; an `error` field means failure.
function streamError(body) {
  for (const line of body.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o.error) return String(o.error).slice(0, 200);
    } catch (err) {
      // not JSON: ignore
    }
  }
  return undefined;
}

function splitRef(image) {
  const at = image.indexOf('@');
  if (at > 0) return { fromImage: image.slice(0, at), tag: image.slice(at + 1) };
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  if (colon > slash) return { fromImage: image.slice(0, colon), tag: image.slice(colon + 1) };
  return { fromImage: image, tag: 'latest' };
}

// Loads the image from a local archive (test builds) or pulls it.
// The archive wins when both are given. Returns { ok, image, sensorRef } or
// { ok: false, reason, detail }.
async function prepareImage(api, { image, archive, timeoutMs }) {
  const fail = (detail) => ({ ok: false, reason: 'image-pull-failed', detail });
  let ref;
  let digest;
  try {
    if (archive) {
      const res = await api.request('POST', '/images/load?quiet=1', { file: archive, timeoutMs });
      if (res.status !== 200) return fail(apiError(res));
      const err = streamError(res.body);
      if (err) return fail(err);
      const m = res.body.toString('utf8').match(/Loaded image(?: ID)?: ([^\s"\\]+)/);
      if (!m) return fail('the image archive held no image');
      ref = m[1];
    } else if (image) {
      const q = new URLSearchParams(splitRef(image));
      const res = await api.request('POST', `/images/create?${q}`, { timeoutMs });
      if (res.status !== 200) return fail(apiError(res));
      const err = streamError(res.body);
      if (err) return fail(err);
      ref = image;
      if (image.includes('@sha256:')) digest = image.slice(image.indexOf('@') + 1);
    } else {
      return fail('no sensor image is set (input sensor-image)');
    }
    const res = await api.request('GET', `/images/${encodeURIComponent(ref)}/json`, { timeoutMs: Math.min(15000, timeoutMs || 15000) });
    const id = res.status === 200 ? JSON.parse(res.body.toString('utf8')).Id : undefined;
    return { ok: true, image: ref, sensorRef: digest || id, noId: !digest && !id };
  } catch (err) {
    return fail(short(err));
  }
}

// The documented flags of the host agent image
// (private-node-agent docs/features/host-agent-container-image.md) as an
// Engine API body, with: no restart policy (one run per job; a restart would
// hide a crash), an init process (the agent is not PID 1, so it gets the
// job-end signal), the key in a volume, /run/armo from the host for the
// status file. Host paths are resolved on the host, also in a `container:` job.
function createBody(image, env) {
  const ro = { Propagation: 'rprivate', ReadOnlyForceRecursive: true };
  return {
    Image: image,
    Env: Object.entries(env)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${v}`),
    StopTimeout: 30,
    HostConfig: {
      Privileged: true,
      PidMode: 'host',
      NetworkMode: 'host',
      ReadonlyRootfs: true,
      Init: true,
      Binds: ['/run/armo:/run/armo'],
      Tmpfs: { '/tmp': 'rw,nosuid,nodev,mode=1777' },
      Mounts: [
        { Type: 'bind', Source: '/', Target: '/host', ReadOnly: true },
        { Type: 'bind', Source: '/proc', Target: '/proc', ReadOnly: true, BindOptions: ro },
        { Type: 'bind', Source: '/sys', Target: '/sys', ReadOnly: true, BindOptions: ro },
        { Type: 'bind', Source: '/sys/fs/bpf', Target: '/sys/fs/bpf', BindOptions: { Propagation: 'rprivate' } },
        { Type: 'bind', Source: '/sys/kernel/debug', Target: '/sys/kernel/debug', BindOptions: { Propagation: 'rprivate' } },
        { Type: 'bind', Source: '/sys/kernel/tracing', Target: '/sys/kernel/tracing', BindOptions: { Propagation: 'rprivate' } },
        { Type: 'bind', Source: '/var/run/docker.sock', Target: '/run/docker.sock', ReadOnly: true },
        { Type: 'volume', Source: STATE_VOLUME, Target: '/var/lib/host-agent' },
        { Type: 'volume', Source: KEY_VOLUME, Target: KEY_DIR },
      ],
    },
  };
}

// Creates the container, copies the key file into it (root-only, mode 0400),
// and starts it. The key is never in the container's environment.
async function startContainer(api, { image, env, accessKey, timeoutMs }) {
  const t = timeoutMs || 30000;
  try {
    const created = await api.request('POST', `/containers/create?name=${CONTAINER}`, { json: createBody(image, env), timeoutMs: t });
    if (created.status !== 201) return { ok: false, reason: 'unknown', detail: `create: ${apiError(created)}` };
    const id = JSON.parse(created.body.toString('utf8')).Id;
    if (accessKey) {
      const put = await api.request('PUT', `/containers/${id}/archive?path=${encodeURIComponent(KEY_DIR)}`, {
        buffer: docker.tarOneFile('access-key', accessKey, 0o400),
        timeoutMs: t,
      });
      if (put.status !== 200) {
        await api.request('DELETE', `/containers/${id}?force=1`, { timeoutMs: t }).catch(() => {});
        return { ok: false, reason: 'unknown', detail: `key file: ${apiError(put)}` };
      }
    }
    const started = await api.request('POST', `/containers/${id}/start`, { timeoutMs: t });
    if (started.status !== 204 && started.status !== 304) {
      return { ok: false, reason: 'unknown', detail: `start: ${apiError(started)}` };
    }
    return { ok: true, containerId: id.slice(0, 12) };
  } catch (err) {
    return { ok: false, reason: 'unknown', detail: short(err) };
  }
}

// Returns { exists, running, exitCode, timedOut? }. A restarting container is not running.
async function inspectContainer(api, timeoutMs) {
  try {
    const res = await api.request('GET', `/containers/${CONTAINER}/json`, { timeoutMs: timeoutMs || 15000 });
    if (res.status === 404) return { exists: false };
    if (res.status !== 200) return { exists: undefined, timedOut: true };
    const s = JSON.parse(res.body.toString('utf8')).State || {};
    return {
      exists: true,
      running: Boolean(s.Running) && !s.Restarting,
      exitCode: typeof s.ExitCode === 'number' ? s.ExitCode : undefined,
    };
  } catch (err) {
    return { exists: undefined, timedOut: true };
  }
}

// The agent's status file (action design, section 6), read through the
// archive API, so it works in a `container:` job too.
// Returns the parsed file, ABSENT (no such file: an agent without runner
// mode), or undefined (not readable now: a timeout, a half-written file).
const ABSENT = Object.freeze({ absent: true });
async function readStatus(api, timeoutMs) {
  try {
    const res = await api.request('GET', `/containers/${CONTAINER}/archive?path=${encodeURIComponent(STATUS_FILE)}`, { timeoutMs: timeoutMs || 5000 });
    if (res.status === 404) return ABSENT;
    if (res.status !== 200) return undefined;
    const content = docker.untarFirstFile(res.body);
    return content ? JSON.parse(content.toString('utf8')) : undefined;
  } catch (err) {
    return undefined;
  }
}

async function logsContain(api, pattern, timeoutMs) {
  try {
    const res = await api.request('GET', `/containers/${CONTAINER}/logs?stdout=1&stderr=1&tail=5000`, { timeoutMs });
    return res.status === 200 && res.body.includes(pattern);
  } catch (err) {
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until the agent is ready, fails, or the deadline passes.
// Ready = status file `ready`, or (an agent without runner mode) the log line.
// Returns { ready, reason?, exitCode?, waitedMs }.
async function waitReady(api, { deadlineAt, pattern, pollMs }, nowFn) {
  const now = nowFn || Date.now;
  const start = now();
  const poll = pollMs || 1000;
  const left = () => Math.max(1000, deadlineAt - now());
  for (;;) {
    const st = await inspectContainer(api, left());
    if (!st.timedOut) {
      if (!st.exists || !st.running) {
        return { ready: false, reason: 'sensor-exited', exitCode: st.exitCode, waitedMs: now() - start };
      }
      const status = await readStatus(api, left());
      if (status && status.state === 'ready') return { ready: true, waitedMs: now() - start, status };
      if (status && status.state === 'error') {
        return { ready: false, reason: status.error === 'probes-failed' ? 'probes-failed' : 'unknown', waitedMs: now() - start, status };
      }
      // The log line only for an agent that writes no status file.
      if (status === ABSENT && await logsContain(api, pattern || DEFAULT_READY_PATTERN, left())) {
        return { ready: true, waitedMs: now() - start };
      }
    }
    if (now() >= deadlineAt) return { ready: false, reason: 'start-timeout', waitedMs: now() - start };
    await sleep(Math.min(poll, Math.max(0, deadlineAt - now())));
  }
}

// The job-end signal (action design, section 6): SIGUSR1 means "flush and exit
// with unit-ended". Waits up to waitMs for the agent to exit.
// Returns { signalled, exited, waitedMs, detail? }.
async function jobEnd(api, waitMs, nowFn) {
  const now = nowFn || Date.now;
  const start = now();
  try {
    const kill = await api.request('POST', `/containers/${CONTAINER}/kill?signal=SIGUSR1`, { timeoutMs: Math.min(5000, waitMs) });
    // 409: the agent exited between the inspect and the signal.
    if (kill.status === 409) return { signalled: true, exited: true, waitedMs: now() - start };
    if (kill.status !== 204) return { signalled: false, exited: false, waitedMs: now() - start, detail: apiError(kill) };
  } catch (err) {
    return { signalled: false, exited: false, waitedMs: now() - start, detail: short(err) };
  }
  try {
    const rest = Math.max(500, waitMs - (now() - start));
    const res = await api.request('POST', `/containers/${CONTAINER}/wait?condition=not-running`, { timeoutMs: rest });
    return { signalled: true, exited: res.status === 200, waitedMs: now() - start };
  } catch (err) {
    return { signalled: true, exited: false, waitedMs: now() - start };
  }
}

// Removes the container and the key volume, so the key file is gone.
async function cleanup(api, timeoutMs) {
  const t = Math.min(5000, timeoutMs || 5000);
  const out = { container: false, key: false };
  try {
    const r = await api.request('DELETE', `/containers/${CONTAINER}?force=1`, { timeoutMs: t });
    out.container = r.status === 204 || r.status === 404;
  } catch (err) {
    // fail open
  }
  try {
    const r = await api.request('DELETE', `/volumes/${KEY_VOLUME}?force=1`, { timeoutMs: t });
    out.key = r.status === 204 || r.status === 404;
  } catch (err) {
    // fail open
  }
  return out;
}

module.exports = {
  CONTAINER,
  ABSENT,
  KEY_FILE,
  KEY_VOLUME,
  STATUS_FILE,
  DEFAULT_READY_PATTERN,
  ping,
  splitRef,
  prepareImage,
  createBody,
  startContainer,
  inspectContainer,
  readStatus,
  waitReady,
  jobEnd,
  cleanup,
};
