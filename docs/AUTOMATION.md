# Use Harbor from a script or an AI agent

This page is all you need to drive a Harbor with a program: read what runs, install and change apps, and write an app
package. It works from Harbor 0.58.0 (`harbor --version`). A test runs the commands on this page, so they work as they are.

**In short, for an AI agent:**

- A person gives you a **token** and says what you may do with it. Never ask for the Harbor password.
- Every change takes two steps. A **plan** says what would happen and changes nothing. An **operation** does it.
- Some plans wait for a **person**. That is normal: tell them, and wait.
- Decide by `error.code` and `error.reason`, never by the text of a message.
- Harbor has no MCP server today. Use the HTTP API or the `harbor` command.

## Give the program a token

A person does this once, on the machine Harbor runs on. Log in first with `harbor login`; the next command asks for the
Harbor password again.

This token can look at Harbor and suggest changes. A person approves each change:

```sh
harbor tokens create my-agent --can read,plan --days 90 --file ~/harbor-agent.token
```

This one can also make changes on its own:

```sh
harbor tokens create my-script --can read,plan,operate --days 90 --file ~/harbor-script.token
```

Without a terminal: Settings → Account → *Scripts and AI agents*.

| Right | The program can |
|---|---|
| `read` | see apps, the store, backups, storage and notifications. No passwords, no logs |
| `plan` | make plans. Without `operate`, each one waits for a person |
| `operate` | approve its own plans, except [those that need a person](#what-always-needs-a-person) |

Then tell the program where the token is:

```sh
export HARBOR_TOKEN_FILE=~/harbor-agent.token
```

The `harbor` command uses it by itself. The variable `HARBOR_TOKEN` with the token in it works too. A token is a password:
keep it out of a repository, a log and the command line.

**The address** is `http://localhost:18000` on the machine itself. From another device it is the address of the Harbor
console: set `HARBOR_URL` to it, without a `/` at the end. Use one that starts with `https://`. Over `http://`, others in the
same network can read the token.

## See what is there

With the `harbor` command, which is on the machine Harbor runs on:

```sh
harbor --json list | jq '.[] | {id, name, runtime, readiness}'
harbor --json catalog | jq -r '.[] | select(.availability == "available") | .id'
```

The same over HTTP, from anywhere:

```sh
printf 'Authorization: Bearer %s\n' "$(cat "$HARBOR_TOKEN_FILE")" |
  curl -sS --fail-with-body -H @- "${HARBOR_URL:-http://localhost:18000}/v1/instances" |
  jq '.items[] | {id, name, runtime, readiness}'
```

An app works when `runtime` is `running` and `readiness` is `healthy`. In the API an installed app is an *instance*, and
its `id` is the `instanceId` of a plan.

## Install an app

This script works with both tokens. It needs `curl` and `jq`. Save it as `harbor-install.sh`:

```sh
#!/bin/sh
# Installs one app from the App Store and prints its address: sh harbor-install.sh <app id>
set -eu
app=$1
url=${HARBOR_URL:-http://localhost:18000}
token=$(cat "$HARBOR_TOKEN_FILE")

# One request; the answer goes into $answer. When Harbor refuses, print its error and stop.
# curl reads the token from stdin: everyone on a machine can see a command line.
request() {
  path=$1
  shift
  if ! answer=$(printf 'Authorization: Bearer %s\n' "$token" | curl -sS --fail-with-body -H @- "$@" "$url$path"); then
    printf '%s\n' "$answer" >&2
    exit 1
  fi
}
get() { printf '%s' "$answer" | jq -r "$1"; }

# 1. Plan. Nothing changes yet. With a name of its own, a second run is refused and does not install a second copy.
request /v1/plans -H 'Content-Type: application/json' \
  -d "$(jq -cn --arg app "$app" '{kind: "install", packageId: $app, name: $app}')"
plan=$(get .id)
get '(.changes + .warnings)[]' >&2

# 2. Approve. Either this token may do it, or a person has to.
if [ "$(get .approval.state)" = null ]; then
  request /v1/operations -H 'Content-Type: application/json' -H "Idempotency-Key: $plan" \
    -d "$(jq -cn --arg plan "$plan" '{planId: $plan}')"
  operation=$(get .operationId)
else
  echo "Plan $plan waits for a person. $(get .approval.why)" >&2
  operation=null
  while [ "$operation" = null ]; do
    sleep 10
    request "/v1/plans/$plan"
    case $(get .approval.state) in
      waiting) ;;
      approved) operation=$(get .approval.operationId) ;;
      replaced) plan=$(get .approval.replacedBy) ;;
      *) echo "Not approved: $(get .approval.state)" >&2; exit 3 ;;
    esac
  done
fi

# 3. Wait until it is done.
while :; do
  request "/v1/operations/$operation"
  case $(get .state) in
    succeeded) get .result.url; exit 0 ;;
    failed | needs_action | cancelled) get .error >&2; exit 1 ;;
  esac
  sleep 2
done
```

Run it:

```sh
sh harbor-install.sh memos
```

**Who may approve?** A plan with `"approval": null` is yours to approve, with an `operate` token. When `approval` is
there, a person has to: see [below](#when-a-person-has-to-approve).

**Read the plan before you approve it**, above all with an `operate` token, because then nobody else does. `changes`
says what will happen, and `warnings` what to think about.

**A plan can ask for something:**

- `secrets`: each one with `"ask": "required"` needs a value. Send the values with the approval:
  `{"planId": "…", "secrets": {"<id>": "<value>"}}`.
- `settings`: each one has a default. To choose another value, add `"settings": {"<id>": <value>}` in the same way.
- `permissions`: only a person can accept these.

**Passwords never go to a token.** Harbor often makes a password for a new app. A person sees it with
`harbor app-login memos --show`, or on the page of the app.

## When a person has to approve

The plan waits up to 24 hours. The person sees it on Home in the Harbor console, or in a terminal where they are logged
in (put the id of the plan where it says `PLAN`):

```sh
harbor tokens waiting
harbor tokens approve PLAN
harbor tokens decline PLAN
```

Meanwhile, ask for the plan again every few seconds: `GET /v1/plans/{id}`. `approval.state` says what happened:

| `approval.state` | Do this |
|---|---|
| `waiting` | Keep waiting |
| `approved` | Follow the operation in `approval.operationId`. While that is `null`, a backup runs first: keep asking |
| `declined` | Stop. The person said no |
| `expired` | Nobody answered, or there is nothing left to do. Ask the person before you plan it again |
| `replaced` | The app changed, or you asked again. Follow the plan in `approval.replacedBy` |

A token can have 10 plans waiting. It cannot take one back: if you asked for the wrong thing, tell the person to decline
it. Approving the deletion of an app asks the person for the Harbor password.

### What always needs a person

Also with `operate`, because the change could lose data or lower a protection:

- deleting an app with its data (`purge`), or restoring a backup;
- opening an app to the internet, or giving it more internet access than it had;
- accepting permissions or open ports, or giving an app a folder of the machine;
- installing an app without encryption;
- changing whether an app asks for a password.

Other things a token can never do: read passwords or logs, add packages, change settings of Harbor, restart the machine,
update Harbor. A person does those in Harbor.

After the machine restarts, encrypted apps stay locked until a person logs in. After Harbor itself restarts, they keep
running, but a new encrypted app also needs that login: you get `MACHINE_KEY_LOCKED`.

## Change an app

Send one of these to `POST /v1/plans`. The rest goes as in the script above. Put the app's own `id` in `instanceId`.

| To | Send |
|---|---|
| Start, stop or restart it | `{"kind": "restart", "instanceId": "ID"}` |
| Update it | `{"kind": "update", "instanceId": "ID"}`, when the app has `updateAvailable` |
| Remove it and keep its data | `{"kind": "remove", "instanceId": "ID"}` |
| Bring it back | `{"kind": "reinstall", "instanceId": "ID"}` |
| Change a setting | `{"kind": "configure", "instanceId": "ID", "settings": {"page-size": 50}}` |
| Limit its memory | `{"kind": "configure", "instanceId": "ID", "resources": {"memoryMiB": 512}}` |
| Give it an address on your tailnet | `{"kind": "expose", "instanceId": "ID", "via": "tailnet"}` |
| Delete it with its data | `{"kind": "purge", "instanceId": "ID"}`; always needs a person |

**In one step:** with `operate`, start, stop, restart, update, remove and reinstall work without a plan. Send this to
`POST /v1/operations`. Harbor puts it in the queue, also when the app is busy:

`{"action": {"kind": "restart", "instanceId": "ID"}}`

## Send it twice, get it once

`POST /v1/operations` needs a header `Idempotency-Key`: 8 to 128 letters, digits or `.` `_` `:` `-`. The id of the plan is a
good key.

- **No answer came?** Send the same request with the same key again. You get the same operation, with `created: false`.
- **A new action?** Use a new key. The same key for something else is refused with `IDEMPOTENCY_CONFLICT`.
- **Plans** need no key. A plan changes nothing. One that you may approve yourself ends after 15 minutes.

## Errors

Every refusal has this form, over HTTP and with `harbor --json`:

`{"error": {"code": "NAME_CONFLICT", "message": "…", "nextAction": "…"}}`

`details`, `operationId` and `planId` are there when they help. `nextAction` says what to do, in words for a person: show it to them.
An operation that failed has the same `code`, `message` and `nextAction` in its own `error`.

| `code` | HTTP | Do this |
|---|---|---|
| `UNAUTHENTICATED` | 401 | The token is wrong, ended or was revoked. Ask the person for a new one |
| `TOKEN_NOT_ALLOWED` | 403 | The token does not have this right, or only a person may do it. Do not try again |
| `INVALID_REQUEST` | 422 | Fix the request; `details` names the fields |
| `MALFORMED_JSON` | 400 | The body is not JSON. Fix the request |
| `NOT_FOUND` | 404 | Check the id |
| `NAME_CONFLICT` | 409 | An app with this name exists. Look at it, or choose another name |
| `SPACE_DECIDES` | 409 | The app's space decides its internet access or its Tailscale address. Ask the person to change the space |
| `BUSY` | 409 | The app is doing something else. Wait for `operationId`, then plan again |
| `STATE_CHANGED`, `PLAN_STALE` | 409 | Something changed after the plan. Make a new plan |
| `PORT_CONFLICT` | 409 | Another program took the port. Make a new plan |
| `PLAN_EXPIRED` | 410 | Make a new plan |
| `IDEMPOTENCY_CONFLICT` | 409 | The plan or the key was used before, and **this request did nothing**. Read the operation in `operationId`: if its `planId` is your plan, follow it. If not, the key was used for something else: send your request again with a new key |
| `MACHINE_KEY_LOCKED` | 409 | Ask the person to log in to Harbor once |
| `REVIEW_NEEDED` | 409 | A person has to look at it. Tell them |
| `INVALID_STATE` | 409 | Not possible now. Look at `reason`, and at the app |
| `RATE_LIMITED` | 429 | Wait. For plans: 10 already wait for a person |
| `DOCKER_UNAVAILABLE`, `STATE_UNAVAILABLE` | 503 | Try again in a minute. Then tell the person |
| `OPERATION_FAILED`, `READINESS_TIMEOUT` | | Harbor tried and it did not work. Tell the person; do not repeat it in a loop |

Treat a code you do not know by its HTTP status. `reason` is there when one code has several causes:

| `reason` | Means |
|---|---|
| `needs-harbor` | The app needs a newer Harbor |
| `home-locked` | The app is encrypted and locked. A person unlocks it |
| `folder-missing` | A folder on the machine does not exist |
| `disk-full` | The disk is full |
| `rolled-back` | The update failed and the old version runs again. In an operation, `result.rolledBack` is `true` |
| `checksum-mismatch` | A download was damaged. Harbor tries again later |
| `database-damaged` | Harbor's database is broken. A person has to [go back to a copy](OPERATOR_GUIDE.md#if-only-harbors-database-breaks-daily-copies) |

## The `harbor` command in a script

`harbor --json` prints one JSON document on stdout, also for an error. With an `operate` token this installs an app and
waits for it:

```sh
harbor --json install excalidraw --name excalidraw --yes | jq -r .result.url
```

With `--name`, a second run is refused with `NAME_CONFLICT`. Without it, a second run installs a second copy
(`excalidraw-2`).

Or in two steps, to look at the plan first:

```sh
harbor --json plan install uptime-kuma --name uptime-kuma > plan.json
jq '{changes, warnings, approval}' plan.json
plan=$(jq -r .id plan.json)
harbor --json apply "$plan" --idempotency-key "$plan" --yes | jq -r .state
```

When a person has to approve, `install` and `apply` stop with exit code 3 and `REVIEW_NEEDED`. The plan waits for them;
its id is in `error.planId`. Do not run the command again: a new plan would take the place of the one the person is looking
at. Ask for `GET /v1/plans/{id}` over HTTP to see what they decided.

Exit codes: 0 done, 1 failed, 2 wrong command, 3 not now or it needs a person, 4 Harbor does not answer, 5 not allowed.
[STABILITY.md](STABILITY.md) says which commands, fields and codes stay the same.

## Every operation

[openapi.json](openapi.json) describes the whole API (OpenAPI 3.1). Your own Harbor has the document for its version at
`GET /v1/openapi.json`. A token may use the operations that list `token` under `security`, with the right named there.
These are enough for most programs:

| Operation | `operationId` | Right |
|---|---|---|
| `GET /v1/instances` | `listApps` | `read` |
| `GET /v1/instances/{id}` | `getApp` | `read` |
| `GET /v1/catalog` | `listCatalog` | `read` |
| `GET /v1/notifications` | `listNotifications` | `read` |
| `GET /v1/backups` | `getBackups` | `read` |
| `POST /v1/plans` | `createPlan` | `plan` |
| `GET /v1/plans/{id}` | `getPlan` | `read`, `plan` or `operate` |
| `POST /v1/operations` | `submitOperation` | `operate` |
| `GET /v1/operations/{id}` | `getOperation` | `read` or `operate` |
| `GET /v1/operations` | `listOperations` | `read` |

Most lists are in `items`. `listOperations` answers with `active` (runs or waits) and `recent` (has ended).

Harbor does not send events to a program. Ask again every few seconds while you wait.

## Write an app package

An app is a folder with two files, `manifest.yaml` and `compose.yaml`. You need no token and no running Harbor to write
and check one:

```sh
harbor packages init my-app
harbor --json packages validate my-app
```

`init` writes a small app that works. Change it, and run `validate` after each change: an error names the file, the line
and the column.

- The JSON Schemas are [manifest.schema.json](schemas/manifest.schema.json) and
  [compose.schema.json](schemas/compose.schema.json). `validate` also checks that the two files fit together.
- Every field is explained in [DEVELOPER_PACKAGES.md](DEVELOPER_PACKAGES.md).
- Only a person can add a package to a Harbor: `harbor packages add my-app.zip`, or App Store → *Your own apps* → *Add an app*. After
  that a token can install it like any other app.
