---
type: reality
status: active
owner: armosec
scope: repo
origin_project: shared-designs-and-docs/projects/epics/github-runners-protection/action-design.md
related_code:
  - action.yml
  - src/main.js
  - src/post.js
  - src/report.js
  - src/sensor.js
  - src/docker.js
  - src/identity.js
---

# Runner sensor action

## Purpose

A user adds this action as the first step of a job on a GitHub-hosted Linux runner. It starts
the ARMO host agent on the runner VM and tells ARMO that the step ran. It never fails the job.
It follows the action design (`action-design.md` in the epic folder of the docs hub) and the
wire format of the sensor-backend contract, section 16.

## What each step does

| Step | File | What it does |
|---|---|---|
| Main | `src/main.js` (`runMain`) | Checks the runner, the credential and `api-url`. Sends "start attempted" (`launch` entry). Loads or pulls the image, creates the container, copies the key file into it, starts it, and waits until the agent is ready. One deadline covers all of it (`start-timeout`, default 45 s). Writes outputs `status` and `reason`, and a summary line |
| Post | `src/post.js` (`runPost`) | Reads the agent's state. When the agent runs: sends the job-end signal (`SIGUSR1`) and waits up to 5 s for its last flush (`jobEnd`). Deletes the container and the key volume (`cleanup`). Sends the "job end report" (`report` entry). Warns in the job summary when the sensor did not run for the whole job |

The post step runs with the default post condition, so it also runs when the job fails. The
action is the first step, so its post step runs last. A watchdog ends the main step at its
deadline plus 5 s and the post step at 20 s, with exit code 0.

## Image or binary, per job type

| Job | Delivery |
|---|---|
| `container:` job (the step runs in a container) | The image, through the Docker Engine API |
| Plain job, a binary package is pinned for the CPU type, and `sudo -n` works | The sudo binary (`src/binary.js`) |
| Plain job otherwise | The image, through the Docker Engine API |

Reason (plan 23.12, action design D2): start-up is the same, but the image adds a load of 6 to
17 s, and the binary keeps the agent and the key away from the `docker` group. The input
`delivery` (`auto`, `image`, `binary`) forces a way.

The release pins its sensor artifact in `sensor-artifact.json`: `image` (with digest) and
`binary.<x64|arm64>` (`url` and `sha256`). A binary package is a tar.gz with `host-agent`,
`config.json` and `ig-config.yaml`. Until the sensor stream publishes one, the file has no
binary entry, so every plain job uses the image.

How the binary runs (`start` in `src/binary.js`): download over https, check the sha256, unpack,
install with `sudo -n`, write the key file `/run/armo-key/access-key` (0400) and the agent's
environment `/run/armo-key/agent.env` (0400) through stdin, then `sudo -n setsid -f` starts the
agent with only that environment. No value goes on a command line. The agent's PID goes to
`/run/armo/runner-sensor/agent.pid`, its log to a root-only file. The post step sends `SIGUSR1`
to that PID, waits up to 5 s, and deletes `/run/armo-key`.

## Docker Engine API, no CLI

`src/docker.js` talks to the Docker Engine API on the unix socket. A `container:` job image often
has no `docker` CLI, and host paths in the container body are resolved on the host, so the same
code works on a plain job and in a `container:` job. The key file goes in with the archive API
(`tarOneFile`), and the status file comes out with it (`untarFirstFile`).

`createBody` in `src/sensor.js` holds the container settings: privileged, host PID, host network,
read-only root, an init process (so the agent gets the job-end signal), no restart policy (a
restart would hide a crash), the documented host mounts, `/run/armo` from the host for the status
file, and the volume `armo-sensor-key` for the key file.

## The interface to the agent

The agent gets only these variables. Nothing is inherited from the job, so `INPUT_*` values and
the runner token never reach it.

| Variable | Value |
|---|---|
| `ARMO_RUNNER_MODE` | `github-hosted` |
| `ARMO_UNIT_ID` | The `unit.id` of the contract (`makeUnitId` in `src/identity.js`) |
| `ARMO_CI` | The `ci` block as JSON (`readCiIdentity`) |
| `ARMO_DELIVERY_MODE`, `ARMO_SENSOR_REF` | `image`, and the image digest or ID |
| `ARMO_ACTION_STARTED_AT` | Start of the main step, RFC 3339 |
| `ARMO_KEY_FILE` | `/run/armo-key/access-key`, root-only (mode 0400) |
| `ARMO_STARTUP_GRACE` | `2s` |
| `NODE_NAME`, `CUSTOMERGUID`, `API_URL` | Read by the host agent today |

Readiness: the agent's status file `/run/armo/runner-sensor/status.json` (`state` `ready` or
`error`). An agent without runner mode writes no status file; then the action waits for its log
line `started open tracing`. The test-only input `key-in-env` also passes the key as `X_API_KEY`,
for agent test builds that cannot read the key file.

## Messages

Both messages go to `POST /cloud/v1/monitoredUnits` on the report receiver, found by service
discovery of `api-url`. `api-url` must be an ARMO API host (`apiHostAllowed`: `api.armosec.io`
and its `api-<name>` variants) and the receiver must be an ARMO host, both over https, with no
redirect. One try and one retry inside 10 seconds. HTTP 401, 402 and 403 stop the action: the
sensor does not start and nothing more is sent. Logs show only error codes (`errorCode`).

## Start or skip

| Case | Result |
|---|---|
| Not Linux, or `RUNNER_ENVIRONMENT` is not `github-hosted` | `skipped-unsupported`, a notice |
| In a container with no Docker socket (the `ubuntu-slim` shape) | `skipped-unsupported`, a notice that says to move the job |
| `enabled: false` | `skipped-disabled` |
| No `account-id` or `access-key` (a pull request from a fork) | Nothing is sent and nothing starts. Notice, `reason` `no-credential` |
| `api-url` not allowed | Nothing is sent and nothing starts. Warning |
| Docker does not answer | `never-started`, `docker-missing` |
| `delivery: binary` and no binary package pinned | `never-started`, `binary-download-failed` |
| `delivery: binary` and no `sudo -n` | `never-started`, `unknown` |

## Known limits

- No binary package is published yet (`sensor-artifact.json` has no binary entry), so plain jobs
  use the image until the sensor stream ships one.
- When the binary is chosen and its download or start fails, the action does not try the image
  next. The job shows "not protected" with the reason. A second try would spend the start-up
  deadline twice.
- The agent's key file, status file and job-end signal need runner mode in the agent. Until then
  the test workflow uses `key-in-env`, readiness comes from the log line, and `SIGUSR1` stops the
  agent without a flush.
- A second use of the action in one job fails to start (the container name is in use) and fails
  open.

## Tests

`test/` (run with `node --test 'test/**/*.test.js'`) uses a fake Engine API (`fakeEngine` in
`test/helpers.js`). It covers the tar format, the container body, the key file, readiness from the
status file and from the log line, the job-end signal, cleanup, the allow-list, and the main and
post steps for: the normal path, no Docker, no socket, binary delivery, no network, bad
credential, no credential, unsupported runner, the `ubuntu-slim` shape, a `container:` job,
disabled, a sensor that exits, a missed deadline, and an agent that does not exit after the
job-end signal.
