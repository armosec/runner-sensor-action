'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const identity = require('../src/identity');
const { jobEnv } = require('./helpers');

test('readCiIdentity maps the job environment to the ci block', () => {
  const ci = identity.readCiIdentity(jobEnv(), '555');
  assert.deepEqual(ci, {
    provider: 'github',
    github: {
      repositoryId: 123456,
      runId: 9912,
      attempt: 1,
      runnerName: 'GitHub Actions 1000000001',
      checkRunId: 555,
      job: 'build',
      repository: 'example-org/example-repo',
      workflowRef: 'example-org/example-repo/.github/workflows/ci.yml@refs/heads/main',
      eventName: 'push',
      ref: 'refs/heads/main',
      sha: '89abcdef0123456789abcdef0123456789abcdef',
      actorId: 1001,
      runnerEnvironment: 'github-hosted',
    },
  });
});

test('readCiIdentity leaves out absent and non-numeric values', () => {
  const ci = identity.readCiIdentity({ GITHUB_RUN_ID: 'abc', RUNNER_NAME: '' }, '');
  assert.deepEqual(ci, { provider: 'github', github: {} });
});

test('keyOnly keeps only the join key', () => {
  const ci = identity.keyOnly(identity.readCiIdentity(jobEnv(), '555'));
  assert.deepEqual(Object.keys(ci.github), ['repositoryId', 'runId', 'attempt', 'runnerName', 'checkRunId']);
});

test('makeUnitId: job key and a random part', () => {
  const ci = identity.readCiIdentity(jobEnv());
  assert.equal(
    identity.makeUnitId(ci, '3f9a0c1d2b4e5f60'),
    'github:123456:9912:1:GitHub Actions 1000000001:3f9a0c1d2b4e5f60',
  );
  const random = identity.makeUnitId(ci);
  assert.match(random, /^github:123456:9912:1:GitHub Actions 1000000001:[0-9a-f]{16}$/);
  assert.notEqual(random, identity.makeUnitId(ci));
});

test('detectRunner accepts a GitHub-hosted Linux runner', () => {
  assert.deepEqual(identity.detectRunner(jobEnv(), { platform: 'linux' }), { supported: true });
});

test('detectRunner skips Windows, macOS and self-hosted runners', () => {
  assert.equal(identity.detectRunner(jobEnv({ RUNNER_OS: 'Windows' }), { platform: 'win32' }).supported, false);
  assert.equal(identity.detectRunner(jobEnv({ RUNNER_OS: 'macOS' }), { platform: 'darwin' }).supported, false);
  const self = identity.detectRunner(jobEnv({ RUNNER_ENVIRONMENT: 'self-hosted' }), { platform: 'linux' });
  assert.equal(self.supported, false);
  assert.match(self.detail, /self-hosted/);
  // Unset is not proof of a hosted runner.
  const unset = identity.detectRunner(jobEnv({ RUNNER_ENVIRONMENT: undefined }), { platform: 'linux' });
  assert.equal(unset.supported, false);
  assert.match(unset.detail, /not set/);
});

test('detectRunner accepts a self-hosted Linux runner only with the opt-in', () => {
  const env = jobEnv({ RUNNER_ENVIRONMENT: 'self-hosted' });
  assert.deepEqual(identity.detectRunner(env, { platform: 'linux' }, true), { supported: true });
  assert.equal(identity.detectRunner(env, { platform: 'linux' }, false).supported, false);
  // The opt-in does not add other platforms or an unset environment.
  assert.equal(identity.detectRunner(jobEnv({ RUNNER_ENVIRONMENT: 'self-hosted', RUNNER_OS: 'macOS' }), { platform: 'darwin' }, true).supported, false);
  assert.equal(identity.detectRunner(jobEnv({ RUNNER_ENVIRONMENT: undefined }), { platform: 'linux' }, true).supported, false);
});

test('normaliseArch', () => {
  assert.equal(identity.normaliseArch('X64'), 'x64');
  assert.equal(identity.normaliseArch(undefined, 'aarch64'), 'arm64');
});
