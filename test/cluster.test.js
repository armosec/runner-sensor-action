'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isKubernetesRunner, serviceDomain, findNodeAgent } = require('../src/cluster');
const { runMain } = require('../src/main');
const { jobEnv, readKv, fakeFetch, fakeExec } = require('./helpers');

const CONF = 'search arc-runners.svc.cluster.example svc.cluster.example cluster.example\nnameserver 192.0.2.53\noptions ndots:5\n';
const AGENT = 'node-agent.kubescape.svc.cluster.example';
const fails = (code) => ({ readConf: () => CONF, resolver: { resolve4: async () => { throw Object.assign(new Error(code), { code }); } } });
// A cluster DNS that knows only the node-agent's Service.
const withAgent = { readConf: () => CONF, resolver: { resolve4: async (name) => { assert.equal(name, AGENT); return ['192.0.2.10']; } } };

test('a Kubernetes runner: Linux, self-hosted and in a cluster', () => {
  const pod = { RUNNER_ENVIRONMENT: 'self-hosted', KUBERNETES_SERVICE_HOST: '192.0.2.1' };
  assert.equal(isKubernetesRunner(pod, 'linux'), true);
  assert.equal(isKubernetesRunner(pod, 'win32'), false);
  assert.equal(isKubernetesRunner({ ...pod, RUNNER_ENVIRONMENT: 'github-hosted' }, 'linux'), false);
  assert.equal(isKubernetesRunner({ RUNNER_ENVIRONMENT: 'self-hosted' }, 'linux'), false);
});

test('the service domain comes from the last search line', () => {
  assert.equal(serviceDomain(CONF), 'svc.cluster.example');
  assert.equal(serviceDomain('search example.com\nnameserver 192.0.2.53\n'), '');
  assert.equal(serviceDomain(''), '');
});

test('the node-agent lookup: found, not found, no clear answer', async () => {
  assert.equal(await findNodeAgent(withAgent), true);
  assert.equal(await findNodeAgent(fails('ENODATA')), true); // IPv6 only
  assert.equal(await findNodeAgent(fails('ENOTFOUND')), false);
  assert.equal(await findNodeAgent(fails('ESERVFAIL')), undefined);
  assert.equal(await findNodeAgent(fails('ETIMEOUT')), undefined);
  assert.equal(await findNodeAgent({ ...withAgent, readConf: () => 'nameserver 192.0.2.53\n' }), undefined);
  assert.equal(await findNodeAgent({ readConf: () => { throw new Error('no file'); } }), undefined);
});

test('a DNS server that never answers: the lookup ends in a few seconds', async () => {
  const silent = require('node:dgram').createSocket('udp4');
  await new Promise((resolve) => silent.bind(0, '127.0.0.1', resolve));
  const resolver = new (require('node:dns').promises.Resolver)({ timeout: 100, tries: 2 });
  resolver.setServers([`127.0.0.1:${silent.address().port}`]);
  const t0 = Date.now();
  assert.equal(await findNodeAgent({ readConf: () => CONF, resolver }), undefined);
  assert.ok(Date.now() - t0 < 3000);
  silent.close();
});

for (const [name, clusterDns, reason, summary, attributes] of [
  ['with the node-agent', withAgent, 'node-agent', /started no second sensor/, undefined],
  ['without the node-agent', fails('ENOTFOUND'), 'node-agent-not-found', /Install the ARMO Helm chart/, { unsupported: 'arc-kubernetes-no-agent' }],
  ['without a clear answer', fails('ETIMEOUT'), 'node-agent-unknown', /could not check/, undefined],
]) {
  test(`a runner pod ${name}: no sensor, reason ${reason}`, async () => {
    const env = jobEnv({ RUNNER_ENVIRONMENT: 'self-hosted', KUBERNETES_SERVICE_HOST: '192.0.2.1' });
    const f = fakeFetch([200]);
    const exec = fakeExec();
    const r = await runMain({ env, fetchImpl: f, exec, clusterDns, facts: { platform: 'linux' }, dockerSocket: () => '', inContainer: () => true, versions: {} });
    assert.deepEqual(r, { launch: 'skipped-unsupported' });
    const out = readKv(env.GITHUB_OUTPUT);
    assert.deepEqual([out.status, out.reason], ['skipped', reason]);
    assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), summary);
    assert.equal(f.posts().length, 1);
    assert.equal(f.posts()[0].body.entries[0].reason, 'skipped-unsupported');
    assert.deepEqual(f.posts()[0].body.entries[0].unit.attributes, attributes);
    assert.equal(exec.calls.length, 0);
  });
}
