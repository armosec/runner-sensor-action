'use strict';
// Job identity and runner detection. Pure functions: they read only the
// values passed in, so the tests can feed any environment.

const crypto = require('node:crypto');

function toInt(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

function nonEmpty(value) {
  return value === undefined || value === null || value === '' ? undefined : String(value);
}

// The `ci` block of the messages to the ARMO API.
// Absent values are left out, so the JSON carries only what the runner knows.
function readCiIdentity(env, checkRunId) {
  const github = {
    repositoryId: toInt(env.GITHUB_REPOSITORY_ID),
    runId: toInt(env.GITHUB_RUN_ID),
    attempt: toInt(env.GITHUB_RUN_ATTEMPT),
    runnerName: nonEmpty(env.RUNNER_NAME),
    checkRunId: toInt(checkRunId),
    job: nonEmpty(env.GITHUB_JOB),
    repository: nonEmpty(env.GITHUB_REPOSITORY),
    workflowRef: nonEmpty(env.GITHUB_WORKFLOW_REF),
    eventName: nonEmpty(env.GITHUB_EVENT_NAME),
    ref: nonEmpty(env.GITHUB_REF),
    sha: nonEmpty(env.GITHUB_SHA),
    actorId: toInt(env.GITHUB_ACTOR_ID),
    runnerEnvironment: nonEmpty(env.RUNNER_ENVIRONMENT),
  };
  for (const key of Object.keys(github)) {
    if (github[key] === undefined) delete github[key];
  }
  return { provider: 'github', github };
}

// The key fields only, for the report entry.
function keyOnly(ci) {
  const github = {};
  for (const key of ['repositoryId', 'runId', 'attempt', 'runnerName', 'checkRunId']) {
    if (ci.github[key] !== undefined) github[key] = ci.github[key];
  }
  return { provider: 'github', github };
}

// unit.id of a host-job unit: the job key and a random
// part, so code outside this job cannot guess the ID.
function makeUnitId(ci, randomHex) {
  const g = ci.github;
  const rand = randomHex || crypto.randomBytes(8).toString('hex');
  const part = (v) => (v === undefined ? '' : String(v));
  return ['github', part(g.repositoryId), part(g.runId), part(g.attempt), part(g.runnerName), rand].join(':');
}

// Decides whether the sensor supports this runner.
// Returns { supported: true } or { supported: false, detail }.
// `facts.platform` replaces process.platform in the tests.
// `allowSelfHosted` (the opt-in input) also accepts a self-hosted runner.
function detectRunner(env, facts, allowSelfHosted = false) {
  const platform = (facts && facts.platform) || process.platform;
  if (platform !== 'linux') {
    return { supported: false, detail: `runner OS ${env.RUNNER_OS || platform} is not supported` };
  }
  if (allowSelfHosted && env.RUNNER_ENVIRONMENT === 'self-hosted') return { supported: true };
  // Exactly github-hosted: an unset value is not proof of a hosted runner.
  if (env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    return {
      supported: false,
      detail: `runner environment ${env.RUNNER_ENVIRONMENT || '(not set)'} is not supported (GitHub-hosted runners only)`,
    };
  }
  return { supported: true };
}

// Normalised CPU type.
function normaliseArch(runnerArch, machine) {
  const a = String(runnerArch || machine || '').toLowerCase();
  if (a === 'x64' || a === 'x86_64' || a === 'amd64') return 'x64';
  if (a === 'arm64' || a === 'aarch64') return 'arm64';
  return a || undefined;
}

module.exports = { readCiIdentity, keyOnly, makeUnitId, detectRunner, normaliseArch, toInt };
