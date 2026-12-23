'use strict';
// A runner pod on Kubernetes (Actions Runner Controller): the ARMO node-agent monitors it from
// the node, so the step starts no sensor. This file finds out if the node-agent is installed.

const dns = require('node:dns');
const fs = require('node:fs');

// The Service that the ARMO Helm chart creates with the node-agent, in its default namespace.
const SERVICE = 'node-agent.kubescape';
const QUERY = { timeout: 1000, tries: 2 };

function isKubernetesRunner(env, platform) {
  return platform === 'linux' && env.RUNNER_ENVIRONMENT === 'self-hosted' && Boolean(env.KUBERNETES_SERVICE_HOST);
}

// "svc.cluster.local", from the pod's DNS search list. '' when the pod does not use the cluster DNS.
function serviceDomain(resolvConf) {
  const line = resolvConf.split('\n').filter((l) => /^search\s/.test(l)).pop() || '';
  return line.trim().split(/\s+/).slice(1).find((d) => d.startsWith('svc.')) || '';
}

// true: the node-agent's Service exists. false: the cluster DNS says it does not. undefined: no
// clear answer. This needs no permission in the cluster. The full name keeps the query inside the
// cluster DNS, and the resolver's own time limit ends it (dns.lookup cannot be stopped).
async function findNodeAgent({ readConf = () => fs.readFileSync('/etc/resolv.conf', 'utf8'), resolver = new dns.promises.Resolver(QUERY) } = {}) {
  try {
    const domain = serviceDomain(readConf());
    if (!domain) return undefined;
    await resolver.resolve4(`${SERVICE}.${domain}`);
    return true;
  } catch (err) {
    if (err && err.code === 'ENODATA') return true; // the name exists, with an IPv6 address only
    return err && err.code === 'ENOTFOUND' ? false : undefined;
  }
}

// What the step tells the user, by the result of findNodeAgent. `dind`: the pod has its own
// Docker daemon, so the step could start the sensor in it.
function describe(found, dind) {
  const c = describeCluster(found);
  if (found === true || !dind) return c;
  return {
    reason: c.reason,
    detail: `${c.detail}. To monitor this job without the node-agent, set allow-self-hosted: true: the step then starts the sensor in the runner pod`,
    summary: `${c.summary} To monitor this job without the node-agent, set \`allow-self-hosted: true\`: the step then starts the sensor in the runner pod.`,
  };
}

function describeCluster(found) {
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
      detail: 'this runner is a Kubernetes pod, and the ARMO node-agent was not found in the cluster (namespace kubescape). Install the ARMO Helm chart in the cluster to monitor its runners. If it is installed in another namespace, ignore this message',
      summary: ':warning: Not monitored by this step: this runner is a Kubernetes pod, and the ARMO node-agent was not found in the cluster (namespace `kubescape`). Install the ARMO Helm chart in the cluster to monitor its runners. If it is installed in another namespace, ignore this message.',
    };
  }
  return {
    reason: 'node-agent-unknown',
    detail: 'this runner is a Kubernetes pod, and the step could not check if the ARMO node-agent is installed in the cluster. The coverage of this job is in ARMO, under GitHub Actions',
    summary: ':warning: This runner is a Kubernetes pod. The step could not check if the ARMO node-agent is installed in the cluster. See the coverage of this job in ARMO, under GitHub Actions.',
  };
}

module.exports = { isKubernetesRunner, serviceDomain, findNodeAgent, describe };
