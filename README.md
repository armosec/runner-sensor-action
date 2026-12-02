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
        continue-on-error: true
        timeout-minutes: 2
        with:
          account-id: ${{ secrets.ARMO_ACCOUNT_ID }}
          access-key: ${{ secrets.ARMO_ACCESS_KEY }}
      - uses: actions/checkout@v4
      # your steps
```

Pin the action by commit SHA. `continue-on-error` and `timeout-minutes` make sure that even a
problem outside the action's code cannot fail or hold the job.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `access-key` | - | ARMO agent access key. Store it as a secret |
| `account-id` | - | ARMO account ID. Store it as a secret |
| `api-url` | `api.armosec.io` | ARMO API host of your region. Only ARMO API hosts are allowed |
| `enabled` | `true` | `false` turns the sensor off and still reports that the step ran |
| `delivery` | `auto` | `auto`, `image` or `binary` |
| `start-timeout` | `45` | Seconds for the whole step, including the wait until the sensor is ready |
| `check-run-id` | the job's ID | Leave the default |
| `sensor-image` | - | Sensor image, pinned by digest |
| `sensor-image-archive`, `key-in-env` | - | Test only |

Outputs: `status` (`protected`, `not-protected`, `skipped`), `reason`, `unit-id`.

## Supported runners

GitHub-hosted Linux runners with Docker, also `container:` jobs. The action skips Windows, macOS,
self-hosted runners and `ubuntu-slim`, with a notice.

## Limits

- A pull request from a fork gets no secrets. The sensor does not run there.
- Do not run this step on fork code in a `pull_request_target` workflow: that workflow gets the
  secret.
- Job code with root can read the access key and stop the sensor. Use the limited agent key.

Details: [docs/features/runner-sensor-action.md](docs/features/runner-sensor-action.md).
