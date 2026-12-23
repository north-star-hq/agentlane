---
title: "Doctor"
short: "Check which app, build and services the agent is about to test."
summary: "A server can return HTTP 200 while running another worktree's code. `agentlane doctor` checks who owns the port, which build is installed and where the app points. A failed check names the problem and suggests a fix."
---

```sh
npx agentlane doctor
```

`up` ends by running `doctor`, and agents run it again before they trust a running app and whenever something looks off. It changes nothing in the lane: its checks read, and the only commands it runs are each needed shared service's `ready`, and an agent's guard hook on a harmless command when that hook has left no recent mark. It counts as a call on the lane, so it puts off parking, but it doesn't bring a parked lane back.

## What it checks

| Check                            | It passes when                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `config`                         | `agentlane.json` exists and matches the schema. A failure names each field that breaks it.           |
| `database`, `sign-in`, `verification skill` | Always pass. Each says where that part of setup stands, and warns while it's open or in doubt. [What is left to set up](#what-is-left-to-set-up) has more. |
| `wiring <agent>`                 | Each wired agent's skills, MCP server and hooks are as `init` writes them.                            |
| `hooks <agent>`                  | Each wired agent's hooks reach this project's toolkit: from the mark the hook left when it last ran, or by running the guard hook on a harmless command. |
| `lane`                           | This session holds a lane in this folder, with the platform's device or browser.                      |
| Toolchain                        | Xcode, the simulator runtime, Java 17, the hook locale and the pinned Maestro are there, as the platform needs. |
| `resource <name>`                | Each resource was created for this lane and exported its values.                                      |
| `shared <name>`                  | Each [shared service](shared.md) the lane needs answers its `ready`. When it fails, the fix is `up`, which starts it. |
| `device`                         | The lane's simulator or emulator is booted.                                                           |
| `device network`                 | On Android, `adb reverse` forwards the ports the app dials.                                           |
| `app installed`, `app running`   | The app is on the device and running.                                                                 |
| `app variant`                    | The installed build is the one `up` installed, not a build someone made by hand.                      |
| `launch`, `bundler pin`, `dials <service>` | The app was launched on this lane's bundler and API ports.                                  |
| `service <name>`                 | The service runs, answers its ready check, and the listener on its port runs this worktree's code.    |
| `hygiene`                        | Location, appearance, keyboard and status bar read back as set.                                       |
| `browser driver`, `browser libraries`, `browser` | The pinned driver is installed, Chrome finds its system libraries, and the browser on the lane's port is on this lane's profile. |
| `web app`                        | The web app's URL answers without a server error.                                                     |

## Reading the output

Each line starts with `ok`, `warn` or `FAIL`. A failed or warning line has a `fix:` line under it with the command or change that clears it. The last line is `ready`, or `not ready` with the count of failed checks. This is `doctor` on a web lane of the example app in the agentlane repository, on Linux:

```text
ok    config: /work/agentlane/examples/expo-app/agentlane.json
ok    wiring claude: through the plugin: the project enables the agentlane plugin in .claude/settings.json
ok    lane: lane 4b5850b6 held by process 825 in /work/agentlane
ok    hook locale: hooks run with LANG and LC_ALL C.UTF-8 (this shell has (unset))
ok    resource db: created for lane 4b5850b6, exports DATABASE_PATH
ok    browser driver: playwright 1.64.0, pinned, with Chrome for Testing in ~/.local/share/agentlane/playwright/browsers
ok    browser libraries: Chrome for Testing finds every system library it links
ok    browser: Chrome/156.0.8078.4 on debugging port 41400, with this lane's profile ~/.local/state/agentlane/lanes/4b5850b6/browser/profile, playwright session agentlane-4b5850b6
ok    service api: pid 1890 is running; listening on 41200; GET http://127.0.0.1:41200/health returned 200
ok    service web: pid 1909 is running; listening on 41300; GET http://127.0.0.1:41300/ returned 200
ok    web app: http://localhost:41300/
ready
```

And one of two failures from the same machine, before Chrome's system libraries were installed:

```text
FAIL  browser: the lane's browser is not running: nothing answers on its debugging port 41400
        fix: node_modules/.bin/agentlane up (it opens the web app in the lane's browser)
not ready: 2 checks failed
```

Do the fix it names, not a workaround. Most fixes are `up` again, which keeps what is healthy and redoes what isn't.

## What is left to set up

An app that `up` started from its `package.json` runs, but its lanes may share a database, start signed out and have no guide for checking a change. `doctor` lists those three parts, and an open one doesn't make the lane unready:

```text
ok    database: done; each lane gets its own DATABASE_URL (resource db)
warn  sign-in: open; the app seems to have a sign-in, and no signin hook signs a lane in
        fix: add a signin hook that signs each lane in, then take setup.signin out of agentlane.json; or set setup.signin to "none" if nobody signs in to the app. The setup skill says how: node_modules/.bin/agentlane skills get setup
warn  verification skill: open; no run skill says how to check the app
        fix: write the run skill and its feature pages in .agents/skills/run/, then take setup.guide out of agentlane.json; or set setup.guide to "none" to go without one. The create-verification-skill skill says how: node_modules/.bin/agentlane skills get create-verification-skill
```

The marks under [`setup`](config.md#setup) in `agentlane.json` say what the project means to do. `doctor` checks them against the project itself, so a mark taken out before its work is done shows as open again:

| Part | Done when |
| --- | --- |
| `database` | No lane shares data with another: a [resource](resources.md) exports each variable the app finds its data by, such as `DATABASE_URL`, or the variable names a SQLite file inside the worktree. |
| `sign-in` | `agentlane.json` has a `signin` hook. |
| `verification skill` | `.agents/skills/run/SKILL.md`, or the one in `.claude/skills/run/`, runs the app through agentlane and has at least one page in `features/`. |

`doctor` names the variables each lane has its own of and the ones the lanes still share, so a lane with its own `DATABASE_URL` beside a shared `DIRECT_URL` is still open:

```text
warn  database: open; agentlane.json no longer has setup.database, which says it's done, but the lanes still share DIRECT_URL (in prisma/schema.prisma), though each lane gets its own DATABASE_URL (resource db)
```

A variable counts when its value in an env file is the address of a database, a cache or a queue, such as `postgres://` or `redis://`, or a SQLite file. `doctor` looks at the value to tell that and never prints or keeps it. Where there is no value to go by, a variable counts when the app reads it from its environment and its name says it is about data. A variable a Prisma schema or a Drizzle config opens the database with counts under any name. The ones only tests read are left out. One piece of an address is enough: a resource that exports `DB_NAME` covers `DB_HOST` too. When the app names no such variable, `doctor` says it can't tell and the part stays open until an env file, such as `.env.example`, names it.

When the lanes share some data on purpose, or `doctor` takes a variable for data that isn't, list it in `agentlane.json`:

```json title="agentlane.json"
{
  "setup": { "database": ["KV_REST_API_URL"] }
}
```

`up` and `doctor` then name what is listed every time, and the rest still has to be each lane's own.

The marks can also say that a part won't be done:

| Mark | What `doctor` says |
| --- | --- |
| A list of variables, for the database only | The lanes share the data behind these on purpose. `up` and `doctor` name them every time, since what one lane writes can change what another sees. |
| `"shared"`, for the database only | The same, for all of the project's data. |
| `"later"` | The part is put off, with no warning. For the database, `up` and `doctor` still say that lanes may share one. |
| `"none"` | The project needs none. When its files show a database or a sign-in, the line warns that this is in doubt and names what it found. |

Some things `doctor` can't see from the files: a database whose address is written in the code, one the app reads from a variable that no env file sets and whose name says nothing about data, one the app reaches through an API, whether a mobile app's `signin` hook really signs it in, and whether the guide is right. On the web, `up` stops when the hook saves no login that fits the app.

A config with no `setup` that `up` didn't write on this machine gets none of these lines.

## Checking the other platform

`doctor` checks the platform `up` last ran for, else the config's. In a project with a mobile app and a web app, `--platform` checks the other:

```sh
npx agentlane doctor --platform web
npx agentlane doctor --platform android
```

A lane that holds the other platform's device fails the `lane` check, with the fix.

A lane brought up with `up --no-app` gets the `config`, wiring, `lane`, hook locale, `resource` and `shared` lines only, since it has no device, browser, service or app to check.

## Warnings

A `warn` line doesn't fail `doctor`. It flags something to fix soon:

- a part of [setup](#what-is-left-to-set-up) that is still open, or in doubt;
- a project with no agent wired at all, with the `init` command that wires them;
- wiring that has gone stale, such as stubs or hooks an older version wrote;
- an MCP server entry whose time limit on one call is missing or too short, with the key and value to set;
- Claude Code's skills or MCP server wired twice, by the plugin and by the project's own files;
- a project that enables the Claude Code plugin when Claude Code hasn't installed it on this machine;
- `parked`: the lane is parked, with what its next call brings back. `doctor` skips the device and service checks then, and any call on the lane, such as `look`, `exec` or `up`, brings it back first.

## JSON output

```sh
npx agentlane doctor --json
```

prints the report for tools: `ok`, the lane's id, and each check with its name, result, detail and fix. The exit code is 0 when every check passes and 1 otherwise.
