---
type: reality
status: active
owner: armosec
scope: repo
origin_project: shared-designs-and-docs/projects/epics/github-runners-protection/sensor-backend-contract.md
related_code:
  - action.yml
  - src/main.js
  - src/post.js
  - src/report.js
  - src/sensor.js
  - src/identity.js
---

# Runner sensor action

## Purpose

A user adds this action as the first step of a job on a GitHub-hosted Linux runner. It starts
the ARMO host agent on the runner VM and tells ARMO that the step ran. It never fails the job.

## What each step does

| Step | File | What it does |
|---|---|---|
| Main | `src/main.js` (`runMain`) | Reads the job identity, decides start or skip, sends the "start attempted" message (`launch` entry), starts the sensor image through the Docker socket, waits until the sensor is ready |
| Post | `src/post.js` (`runPost`) | Reads the sensor container state. When the sensor runs: waits `end-grace-seconds` (default 2), then stops it with `docker stop --time <flush-timeout-seconds>` (default 5) so it sends its last events (`stopContainer`). Then sends the "job end report" (`report` entry) and writes a warning to the job summary when the sensor did not run for the whole job |

The post step runs with the default `post-if`, so it also runs when the job fails. The action is
the first step, so its post step runs last, after the post steps of the other actions.

Why the stop: the agent spike found that an event in the last second of a job was lost in 2 of
4 jobs. `docker stop` sends SIGTERM, which starts the agent's bounded last flush (contract
section 16.5), and kills the agent when the time limit ends. A failed stop gives a warning; the
report is still sent.

## Messages

Both messages go to `POST /cloud/v1/monitoredUnits` on the report receiver. The action finds the
receiver URL from service discovery of `api-url` (`discoverReceiver` in `src/report.js`): the
`event-receiver-http` value. The key goes in the `X-API-KEY` header and the account ID in the
`customerGUID` query parameter, as the agent's own sender does. The envelope has
`sender: action`, `intervalSeconds: 0` and no `clusterName`.

| Entry | `reason` | When |
|---|---|---|
| `launch` | `starting`, `skipped-unsupported`, `skipped-disabled` | Main step, before the sensor starts |
| `report` | `job-end`, with `sensor.state` `running`, `exited`, `never-started` or `not-launched` | Post step |

`unit.kind` is `host-job`. `unit.id` is `github:<repositoryId>:<runId>:<attempt>:<runnerName>:<16 random hex>`
(`makeUnitId` in `src/identity.js`). The `launch` entry has the full `ci` block; the `report`
entry has the key fields only (`keyOnly`).

Delivery (`send` in `src/report.js`): one try and one retry inside 10 seconds. HTTP 401, 402 and
403 stop all sending for the job. The API and the receiver must be `https`, because the key is in
a header. Logs show only error codes, never a raw fetch message (`errorCode`).

Fail open: `src/main.js` and `src/post.js` install `uncaughtException` and `unhandledRejection`
handlers before any `require`, and always end with exit code 0.

## Start or skip

| Case | Result |
|---|---|
| Not Linux, or `RUNNER_ENVIRONMENT` is not `github-hosted` | `skipped-unsupported`, a notice |
| The job runs in a container and has no Docker socket (the `ubuntu-slim` shape) | `skipped-unsupported`, a notice |
| `enabled: false` | `skipped-disabled` |
| No `account-id` or `access-key` (a pull request from a fork) | Nothing is sent and nothing starts. The post step writes a notice to the job summary |
| No Docker daemon | `launch` with `starting`, then `never-started` with reason `docker-missing` |
| ARMO rejects the credential (401, 402, 403) on the `launch` | The sensor does not start. `never-started` with reason `no-credential`. Nothing more is sent |
| No answer from ARMO (network) | The sensor still starts. Nothing is reported |

## How the sensor starts

`startContainer` in `src/sensor.js` runs the host agent image with the documented flags of the
host agent container image (privileged, host PID, host network, read-only root), container name
`armo-sensor`, with no restart policy: one agent run serves one job, and a restarting container
would hide a crash. The action uses one sensor per job; a second use of the action in the same
job fails to start (name in use) and fails open. The image comes from `sensor-image` (pinned by digest) or from
`sensor-image-archive` (a `docker save` archive, for test builds).

Values pass to the container by name (`-e NAME`), so no value is on the command line. The
container gets the agent's variables (`NODE_NAME`, `CUSTOMERGUID`, `X_API_KEY`, `API_URL`), the
GitHub job variables, and these runner mode inputs: `ARMO_RUNNER_MODE`, `ARMO_UNIT_ID`,
`ARMO_DELIVERY_MODE`, `ARMO_SENSOR_REF`, `ARMO_ACTION_VERSION`, `ARMO_CHECK_RUN_ID`. An agent
without runner mode ignores them.

Readiness: the action waits for the agent log line `started open tracing`
(`DEFAULT_READY_PATTERN`), up to `start-timeout-seconds`. After the limit the job continues and
the sensor keeps starting.

## Known limits

- The access key is in the container's environment, so a later step with the Docker socket can
  read it with `docker inspect`. The contract asks for a root-only file instead. That needs the
  agent's runner mode to read the key from a file.
- The sudo binary fallback for a runner with no Docker is not built. Such a runner reports
  `docker-missing`.
- Readiness uses a log line. It changes to the agent's status file when runner mode writes one.

## Tests

`test/` (run with `node --test`): identity and unit ID, message shapes, delivery and the
stop on a rejected credential, Docker arguments, and the main and post steps for: the normal
path, no Docker, no network, bad credential, no credential, unsupported runner, `ubuntu-slim`
shape, disabled, a sensor that exits, and a failed image pull.
