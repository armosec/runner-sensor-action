# armo-protection

ARMO runtime protection for GitHub-hosted Linux runners. It starts the ARMO sensor on the
runner. ARMO then monitors the job and raises incidents that name the job. The step never fails the job.

## Use

In the ARMO platform, open the install guide of a GitHub-hosted runner and copy the
step from it. The guide fills in your account ID and the current release of this
action. Add the step as the **first step** of each job that you want to protect. Steps that run
before the sensor is ready are not monitored.

```yaml
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      # ARMO runtime protection. Keep this as the first step of the job.
      - uses: armosec/runner-sensor-action@<commit SHA> # <release>
        continue-on-error: true
        timeout-minutes: 2
        with:
          account-id: <your ARMO account ID>
          access-key: ${{ secrets.ARMO_ACCESS_KEY }}
      - uses: actions/checkout@v4
      # your steps
```

Store your ARMO agent access key (the install guide shows where to find it) as the repository or
organization secret `ARMO_ACCESS_KEY`. If your
account is in a region other than the default, the guide adds `api-url`.

Pin the action by commit SHA, as the guide does. `continue-on-error` and `timeout-minutes` make
sure that even a problem outside the action's code cannot fail or hold the job.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `access-key` | - | ARMO agent access key. Store it as a secret |
| `account-id` | - | ARMO account ID |
| `api-url` | `api.armosec.io` | ARMO API host of your region, for example `api.us.armosec.io` for the US. Only ARMO API hosts are allowed |
| `enabled` | `true` | `false` turns the sensor off and still reports that the step ran |
| `allow-self-hosted` | `false` | Experimental. `true` also starts the sensor on a self-hosted Linux runner (see Supported runners) |
| `start-timeout` | `45` | Seconds for the whole step, including the wait until the sensor is ready |
| `check-run-id` | the job's ID | Leave the default |
| `sensor-package`, `sensor-package-sha256`, `key-in-env` | - | Advanced, for ARMO support. Do not set |

Outputs: `status` (`protected`, `partially-protected`, `not-protected`, `skipped`), `reason`, `missing-signals`, `unit-id`. `partially-protected` means the sensor runs, but its start-up self-test did not see some signals (exec, open, connect, dns): `reason` is `signals-missing` and `missing-signals` names them, and the job summary and a warning say so.

## Supported runners

GitHub-hosted Linux runners, x64 and arm64. Plain jobs need `sudo` (standard on hosted
runners). `container:` jobs need the Docker socket (GitHub mounts it); the job image can be any
image. The action skips Windows, macOS, self-hosted runners (unless `allow-self-hosted` is true) and `ubuntu-slim` (the
single-CPU container runner), with a notice.

Self-hosted Linux runners are experimental: set `allow-self-hosted: true`. The runner needs the
same things as a hosted one: passwordless `sudo` and systemd for a plain job, or the Docker socket
for a `container:` job.

Runner pods on Kubernetes (Actions Runner Controller): the ARMO node-agent monitors them from the
node, so if it is installed in the cluster the step starts no second sensor (`status` `skipped`,
`reason` `node-agent`). Without the node-agent:

- `containerMode: dind`: with `allow-self-hosted: true` the step starts the sensor inside the pod,
  through the pod's own Docker daemon. Nothing changes in the cluster. The sensor reports only its
  own pod. The pod needs the default `docker:dind` image, with no `hostPID` or `shareProcessNamespace`.
- `containerMode: kubernetes`: the step cannot start a sensor, because the job runs in a pod with no
  privileges. Install the node-agent. `reason` is `node-agent-not-found` or `node-agent-unknown`.

On a machine that stays after the job, run one job at a time. While the sensor monitors one job, the step
starts no second sensor: a second job on the same machine is not monitored (`status` `not-protected`), and an
incident from its steps can name the first job. If a runner is killed, the sensor and its key stay on the machine
until a later job with this step replaces them, or a reboot. Jobs that ran at the moment of the kill must end first. On a machine that already has the ARMO host agent, the sensor does not start.
When the action cannot start the sensor, the job shows "not monitored" with the reason.

GitHub runs no JavaScript action in two kinds of `container:` jobs, so this step cannot run there:
an Alpine image on an arm64 runner, and a distroless image (no C++ runtime for GitHub's Node).
`continue-on-error: true` on the step keeps those jobs green.

If a secret is missing, the step names the missing input in a warning. Store the key as a
Dependabot secret too, so Dependabot runs are covered.

## Limits

- A pull request from a fork gets no secrets. The sensor does not run there.
- Do not run this step on fork code in a `pull_request_target` workflow: that workflow gets the
  secret.
- Job code with root can read the access key and stop the sensor. Use the limited agent key.

## Sensor package (maintainers)

`sensor-artifact.json` pins one release of the public runner package
(`https://package-distribution.armosec.io/host-agent/runner/<tag>/`) by URL and SHA-256 per CPU
type. To move the pin, run the manual workflow `update-sensor-pin` with the agent release tag. It
downloads both packages, checks them with the action's own code, writes the pin and opens a pull
request. The pin never moves by itself.

The current pin is runner package v0.0.691.

Details: [docs/features/runner-sensor-action.md](docs/features/runner-sensor-action.md).

## Security

Report a security problem privately, as [SECURITY.md](SECURITY.md) says. Do not open a public
issue.

## License

[Apache License 2.0](LICENSE).
