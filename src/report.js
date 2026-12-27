'use strict';
// The action's two monitored units messages ("launch" and "report") and their
// delivery to the ARMO API.

const ENDPOINT = '/cloud/v1/monitoredUnits';
const TOTAL_TIME_LIMIT_MS = 10000; // one retry, inside 10 seconds
const STOP_STATUSES = new Set([401, 402, 403]); // stop at once

function envelope({ actionVersion, stepStartedAt, node, now, entry }) {
  return {
    schemaVersion: 1,
    sender: 'action',
    agentVersion: actionVersion,
    agentStartedAt: stepStartedAt,
    node,
    sentAt: now,
    intervalSeconds: 0,
    entries: [entry],
  };
}

function actionBlock(action) {
  const block = { version: action.version };
  if (action.ref) block.ref = action.ref;
  return block;
}

// reason: starting | skipped-unsupported | skipped-disabled
// unsupported: why, for skipped-unsupported, when ARMO can tell the user what to do (arc-kubernetes-no-agent).
function launchEntry({ reason, unsupported, unitId, launchedAt, action, ci }) {
  const unit = { kind: 'host-job', id: unitId };
  if (unsupported) unit.attributes = { unsupported };
  return {
    type: 'launch',
    reason,
    unit,
    launchedAt,
    action: actionBlock(action),
    ci,
  };
}

// sensor: { state, exitCode?, reason?, lastStatusAt? }
function reportEntry({ unitId, reportedAt, action, sensor, ci }) {
  const s = { state: sensor.state };
  if (sensor.exitCode !== undefined) s.exitCode = sensor.exitCode;
  if (sensor.reason) s.reason = sensor.reason;
  if (sensor.lastStatusAt) s.lastStatusAt = sensor.lastStatusAt;
  // Optional: the unit restarted during the job.
  if (sensor.restarts > 0) s.restarts = sensor.restarts;
  if (sensor.lastRestartAt) s.lastRestartAt = sensor.lastRestartAt;
  return {
    type: 'report',
    reason: 'job-end',
    unit: { kind: 'host-job', id: unitId },
    reportedAt,
    action: actionBlock(action),
    sensor: s,
    ci,
  };
}

class ReportError extends Error {}

// The key goes only to an ARMO host over https. API hosts are
// api.armosec.io, a region as one more label (api.us) and the test environments (api-dev, ...).
const API_HOST = /^api(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)?\.armosec\.io$/;
const ARMO_DOMAIN = /(^|\.)armosec\.io$/;

function hostOf(url) {
  try {
    return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase();
  } catch (err) {
    return '';
  }
}

// The checked host name and port only, never the raw input (no user info, path or query).
function apiHostPort(apiUrl) {
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(apiUrl) ? apiUrl : `https://${apiUrl}`);
    return u.port ? `${u.hostname.toLowerCase()}:${u.port}` : u.hostname.toLowerCase();
  } catch (err) {
    return '';
  }
}

function apiHostAllowed(apiUrl) {
  const s = String(apiUrl || '');
  if (/^[a-z]+:\/\//i.test(s) && !/^https:\/\//i.test(s)) return false;
  return API_HOST.test(hostOf(s));
}

// A short, safe description of an error. Raw fetch messages can hold the URL
// with the account ID, so only codes are logged.
function errorCode(err) {
  if (err instanceof ReportError) return err.message;
  if (err && err.name === 'TimeoutError') return 'timeout';
  if (err && err.cause && err.cause.code) return String(err.cause.code);
  return (err && err.name) || 'error';
}

function discardBody(res) {
  try {
    if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
  } catch (err) {
    // nothing to release
  }
}

// Finds the report receiver from service discovery of the API host, the same
// way the agents do. apiUrl is a host name ("api.armosec.io") or an https URL.
// The key travels only over https.
async function discoverReceiver(apiUrl, fetchImpl, timeoutMs) {
  if (/^[a-z]+:\/\//i.test(apiUrl) && !/^https:\/\//i.test(apiUrl)) throw new ReportError('api-url is not https');
  const host = apiHostPort(apiUrl);
  if (!host) throw new ReportError('api-url is not a valid host');
  const res = await fetchImpl(`https://${host}/api/v1/servicediscovery`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    discardBody(res);
    throw new ReportError(`service discovery returned HTTP ${res.status}`);
  }
  const body = await res.json();
  const url = body && body.response && body.response['event-receiver-http'];
  if (!url) throw new ReportError('service discovery has no event-receiver-http');
  if (!/^https:\/\//i.test(url)) throw new ReportError('the report receiver is not https');
  if (!ARMO_DOMAIN.test(hostOf(url))) throw new ReportError('the report receiver is not an ARMO host');
  return url.replace(/\/+$/, '');
}

// Sends one message: one try and one retry, inside TOTAL_TIME_LIMIT_MS.
// Never throws. Returns { ok, status, stop, error }. `stop` is true when the
// credential was rejected, so the caller sends nothing more.
async function send({ receiverUrl, customerGuid, accessKey, message, fetchImpl, timeLimitMs }) {
  const limit = timeLimitMs || TOTAL_TIME_LIMIT_MS;
  const deadline = Date.now() + limit;
  const url = `${receiverUrl}${ENDPOINT}?${new URLSearchParams({ customerGUID: customerGuid })}`;
  const body = JSON.stringify(message);
  let last = { ok: false, status: 0, stop: false, error: 'not sent' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': accessKey },
        body,
        // A redirect could send the key header to a plain http URL.
        redirect: 'error',
        signal: AbortSignal.timeout(left),
      });
      discardBody(res);
      if (res.ok) return { ok: true, status: res.status, stop: false };
      last = { ok: false, status: res.status, stop: STOP_STATUSES.has(res.status), error: `HTTP ${res.status}` };
      if (last.stop) return last;
    } catch (err) {
      last = { ok: false, status: 0, stop: false, error: errorCode(err) };
    }
  }
  return last;
}

module.exports = { envelope, launchEntry, reportEntry, discoverReceiver, send, errorCode, apiHostAllowed, apiHostPort, ENDPOINT, TOTAL_TIME_LIMIT_MS };
