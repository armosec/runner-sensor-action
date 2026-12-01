'use strict';
// The action's two monitored units messages ("launch" and "report") and their
// delivery to careportsreceiver (sensor-backend-contract.md, sections 4.2,
// 16.4 to 16.9).

const ENDPOINT = '/cloud/v1/monitoredUnits';
const TOTAL_TIME_LIMIT_MS = 10000; // contract 16.4: one retry, inside 10 seconds
const STOP_STATUSES = new Set([401, 402, 403]); // contract 16.9: stop at once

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
function launchEntry({ reason, unitId, launchedAt, action, ci }) {
  return {
    type: 'launch',
    reason,
    unit: { kind: 'host-job', id: unitId },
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

// Finds the report receiver from service discovery of the API host, the same
// way the agents do. apiUrl is a host name ("api.armosec.io") or a URL.
async function discoverReceiver(apiUrl, fetchImpl, timeoutMs) {
  const base = /^https?:\/\//.test(apiUrl) ? apiUrl : `https://${apiUrl}`;
  const res = await fetchImpl(`${base.replace(/\/+$/, '')}/api/v1/servicediscovery`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`service discovery returned HTTP ${res.status}`);
  const body = await res.json();
  const url = body && body.response && body.response['event-receiver-http'];
  if (!url) throw new Error('service discovery has no event-receiver-http');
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
        signal: AbortSignal.timeout(left),
      });
      if (res.ok) return { ok: true, status: res.status, stop: false };
      last = { ok: false, status: res.status, stop: STOP_STATUSES.has(res.status), error: `HTTP ${res.status}` };
      if (last.stop) return last;
    } catch (err) {
      last = { ok: false, status: 0, stop: false, error: err && err.name === 'TimeoutError' ? 'timeout' : String(err && err.message) };
    }
  }
  return last;
}

module.exports = { envelope, launchEntry, reportEntry, discoverReceiver, send, ENDPOINT, TOTAL_TIME_LIMIT_MS };
