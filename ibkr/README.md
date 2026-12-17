# IBKR Flex Query for Swamp

`@lukkry/ibkr` runs a saved Interactive Brokers Flex Query. Its `fetch_report`
method stores the original report bytes in a native `application/xml` file under
the `report` output spec.

## Set up a saved query

In IBKR Client Portal, enable Flex Web Service, generate an access token, and
save a Flex Query with **XML** as its output format. Note the query ID,
including any leading zeros. The saved query controls the columns and the
default reporting period. The Swamp worker needs HTTPS access to
`ndcdyn.interactivebrokers.com`.

From an initialized Swamp repository, pull the extension from Swamp Club.

```sh
swamp extension pull @lukkry/ibkr
```

Use an existing vault. The examples use `default`. Run `swamp vault list` to see
the available vaults, and replace `default` throughout the examples if you use a
different one. The `vault put` commands prompt for the two values. Create one
behavior per saved query.

```sh
swamp vault put default flex-token
swamp vault put default flex-query-id

swamp behavior create @lukkry/ibkr daily-flex \
  --global-arg 'token=${{ vault.get("default", "flex-token") }}' \
  --global-arg 'queryId=${{ vault.get("default", "flex-query-id") }}'

swamp behavior run daily-flex fetch_report
```

The command uses the saved query's default period. To request a calendar range,
supply both dates in `YYYY-MM-DD` format. The start is inclusive and the end is
exclusive. The range must span 1–365 calendar days. This example fetches only
February 29.

```sh
swamp behavior run daily-flex fetch_report --input from=2024-02-29 --input to=2024-03-01
```

## Fetch and read a workflow's report

Create the workflow from your Swamp repository.

```sh
swamp workflow create flex-download
```

Open the YAML file at the path printed by the command. Keep its top-level `id:`
line and replace the rest of the file with the settings below. If you copy the
whole example, substitute the generated UUID for `<generated-workflow-id>`.

```yaml
id: "<generated-workflow-id>"
name: flex-download
version: 1
vaults:
  - default
jobs:
  - name: download
    steps:
      - name: fetch
        task:
          type: behavior
          behavior: daily-flex
          methodName: fetch_report
```

```sh
swamp workflow validate flex-download
swamp workflow run flex-download
```

After the run succeeds, read the latest stored `flex-report` for `daily-flex`.

```sh
swamp data query \
  'behaviorName == "daily-flex" && specName == "report" && name == "flex-report"' \
  --single --select content --json
```

To read a report from a specific run, add
`&& workflowRunId == "<run-id>" && version >= 0` to the query. The version
condition includes older versions that Swamp still retains.

For a byte-oriented consumer, read the file through the Swamp datastore with the
producing behavior and exact artifact reference. Swamp's CLI renders content for
inspection.

## Retention and version history

Each successful fetch writes a new version of `flex-report` for that behavior.
Swamp garbage collection keeps the seven most recent versions per artifact name
by default. The default lifetime is `infinite`, so those versions have no age
limit from the extension. Repository retention policies still apply.

For a separate version history, set `inputs.artifactName` to a different name.
You can also override retention on the workflow step. This example sets a
two-version limit and a seven-day lifetime for `Account_01-daily.xml`.

```yaml
- name: fetch
  task:
    type: behavior
    behavior: daily-flex
    methodName: fetch_report
    inputs:
      artifactName: Account_01-daily.xml
  dataOutputOverrides:
    - specName: report
      lifetime: 7d
      garbageCollection: 2
```

Names must be 1–255 ASCII characters, start with a letter or digit, and contain
only letters, digits, dots, underscores, and hyphens. Trailing dots and Windows
device names such as `CON.xml` are invalid.

With automatic garbage collection enabled, writing an eighth version can prune
the oldest version immediately. Control datastore access, encryption, and
backups for reports that contain account or transaction information.

## Fetch limits

| Optional global argument | Default    | Purpose                                                                         |
| ------------------------ | ---------- | ------------------------------------------------------------------------------- |
| `maxResponseBytes`       | `10000000` | Maximum bytes per HTTP response. Allow additional memory to validate XML.       |
| `fetchTimeoutSeconds`    | `120`      | Total fetch budget, including waits and retries.                                |
| `requestTimeoutSeconds`  | `30`       | Per-attempt budget, including the response body.                                |
| `pollIntervalSeconds`    | `7`        | Delay before the first poll and after a pending poll.                           |
| `maxPolls`               | `-1`       | Unlimited by count. Set a positive integer to cap polls.                        |
| `maxRetries`             | `1`        | Throttle retries per submission or poll. Set `0` to fail on the first throttle. |

IBKR's token rate limit is shared across jobs. HTTP 429 and IBKR code `1018`
trigger a backoff of at least 61 seconds if the retry and fetch budgets permit.
An HTTP 429 can request a longer wait through `Retry-After`. On a poll, code
`1019` means the report is still pending. Other upstream failures end the
invocation. Use Swamp run status and file metadata to track fetches.

## Development

From this directory, run `deno task check`, `deno task test`, and
`deno install --frozen`. The tests drive the public method with synthetic
responses and a simulated clock. Before proposing a release, use a signed-in
Swamp CLI to check the extension package from this directory. Point `--repo-dir`
to an initialized Swamp repository.

```sh
swamp extension quality ./manifest.yaml --extensions-dir . --repo-dir /path/to/swamp-repo
```
