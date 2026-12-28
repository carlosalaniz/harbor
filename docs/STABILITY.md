# What stays the same from Harbor 1.0

This page says what you, or a script of yours, can rely on, and what may change without a warning.

**It applies from version 1.0.** Until then (0.x), anything here can still change; the [changelog](../CHANGELOG.md)
says so when it does.

| | From 1.0 | Not promised |
|---|---|---|
| [HTTP API](#the-http-api) | What an API token may use | The rest, which the console uses |
| [Commands](#the-harbor-command) | The commands and options in `harbor --help` | The text they print |
| [`--json`](#output-with---json) | One document, and the output of the commands listed below | The output of other commands |
| [Exit codes](#exit-codes) | 0 to 5 and what they mean | |
| [Errors](#errors) | `code` and `reason` | `message`, `nextAction`, `details` |
| [App packages](#app-packages) | A package that works keeps working | |
| [Files](#files) | Recovery files, encrypted apps and backups can always be opened | The database |
| [Updates](#updates-and-support) | From 0.57 or newer straight to any 1.x | Going back |

## How something changes

- **New things can come in any release:** a field, a value, an option, an error code. Write scripts that ignore what they
  do not know.
- **A promise on this page ends only with a new first number** (2.0). A 1.x release says it in the changelog at least
  three months before, with what to use instead.
- **One exception:** a security problem can need a change at once. The changelog then says what changed.
- **A promise broken by mistake is a bug.** Please [report it](https://github.com/carlosalaniz/harbor/issues/new/choose).

## The HTTP API

[AUTOMATION.md](AUTOMATION.md) shows how to use it. [openapi.json](openapi.json) describes every operation. The same document for your version is at
`GET /v1/openapi.json` on your Harbor.

**Promised:** `GET /healthz`, and every operation that an API token may use. Those list `token` under `security` in the
document. For each of them these stay:

- its path, its method and its `operationId`;
- the fields you can send. No new field becomes required;
- the fields in the answer, with their types.

An operation that runs in the background ends in one of four states: `succeeded`, `failed`, `needs_action` or
`cancelled`. There will be no fifth one.

**Not promised:**

- Every other operation. The console uses them, and both change together.
- Texts for people: `message`, `nextAction`, `changes`, `warnings`, `notes`, events, notifications.
- What always needs a person. This list can grow, because it protects you. A script with a token must be ready for a plan
  that waits (`approval` in the plan).
- The order of a list, and how long something takes.

## The `harbor` command

**Promised:** every command and option that `harbor --help` and `harbor <command> --help` list keeps its name and its
meaning. When one gets a better name, the old one keeps working.

**Not promised:** the text a command prints, its questions, and the commands that the help does not list. Harbor's own
services run those.

### Output with `--json`

**Promised:** the output is one JSON document and nothing else, also for an error. An error looks as in the API:
`{"error": {"code", "message", "nextAction"}}`. These commands print what the API answers, with the same promise:

| Command | Prints the answer of |
|---|---|
| `harbor --json catalog` | `listCatalog`: only the list in `items` |
| `harbor --json list` | `listApps`: only the list in `items` |
| `harbor --json inspect <app>` | `getApp` |
| `harbor --json plan <kind> <app>` | `createPlan` |
| `harbor --json operation <id>` | `getOperation` |
| `harbor --json queue` | `listOperations` |
| `harbor --json install`, `update`, `start`, `stop`, `restart`, `remove`, `reinstall`, `apply` with `--yes` | `getOperation`, when the operation has ended |

**Not promised:** the fields that other commands print.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | Harbor tried and it failed, or a check said no |
| 2 | The command is wrong, or you did not say yes. Nothing was changed |
| 3 | Harbor cannot do it now, or it needs you |
| 4 | Something Harbor needs does not answer |
| 5 | You may not: log in, use a token that has this right, or wait after too many tries |

These meanings stay, and an error code keeps its exit code. The [operator guide](OPERATOR_GUIDE.md#4-application-lifecycle)
has examples.

## Errors

**Promised:** an error `code`, such as `NAME_CONFLICT`, keeps its name, its meaning and its HTTP status. So does a `reason`,
such as `disk-full`, which says more within one code.

**Not promised:** the words in `message`, `nextAction` and `details`. Never let a script read them. An error can also get a
`reason` that it did not have before.

New codes can come. For a code you do not know, go by the HTTP status or the exit code.

## App packages

**Promised:** the package format only grows. A `manifest.yaml` and a `compose.yaml` that a Harbor release accepts are
accepted by every later 1.x. `apiVersion: harbor/v1alpha1` stays valid; the word *alpha* in it means nothing any more.

A package that uses something new says which Harbor it needs, with `release.minHarbor`. An older Harbor then says
"needs Harbor x.y.z or newer" and changes nothing.
[More about packages](DEVELOPER_PACKAGES.md#10-adding-an-app-to-the-official-catalog-harbor-apps).

**Not promised:** backup place packages (`kind: BackupTarget`), and that an app stays in the App Store. An app you have
installed keeps running when it leaves the App Store.

## Files

| File | Promised |
|---|---|
| Recovery file (`.harbor-recovery`) | Every 1.x imports a file made by 0.57 or newer |
| An encrypted app on a drive (`manifest.json` and the folders beside it) | Every 1.x opens an app that an older Harbor encrypted |
| `.harbor-bind.json` in a folder of yours that an app uses | Every 1.x knows the file an older Harbor wrote. Do not change or delete it: Harbor uses it to see that the right drive is there |
| Backups | Every 1.x restores the backups of an older Harbor. They are normal [restic](https://restic.net) backups: your 12 recovery words open them without Harbor too |

An older Harbor may not open what a newer one wrote.

**Not promised:** everything else in `/var/lib/harbor`, above all the database (`harbor.db`), and the names Harbor gives to
containers, networks and volumes. They can change in any release. Use the API instead.

## Updates and support

- **Updating:** you can go from 0.57 or newer straight to any 1.x, without the releases in between.
- **Going back** to an older release is not promised. Harbor does go back by itself when an update does not start.
- **Only the newest release gets fixes**, for bugs and for security. There are no separate fixes for older releases.
  [How to report a security problem](../SECURITY.md).
- **Systems:** Harbor 1.x stays on Ubuntu 24.04 and 26.04 and on Debian 12 and 13 for as long as their makers give free
  security updates for them.

## Never promised

- How the console looks, and where things are in it.
- Anything marked *beta*.
- Lines in a log.
- Services of others that Harbor uses, such as GitHub, Tailscale or a backup provider.
