# ARMO runner sensor action

Starts the ARMO runtime sensor on a GitHub-hosted Linux runner. ARMO then monitors the job and
raises incidents that name the job. The step never fails the job.

Status: early test build. It runs against the ARMO dev environment only.

## Use

Add the step as the **first step** of the job. Steps that run before the sensor is ready are
not monitored.

```yaml
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: armosec-token-health-st/runner-sensor-action@<commit SHA>
        with:
          account-id: ${{ secrets.ARMO_ACCOUNT_ID }}
          access-key: ${{ secrets.ARMO_ACCESS_KEY }}
          check-run-id: ${{ job.check_run_id }}
      - uses: actions/checkout@v4
      # your steps
```

Pin the action by commit SHA.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `account-id` | - | ARMO account ID. Store it as a secret |
| `access-key` | - | ARMO agent access key. Store it as a secret |
| `api-url` | `api.armosec.io` | ARMO API host |
| `sensor-image` | - | Sensor image, pinned by digest |
| `sensor-image-archive` | - | Path to an image archive, for test builds |
| `check-run-id` | - | Pass `${{ job.check_run_id }}` |
| `enabled` | `true` | `false` turns the sensor off and still reports that the step ran |
| `wait-for-ready` | `true` | Wait until the sensor is ready |
| `start-timeout-seconds` | `60` | Longest wait for the sensor |

Outputs: `unit-id`, `sensor-state` (`running`, `exited`, `never-started`, `not-launched`).

## Supported runners

GitHub-hosted Linux runners with Docker. The action skips Windows, macOS, self-hosted runners
and `ubuntu-slim`, with a notice.

## Limits

- A pull request from a fork gets no secrets. The sensor does not run there.
- Do not run this step on fork code in a `pull_request_target` workflow: that workflow gets the
  secret.
- Job code with root can read the access key and stop the sensor. Use the limited agent key.

Details: [docs/features/runner-sensor-action.md](docs/features/runner-sensor-action.md).
