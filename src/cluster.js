'use strict';
// A runner pod on Kubernetes (Actions Runner Controller): the ARMO node-agent monitors it from
// the node, so the step starts no sensor. This file finds out if the node-agent is installed.

const crypto = require('node:crypto');
const dns = require('node:dns');

// The Service that the ARMO Helm chart creates with the node-agent, in its default namespace.
const NAMESPACE_SUFFIX = 'kubescape.svc';
const LOOKUP_TIMEOUT_MS = 3000;

function isKubernetesRunner(env, platform) {
  return platform === 'linux' && env.RUNNER_ENVIRONMENT === 'self-hosted' && Boolean(env.KUBERNETES_SERVICE_HOST);
}

// true: the name exists. false: DNS says it does not. undefined: no clear answer.
async function nameExists(name, lookup, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      lookup(name),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return true;
  } catch (err) {
    return err && err.code === 'ENOTFOUND' ? false : undefined;
  } finally {
    clearTimeout(timer);
  }
}

// Looks up the node-agent's Service. This needs no permission in the cluster. A name that cannot
// exist is looked up too: when it "exists", the DNS server answers every name and proves nothing.
async function findNodeAgent({ lookup = dns.promises.lookup, timeoutMs = LOOKUP_TIMEOUT_MS } = {}) {
  const control = `armo-check-${crypto.randomBytes(6).toString('hex')}`;
  const [agent, any] = await Promise.all([
    nameExists(`node-agent.${NAMESPACE_SUFFIX}`, lookup, timeoutMs),
    nameExists(`${control}.${NAMESPACE_SUFFIX}`, lookup, timeoutMs),
  ]);
  if (agent !== true) return agent;
  return any === false ? true : undefined;
}

// What the step tells the user, by the result of findNodeAgent.
function describe(found) {
  if (found === true) {
    return {
      reason: 'node-agent',
      detail: 'this runner is a Kubernetes pod, and the ARMO node-agent is installed in the cluster. The node-agent monitors runner pods from the node, so this step starts no second sensor. The coverage of this job is in ARMO, under GitHub Actions',
      summary: 'This runner is a Kubernetes pod. The ARMO node-agent is installed in the cluster and monitors runner pods, so this step started no second sensor. See the coverage of this job in ARMO, under GitHub Actions.',
    };
  }
  if (found === false) {
    return {
      reason: 'node-agent-not-found',
      detail: 'this runner is a Kubernetes pod, and the ARMO node-agent was not found in the cluster (namespace kubescape). Install the ARMO Helm chart in the cluster to monitor its runners',
      summary: ':warning: Not monitored by this step: this runner is a Kubernetes pod, and the ARMO node-agent was not found in the cluster (namespace `kubescape`). Install the ARMO Helm chart in the cluster to monitor its runners.',
    };
  }
  return {
    reason: 'node-agent-unknown',
    detail: 'this runner is a Kubernetes pod, and the step could not check if the ARMO node-agent is installed in the cluster. The coverage of this job is in ARMO, under GitHub Actions',
    summary: ':warning: This runner is a Kubernetes pod. The step could not check if the ARMO node-agent is installed in the cluster. See the coverage of this job in ARMO, under GitHub Actions.',
  };
}

module.exports = { isKubernetesRunner, findNodeAgent, describe };
