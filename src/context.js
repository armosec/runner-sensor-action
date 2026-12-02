'use strict';
// Shared values of the main and post steps.

const os = require('node:os');
const { version } = require('../package.json');

function actionInfo(env) {
  const ref = env.GITHUB_ACTION_REF || '';
  const info = { version: `v${version}` };
  if (/^[0-9a-f]{40}$/.test(ref)) info.ref = ref;
  return info;
}

function nodeName() {
  return os.hostname();
}

function nowIso() {
  return new Date().toISOString();
}

// The agent wants a host name in API_URL (rehearsal: api-dev.armosec.io).
function apiHost(apiUrl) {
  return String(apiUrl || '').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

module.exports = { actionInfo, nodeName, nowIso, apiHost };
