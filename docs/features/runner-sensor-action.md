---
type: reality
status: active
owner: armosec
scope: repo
related_code:
  - action.yml
  - src/main.js
  - src/post.js
  - src/host.js
  - src/package.js
  - src/report.js
  - src/docker.js
  - src/identity.js
  - src/cluster.js
  - src/pod.js
---

# armo-protection (the runner sensor action)

## Purpose

A user adds this action as the first step of a job on a GitHub-hosted Linux runner. It starts
the ARMO host agent on the runner VM and tells ARMO that the step ran. It never fails the job.
The sensor runs as a binary on the host in both job types; there is no sensor image.

## What each step does

| Step | File | What it does |
|---|---|---|
| Main | `src/main.js` (`runMain`) | Checks the inputs (an error names the missing value), the runner and `api-url`. Starts the package download. Sends "start attempted" (`launch`). Prepares the host start in parallel with the download. Starts the agent on the host as the systemd unit `armo-sensor`. Waits until it is ready and alive. One deadline covers all of it (`start-timeout`, default 45 s). Outputs `status` (`protected`, `partially-protected`, `not-protected`, `skipped`), `reason` and `missing-signals`, and a summary line |
| Post | `src/post.js` (`runPost`) | Reads the unit state. Stops the unit: systemd sends the job-end signal (`SIGUSR1`) to the agent and never restarts a stopped unit. Waits up to 5 s for the last flush, then deletes the key folder and any staging folder that a killed start left behind. Sends the "job end report" (`report`), with `sensor.restarts` when the unit restarted. The report takes the sensor state from one fresh `systemctl show` reading that the end script makes right before the stop request (`unit.final`), not only from the mirror's copy, which can be up to 2 s old. So a crash in the last seconds of the job is reported as `exited`, and `running` means "ran until the job end"; the log line says it in those words. When the end script cannot run, the mirror's copy is used. Warns in the job summary when the sensor did not run for the whole job or restarted |

The post step runs with the default post condition, so it also runs when the job fails. The
action is the first step, so its post step runs last. A watchdog ends the main step at its
deadline plus 5 s and the post step at 20 s, with exit code 0.

## One delivery way: the binary, as a systemd unit on the host

`src/host.js` writes one start script (`startScript`) for both job types. It installs the
binary and its two configuration files, moves the key and the agent's environment into
`/run/armo-key` (root-only, 0400), and starts two units:

| Unit | What |
|---|---|
| `armo-sensor` | The agent. `Restart=on-failure`, but not after the job-end signal (`RestartPreventExitStatus=SIGUSR1`). A stop sends `SIGUSR1` to the main process only (`KillMode=mixed`, `KillSignal=SIGUSR1`) and kills what is left after 5 s (`TimeoutStopSec=5`). Its only environment is the env file; its log is root-only |
| `armo-sensor-mirror` | Copies the unit state (`systemctl show`), the agent's status file and a "log ready" marker into the work folder, so the action reads the same files on both job types. Every 0.1 s during the start (the action polls them every 0.1 s too); every 2 s once the status file holds a final state or after 300 rounds. The unit state file is rewritten only when the reading changes. Each round starts processes that the agent sees as events, so the slow rounds keep the mirror's own share of the agent's work small |

How the start script reaches the host:

| Job | Way |
|---|---|
| Plain job | `sudo -n /bin/sh start.sh` (`sudoRunner`) |
| `container:` job | The Docker socket launcher (`launcherRunner`): one container from the job's own image, as root, privileged, in the host PID namespace, with the host's root mounted read-only. It runs the host's own `nsenter` through the host's dynamic loader, then `sh start.sh` in the host's namespaces. So the job image needs no `sh` or `nsenter`. If that fails, it tries the image's own `nsenter` |

Start-up time: the main step creates the launcher container while the package downloads
(`prepare` in `launcherRunner`), and only starts it when the package is ready. The start script
moves the binary into place (no copy), starts the units with `systemd-run --no-block`, and skips
`systemctl stop` when no unit exists yet; it takes about 50 ms. The step logs one timing line
(seconds from the step start per phase, and the start script's milliseconds per part) and, in a
`container:` job, the launcher way with its Docker call times. Measured 2026-12-02: step start to
ready 1.8 to 2.2 s on plain jobs and 2.8 to 3.7 s on `container:` jobs.

Root writes into the work folder (the mirror files, `end.result`, `start.times`) go through the
shell function `put`: a new root-owned folder inside the work folder, the file written there,
then a rename over the name. So a link that job code plants in the folder is replaced, never
written through. The mirror also never reads a file in the work folder: it checks the state in
the root-owned source, and it copies the status file when the source is newer than a marker under
`/run` (not newer than the copy, whose time job code can change). The start and end scripts first enter the real work folder (`cd -P`, then
`pwd -P` must equal it) and use relative names only. The start script moves the six job-side
files (the package files, the key, the env file and the mirror script) into a root-only staging
folder under `/usr/sbin`, checks there that each is a regular file and that the binary's sha256
equals the one the action computed while it unpacked it, and only then changes owner and mode
and moves them into place. A failed check exits 3 (reason `binary-download-failed`); a moved
work folder exits 4. In a `container:` job the
launcher runs the host script through a small wrapper that never passes on exit codes 126 or 127,
so those two codes always mean "the launcher could not run", and the fallback never runs a
script twice.

The work folder is `RUNNER_TEMP/armo-sensor-<random part of the unit ID>`, a new one for each job
(`workDirOf`): a `container:` job leaves a folder that belongs to root, and a plain job of the same
runner could not write in it. The post step removes the folder. The start script removes folders that
a killed job left (`OLD_FOLDERS`). When a job step deleted the temp folder, the post step makes the
work folder again, so the end script still stops the sensor and deletes the key. In a `container:` job
the action finds the host path of the folder from the Docker API (`inspectSelf`: the job container's mounts).

## A machine that stays: one sensor, one job

A machine has one sensor, and it belongs to one job. Before anything else, the start script claims the
machine (`claimLines`): it writes the job's work folder and the `Runner.Worker` processes that run at that
moment (process number and start time) into `/run/armo/runner-sensor/owner`.

| The owner file names | The start script |
|---|---|
| Nobody | Claims the machine and starts the sensor |
| A job of another runner, and one of these processes still runs | Exit 8, nothing is changed. The job is `not-protected`, and the message says that another job runs. The first job keeps its sensor |
| A job of another runner, and none of these processes runs, or only as a zombie (the runner was killed) | Stops the old sensor and starts a new one |
| The same temp folder: an earlier job of this runner, or this job | Stops the old sensor and starts a new one |

The end script stops only the sensor that its own job owns, then removes the owner file. The start and the end
run under one lock (`flock`), so a start waits for the last flush of a job that ends. The launcher container
has a name per runner, because several runners can use the same Docker.

## The package

`src/package.js` downloads (or reads, for tests) the package, checks its sha256 and unpacks it
in one stream, in Node: zstd (`.tar.zst`) or gzip. The job image needs no zstd or tar. Only
regular files and folders unpack; a link, a device or a path outside the folder fails the start.
The release pins the package per CPU type in `sensor-artifact.json` (`binary.<x64|arm64>`:
`url`, `sha256`, `format`). It pins runner package v0.0.691 from the public package host
(`package-distribution.armosec.io/host-agent/runner/<tag>/`), so a runner needs no token to
download it. The test-only input `sensor-package` still lets a test pass another package. The
manual workflow `update-sensor-pin` moves the pin to a
public runner package release; it runs the unit tests and starts `ci.yml` and `release-gate.yml`
on its pull request branch, because a pull request opened with `github.token` starts no
`pull_request` workflow. The release gate starts ARMO's coverage gate (a workflow in a
separate test repository) with the new package and fails when any of the five runner labels is
not protected. It fails too when its tag is not the tag that `sensor-artifact.json`
pins on that commit. The same job (`release-gate`) also runs on every pull request to main, so the
required check never waits on a pull request that the pin workflow did not open: it passes at once
when `sensor-artifact.json` is the same as on the base branch, and runs the gate when the pull
request changes it. It needs an org GitHub App with Actions read and write on the test repository
only (variable `GATE_APP_ID`, secret `GATE_APP_KEY`); each run makes a one-hour token from it with
`actions/create-github-app-token`. It also needs the required check `release-gate` on main.

## Liveness

The agent's `ready` waits for its detection rules, at most 5 s. When the status file says
`rulesLoaded: false` (the limit fired), the step warns and the summary notes that detection may
be incomplete for the first seconds. The agent's `ready` also waits for its signal self-test (at
most 10 s), and the status file carries the result as `signals` (`ok` or `missing` for exec,
open, connect and dns). When a signal is `missing`, the step does not say `protected`: `status`
is `partially-protected`, `reason` is `signals-missing`, `missing-signals` names them, and a
warning and the summary say which signals do not work. An agent that writes no `signals` gives
`protected`, as before. "Ready" needs the unit active and the agent ready (status file `ready`, or for an agent without
runner mode its log line `started open tracing`). The post step reads the unit again: an active
unit is `running`, a stopped one is `exited` with its exit status. `NRestarts` above 0 gives a
warning and `sensor.restarts` and `sensor.lastRestartAt` in the report (additive fields), and a
job summary line with the count and the time. The agent raises no alert when it is killed, so a
restart is the only sign of a kill on the runner. The time comes from the unit's
`ExecMainStartTimestampMonotonic` (the current agent process start), which the mirror turns into
wall-clock time.

## The interface to the agent

The env file holds only: `ARMO_RUNNER_MODE`, `ARMO_UNIT_ID`, `ARMO_CI` (the `ci` block as JSON),
`ARMO_DELIVERY_MODE` (`binary`), `ARMO_SENSOR_REF`, `ARMO_ACTION_STARTED_AT`, `ARMO_KEY_FILE`,
`ARMO_STARTUP_GRACE` (5 s, a safety limit: the agent is ready when its first process scan is
done), and what the host agent reads today: `NODE_NAME`, `CUSTOMERGUID`, `API_URL`,
`CONFIG_DIR`, `QUEUE_DIR`. The test-only input
`key-in-env` also writes the key as `X_API_KEY`, for agent builds that cannot read the key file.

## Messages

Both messages go to `POST /cloud/v1/monitoredUnits` on the report receiver, found by service
discovery of `api-url`. `api-url` must be an ARMO API host (`apiHostAllowed`:
`api.armosec.io`, or a region such as `api.us.armosec.io`) and the receiver an ARMO host, both over https, with no redirect. One try and one retry inside 10 seconds. HTTP
401, 402 and 403 stop the action: the sensor does not start and nothing more is sent.

## Start or skip

| Case | Result |
|---|---|
| `account-id` and `access-key` both empty (a fork pull request, Dependabot) | Notice, nothing sent, `reason` `no-credential` |
| One of them empty | Warning that names the empty input |
| `api-url` not allowed | Warning that names the value. Nothing sent |
| A self-hosted runner in a Kubernetes pod (ARC) | `skipped-unsupported`, with `reason` from the node-agent check below, unless the sensor starts in the pod |
| Not Linux, or `RUNNER_ENVIRONMENT` is not `github-hosted` (`self-hosted` is accepted when `allow-self-hosted: true`) | `skipped-unsupported`, a notice |
| In a container without the Docker socket (the `ubuntu-slim` shape) | `skipped-unsupported`, a notice that says to move the job |
| `enabled: false` | `skipped-disabled` |
| No package pinned, a bad checksum, a broken package | `never-started`, `binary-download-failed` |
| Plain job without `sudo -n` | `never-started`, `unknown` (the message format has no code for it; the warning says that passwordless sudo is missing) |
| Self-hosted machine where another job uses the sensor | `never-started`, `unknown`. The message says that another job runs. Nothing is changed |
| Self-hosted runner on a machine with the ARMO host agent installed (`host-agent.service`) | `never-started`, `unknown`. Nothing is installed: the sensor uses the same paths as the host agent |
| `container:` job: the Docker socket does not answer, or the launcher fails | `never-started`, `docker-missing`, with the launcher error |

## Runner pods on Kubernetes (ARC)

The ARMO node-agent monitors runner pods from the node, in Kubernetes mode and in dind mode. A
second sensor would raise a second incident for each attack, so the step starts none. It only
checks if the node-agent is installed (`src/cluster.js`): a self-hosted Linux runner with
`KUBERNETES_SERVICE_HOST` asks the cluster DNS for `node-agent.kubescape.svc.<cluster domain>`, the
Service that the ARMO Helm chart creates with the node-agent. The cluster domain comes from the
search list in `/etc/resolv.conf`. This needs no permission in the cluster.

| Lookup | `status` | `reason` |
|---|---|---|
| The name exists | `skipped` | `node-agent` |
| DNS says that it does not | `skipped` | `node-agent-not-found` |
| No clear answer in a few seconds, or the pod does not use the cluster DNS | `skipped` | `node-agent-unknown` |

In a dind pod with `allow-self-hosted: true`, only the first row skips. In the other two the sensor
starts in the pod (below). When the answer is not clear, a notice says so: if the node-agent is
installed after all, an attack can show two incidents.

The notice and the job summary say which one it is. The check says that the node-agent is
installed, not that it monitors this job: the node-agent reports each job itself, and ARMO shows
that coverage. The `launch` message is `skipped-unsupported`; coverage that the node-agent reports for the job wins over it.

With no node-agent and no Docker in the pod (no socket, no `DOCKER_HOST`), only the node-agent can protect the job. The
`launch` message then also has `unit.attributes.unsupported: arc-kubernetes-no-agent`, so that ARMO can ask for the
node-agent. It is not sent when the lookup gives no clear answer. It says that the name was not found, so it is also sent
for a node-agent in another namespace: ARMO must let the node-agent's own report of the job win.

Limits: a node-agent in a namespace other than `kubescape` is `node-agent-not-found`; one that is
installed but down, or that excludes the runner's namespace or node, is still `node-agent`.
A `container:` job in dind mode does not get the cluster's variables, so the step knows the pod from
its Docker daemon (below). Without a Docker socket it gets the notice for other self-hosted runners.

### The sensor in a dind pod

Without the node-agent and with `allow-self-hosted: true`, the step starts the sensor inside a
`containerMode: dind` pod (`src/pod.js`). The cluster needs no change.

1. `GET /info` on the Docker socket must describe the pod's own daemon (`isPodDaemon`): the daemon
   says that it runs in a container, and its name is the pod's host name (in a `container:` job, the
   runner's name). The Docker of a node, mounted into the pod, is refused. A `container:` job on such
   a Docker looks like one on a VM, so there the start script checks the host: on a Kubernetes node
   (a kubelet in the host's PID namespace) it installs nothing, and the job is `not-protected`.
2. The step imports an empty image and creates one privileged container, `armo-sensor`. It enters the
   dind container with that container's own busybox. No image is downloaded. If PID 1 is not the dind
   container's own (a pod with `hostPID` or `shareProcessNamespace`), it stops and runs nothing. The
   job is `not-protected`, and the message names these two pod settings. A pod with `hostPID` normally
   does not get here: Docker does not report itself as `(containerized)` there, so the step skips with
   the node-agent result above.
3. `podScript` makes the same checks as the host start script (`installLines`), then supervises the
   sensor, because the pod has no systemd: it restarts it after a failure, copies the state files, and
   at the job end sends SIGUSR1, waits up to 5 s and deletes the key.
4. `ARMO_POD_MNTNS` gives the sensor the mount namespace of the runner container. The sensor drops the
   events of other pods. A sensor binary without that variable is not started (`hasPodMode`).

Limits: a job step can use the pod's Docker to read the key or stop the sensor. The post step reports a
stop as monitoring that ended early, and deletes the key. The dind image must have busybox and musl (`docker:dind`, the default).
A pod whose work folder is not at the same path in both containers is not monitored.

## Known limits

- GitHub runs no JavaScript action in an Alpine job container on an arm64 runner, or in a
  distroless job container. The step cannot run there; `continue-on-error` keeps the job green.
- In a `container:` job the runner rewrites host paths in the saved step state into container
  paths, so the post step asks the Docker API for the host path again (`inspectSelf`).
- On a machine with several runners, a job that runs next to a monitored one is not monitored itself, but the
  sensor sees the whole machine: an incident from its steps can name the monitored job.
- All jobs of such a machine need a version of the action with the claim. An older version still stops the sensor
  of another job.
- After a killed runner, the sensor and the key stay until a later job replaces them, or a reboot. The owner file
  lists the processes of all runners, so a job of another runner that was already there at the claim must end
  first. Until then, new jobs of the other runners are `not-protected`.
- Job code with sudo, or with a Docker socket (a `container:` job or a dind pod), is root on the host or in the pod. It
  can read the key and stop the sensor. Use the limited agent key.

## Tests

`test/` (run with `node --test 'test/**/*.test.js'`): the package stream (zstd, gzip, checksum,
links refused), the host scripts and the launcher body, the mirror reading, and the main and
post steps for: plain job, `container:` job, no socket, launcher failure, no sudo, host start
failure, no package, bad checksum, input checks, bad credential, no network, unsupported runner,
a Kubernetes runner pod with and without the node-agent, the sensor in a dind pod (`test/pod.test.js`), disabled, start-up deadline, a restart, a sensor that stops, an agent that does not exit after
the job-end signal, a machine that another job uses, and a job that deleted the temp folder.
