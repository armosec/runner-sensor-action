'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isKubernetesRunner, findNodeAgent } = require('../src/cluster');
const { runMain } = require('../src/main');
const { jobEnv, readKv, fakeFetch, fakeExec } = require('./helpers');

const notFound = () => Object.assign(new Error('no such name'), { code: 'ENOTFOUND' });
// A DNS server that knows only the given names.
const dnsWith = (...names) => async (name) => {
  if (!names.includes(name)) throw notFound();
  return { address: '192.0.2.10', family: 4 };
};
const AGENT = 'node-agent.kubescape.svc';

test('a Kubernetes runner: Linux, self-hosted and in a cluster', () => {
  const pod = { RUNNER_ENVIRONMENT: 'self-hosted', KUBERNETES_SERVICE_HOST: '192.0.2.1' };
  assert.equal(isKubernetesRunner(pod, 'linux'), true);
  assert.equal(isKubernetesRunner(pod, 'win32'), false);
  assert.equal(isKubernetesRunner({ ...pod, RUNNER_ENVIRONMENT: 'github-hosted' }, 'linux'), false);
  assert.equal(isKubernetesRunner({ RUNNER_ENVIRONMENT: 'self-hosted' }, 'linux'), false);
});

test('the node-agent lookup: found, not found, no clear answer', async () => {
  assert.equal(await findNodeAgent({ lookup: dnsWith(AGENT) }), true);
  assert.equal(await findNodeAgent({ lookup: dnsWith() }), false);
  // The DNS server fails, answers every name, or never answers.
  assert.equal(await findNodeAgent({ lookup: async () => { throw Object.assign(new Error('x'), { code: 'EAI_AGAIN' }); } }), undefined);
  assert.equal(await findNodeAgent({ lookup: async () => ({ address: '192.0.2.10' }) }), undefined);
  assert.equal(await findNodeAgent({ lookup: () => new Promise(() => {}), timeoutMs: 20 }), undefined);
});

for (const [name, lookup, reason, summary] of [
  ['with the node-agent', dnsWith(AGENT), 'node-agent', /started no second sensor/],
  ['without the node-agent', dnsWith(), 'node-agent-not-found', /Install the ARMO Helm chart/],
]) {
  test(`a runner pod ${name}: no sensor, reason ${reason}`, async () => {
    const env = jobEnv({ RUNNER_ENVIRONMENT: 'self-hosted', KUBERNETES_SERVICE_HOST: '192.0.2.1' });
    const f = fakeFetch([200]);
    const exec = fakeExec();
    const r = await runMain({ env, fetchImpl: f, exec, lookup, facts: { platform: 'linux' }, dockerSocket: () => '', inContainer: () => true, versions: {} });
    assert.deepEqual(r, { launch: 'skipped-unsupported' });
    const out = readKv(env.GITHUB_OUTPUT);
    assert.deepEqual([out.status, out.reason], ['skipped', reason]);
    assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), summary);
    assert.equal(f.posts().length, 1);
    assert.equal(f.posts()[0].body.entries[0].reason, 'skipped-unsupported');
    assert.equal(exec.calls.length, 0);
  });
}
