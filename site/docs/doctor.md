---
title: "Doctor"
short: "Check which app, build and services the agent is about to test."
summary: "A server can return HTTP 200 while running another worktree's code. `agentlane doctor` checks who owns the port, which build is installed and where the app points. A failed check names the problem and suggests a fix."
---

```sh
npx agentlane doctor
```

`up` ends by running `doctor`, and agents run it again before they trust a running app and whenever something looks off. It changes nothing in the lane: its checks read, and the only commands it runs are each needed shared service's `ready`, an agent's guard hook on a harmless command when that hook has left no recent mark, and the project's own Playwright, which loads each Playwright config and stops before any test. It counts as a call on the lane, so it puts off parking, but it doesn't bring a parked lane back.

## What it checks

| Check                            | It passes when                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `config`                         | `agentlane.json` exists and matches the schema. A failure names each field that breaks it.           |
| `database`, `sign-in`, `verification skill` | Always pass. Each says where that part of setup stands, and warns while it's open or in doubt. [What is left to set up](#what-is-left-to-set-up) has more. |
| `wiring <agent>`                 | Each wired agent's skills, MCP server and hooks are as `init` writes them.                            |
| `hooks <agent>`                  | Each wired agent's hooks reach this project's toolkit: from the mark the hook left when it last ran, or by running the guard hook on a harmless command. |
| `lane`                           | This session holds a lane in this folder, with a phone of the platform you ask for.                   |
| Toolchain                        | Xcode, the simulator runtime, Java 17, the hook locale and the pinned Maestro are there, as the platform needs. |
| `resource <name>`                | Each resource was created for this lane and exported its values.                                      |
| `shared <name>`                  | Each [shared service](shared.md) the lane needs answers its `ready`. When it fails, the fix is `up`, which starts it. |
| `device`                         | The lane's simulator or emulator is booted.                                                           |
| `background services`            | On iOS, every [background service](devices.md#background-services) the app uses, or `simulator.keep` names, is on. The line lists what is off. On Android, the same for the [preinstalled apps](devices.md#lighter-emulators). |
| `device network`                 | On Android, `adb reverse` forwards the ports the app dials.                                           |
| `app installed`, `app running`   | The app is on the device and running.                                                                 |
| `app variant`                    | The installed build is the one `up` installed, not a build someone made by hand.                      |
| `launch`, `bundler pin`, `dials <service>` | The app was launched on this lane's bundler and API ports.                                  |
| `service <name>`                 | The service runs, answers its ready check, and the listener on its port runs this worktree's code.    |
| `hygiene`                        | Location, appearance, keyboard and status bar read back as set.                                       |
| `browser driver`, `browser libraries`, `browser` | The pinned driver is installed, Chrome finds its system libraries, and the browser on the lane's port is on this lane's profile. |
| `web app`                        | The web app's URL answers without a server error.                                                     |
| `script <name>`                  | A package script that goes around the lane gets a warning, never a failure, as [below](#scripts-that-go-around-the-lane). `up` skips this check. |
| `tests <config>`                 | The Playwright config sends its tests to this lane. It fails when another worktree's copy of the app answers where they point, which is when [`exec`](up.md#whose-code-a-command-ran-against) refuses to run them, and warns when they point anywhere else. It loads the five configs nearest the top of the worktree with the Playwright in a `node_modules` folder above each, and names any config it didn't check, with the reason. `up` skips this check. |

## Reading the output

Each line starts with `ok`, `warn` or `FAIL`. A failed or warning line has a `fix:` line under it with the command or change that clears it. It ends with `ready`, or with `not ready`, the count of failed checks and each one's fix again. These are the main lines of `doctor` on a web lane of the example app in the agentlane repository, on Linux:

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
ok    tests examples/expo-app/playwright.config.ts: they open this lane, at http://localhost:41300
ready
```

And one of two failures from the same machine, before Chrome's system libraries were installed:

```text
FAIL  browser: the lane's browser is not running: nothing answers on its debugging port 41400
        fix: node_modules/.bin/agentlane up (it opens the web app in the lane's browser)
not ready: 2 checks failed. To fix:
  browser: node_modules/.bin/agentlane up (it opens the web app in the lane's browser)
  web app: node_modules/.bin/agentlane up
```

Inside an agent's sandbox, `doctor` may not see the lane's processes and ports. It then ends by saying so, and that the failures say nothing about the lane; see [An agent's sandbox](troubleshooting.md#an-agents-sandbox).

Do the fix it names, not a workaround. Most fixes are `up` again, which keeps what is healthy and redoes what isn't.

## What is left to set up

An app that `up` started from its `package.json` runs, but its lanes may share a database, start signed out and have no guide for checking a change. `doctor` lists those three parts, and an open one doesn't make the lane unready:

```text
ok    database: each lane gets its own DATABASE_URL (resource db); agentlane found no other data the lanes share
warn  sign-in: open; the app seems to have a sign-in, and no signin hook signs a lane in
        fix: ask the person you work for first. After a yes, add a signin hook that signs each lane in, then take setup.signin out of agentlane.json. The setup skill says how: node_modules/.bin/agentlane skills get setup. After a no, set setup.signin to "later" in agentlane.json. Or set setup.signin to "none" if nobody signs in to the app
warn  verification skill: open; no run skill says how to check the app
        fix: ask the person you work for first. After a yes, write the run skill and its feature pages in .agents/skills/run/, then take setup.guide out of agentlane.json. The create-verification-skill skill says how: node_modules/.bin/agentlane skills get create-verification-skill. After a no, set setup.guide to "later" in agentlane.json. Or set setup.guide to "none" if the project needs no guide
```

The marks under [`setup`](config.md#setup) in `agentlane.json` say what the project means to do. `doctor` checks them against the project itself, so a mark taken out too early shows as open again. Setup is finished when nothing on the list is open or in doubt:

| Part | Nothing is left when |
| --- | --- |
| `database` | `doctor` finds no data that the lanes share, and none it can't tell about: a [resource](resources.md) exports each variable the app finds its data by, such as `DATABASE_URL`, or the data is in the worktree. |
| `sign-in` | `agentlane.json` has a `signin` hook. |
| `verification skill` | `.agents/skills/run/SKILL.md`, or the one in `.claude/skills/run/`, runs the app through agentlane and has at least one page in `features/`. |

`doctor` names the variables each lane has its own of and the ones the lanes still share, so a lane with its own `DATABASE_URL` beside a shared `DIRECT_URL` is still open:

```text
warn  database: open; agentlane.json has no setup.database, but the lanes still share DIRECT_URL (in prisma/schema.prisma), though each lane gets its own DATABASE_URL (resource db)
```

A variable counts when its value in an env file is the address of a database, a cache or a queue, such as `postgres://` or `redis://`, or a SQLite file. `doctor` looks at the value to tell that and never prints or keeps it. Where there is no value to go by, a variable counts when the app reads it from its environment and its name says it is about data. A variable a Prisma schema or a Drizzle config opens the database with counts under any name. The ones only tests read are left out. One piece of an address is enough: a resource that exports `DB_NAME` covers `DB_HOST` too.

`doctor` always reads Prisma schemas and the configs of Drizzle, Prisma, Knex, TypeORM and MikroORM, and the env files in their folders and the folders above. It leaves out the other scripts your resources and hooks run.

Some data is each worktree's own without a resource:

- a SQLite file whose path is seen to start in the worktree, as in `new Database('./data/app.db')` or `DATABASE_URL=file:./dev.db`;
- a Cloudflare Worker's D1 database or KV namespace, which `wrangler dev` keeps in the worktree unless its binding is set to `remote`.

A path put together from another value, as in `path.join(dir, 'app.db')`, could lead anywhere, so `doctor` says it can't tell:

```text
warn  database: open; agentlane.json has no setup.database, but agentlane can't tell whether the lanes share app.db (in src/db.ts)
```

It says the same of what it can't look into, each by its name:

- an env file it couldn't read, one in JSON or in code, or one outside the app's folder, when the start script names it;
- a server that the dev server sends requests to, by its host, as Vite's `proxy` or Next.js's `rewrites` do;
- in a project whose lanes get nothing of their own from a resource, any other sign of a database, such as `pg` in `package.json` or a `redis://` address in the code.

In a project with none of these, the line is:

```text
ok    database: agentlane found no data the lanes share
```

Any one of these settles what `doctor` can't tell:

- Export the variable from a resource. For a SQLite file, have the app open it by a variable such as `DATABASE_PATH` first.
- List the variable, the host, or the file by its name, under `setup.database`, as below.
- Set `setup.database` to `"none"` when the lanes share no data, for example because each already has its own.

When the lanes share some data on purpose, or `doctor` names something that isn't the app's data, list it in `agentlane.json`:

```json title="agentlane.json"
{
  "setup": { "database": ["KV_REST_API_URL"] }
}
```

`up` and `doctor` then name what is listed every time, and the rest still has to be each lane's own.

The marks can also say that a part stays as it is:

| Mark | What `doctor` says |
| --- | --- |
| A list of variables, hosts and files, for the database only | The lanes share the data behind these on purpose. `up` and `doctor` name them every time, since what one lane writes can change what another sees. |
| `"shared"`, for the database only | The same, for all of the project's data. |
| `"later"` | The person said not now, so the part is put off, with no warning. Once no part is open, `doctor` also stops asking to connect an agent. For the database, `up` and `doctor` still say that lanes may share one. |
| `"none"` | The project needs none, or its lanes share no data. `up` and `doctor` say that this is the project's word and what they found all the same. The line warns that it is in doubt only when `doctor` sees data the lanes share, or a sign-in. |

`doctor` reads the project's files and runs none of its code, so what it says about data is what it found and no more. These it misses or gets wrong:

- Beside a resource, a database whose address is written in the code isn't named. Neither is one the app reaches through an API whose address only its code has.
- A variable that no env file gives an address isn't named when its name doesn't say database, as with `CACHE_URL` or `QUEUE_HOST`. Neither is one whose value is in backticks, runs over several lines or is set in `.envrc`.
- A Worker's other bindings, such as Hyperdrive, aren't named.
- A path that your own function or class called `Database` moves out of the worktree counts as in the worktree.
- When each lane has its own database on one server, by a variable such as `MONGODB_DB`, the server's address still counts as shared. List it.
- In a file that hands on the whole environment, a constant such as `Errors.DATABASE_CONNECTION` can count as a variable. List it.
- A line of a value that runs over several lines counts as a variable of its own when it looks like one, such as `X_DB=`, and what stands before the `=` is printed.
- A misspelled name under `setup.database` isn't pointed out when nothing else is shared.

It also can't tell whether a mobile app's `signin` hook really signs it in, or whether the guide is right. On the web, `up` stops when the hook saves no login that fits the app.

A config with no `setup` that `up` didn't write on this machine gets none of these lines.

## Scripts that go around the lane

A healthy lane doesn't help when `npm run e2e` opens `localhost:3000`, or `npm run ios` picks a simulator of its own. `doctor` reads the scripts in `package.json` and the shell scripts they call, runs none of them, and warns about each one that does this, even under [`exec`](up.md):

- opens an address with one of the project's own ports written out, such as `localhost:3000` in a Next.js project, with `curl`, or hands it to Playwright, Cypress or WebdriverIO as the app to test;
- aims `simctl` at `booted`;
- aims `maestro` or `adb` at an emulator or simulator it names, or runs a `maestro` by its path;
- runs `expo run:ios`, `expo start --ios`, `react-native run-android` or a command like them, or `xcodebuild test` on a simulator it names.

```text
warn  script e2e: package.json:7 sets BASE_URL to http://localhost:3000, a fixed address that isn't this lane's
        fix: use AGENTLANE_WEB_PORT for the port there, keeping 3000 as the default when it isn't set, then run node_modules/.bin/agentlane exec -- npm run e2e
ok    scripts that drive a device: under exec they use this lane's: run node_modules/.bin/agentlane exec -- npm run flows, and smoke the same way
```

The fix names the lane's value and leaves the edit to you, since how a script reads a variable depends on its quotes and its tool. A shell reads `${AGENTLANE_WEB_PORT:-3000}` in double quotes or none, never in single quotes. `cross-env` on Windows doesn't read that form, so put the default in the test runner's config there. With the old value as the default, the script still works outside a lane.

The last line names every script that runs plain `maestro` or `adb`. Those need no change: `exec` puts them on the lane's device, and without it they drive whichever one they find. In a lane with several phones, the command it prints names one with `--on`.

`doctor` reads the project's `package.json` and those of the workspace packages the lane's services run. It takes a project's own ports from the services' start commands: the port a script, the server's file or the Vite config gives, else the tool's default. It warns only when it is sure, and says nothing about:

- any other fixed address, which may be a shared server, a mail catcher or another project's API;
- an address given to a unit test runner, `wait-on` or a tool it doesn't know;
- an address in a script that may start its own server, itself, through another script or through Playwright's `webServer`;
- a command that runs only in some cases, such as one inside an `if` or a function of a shell script.

Past six warnings, it prints five and names the rest. `--json` has every one.

## A lane with several phones

`doctor` checks every phone and browser the lane has, and its servers once. Each line about one starts with its name, and a problem on any of them makes the lane not ready. One that an `up` still brings up is a warning until that `up` ends:

```text
ok    ios: app running: com.example.shop is running
FAIL  android: app installed: com.example.shop is not installed
        fix: npx agentlane up --platform android
ok    service api: pid 40638 is running; listening on 41200; GET http://127.0.0.1:41200/health returned 200
```

`--on` checks one of them, with the servers and the data it uses:

```sh
npx agentlane doctor --on android
```

One that was [put away](lanes.md#parking) while the lane is up is a warning, with the command that brings it back. So is a lane that gave its last phone back: its servers and data are still there. So is a phone that was only claimed, in a lane that `up` ran in for something else: `up` has put no app on it.

In a lane with several phones, one whose last `up` failed is not ready, also when everything on it looks right: after a build that failed, the app on it is the one from before. `doctor` fails it as `up`, with the command that brings it up again. One that the lane came back without is only a warning, which names the `up` that brings it back.

## Checking one platform

`--platform` checks one platform, also before the lane has it:

```sh
npx agentlane doctor --platform web
npx agentlane doctor --platform android
```

In a config with [`apps`](config.md#apps), the `config` line names each app it checked.

A lane with phones but none of that platform fails the `lane` check. The fix is the `up` that [adds one](up.md#a-second-phone-in-the-same-lane) and keeps the rest.

A lane brought up with `up --no-app` gets the `config`, wiring, `lane`, hook locale, `resource` and `shared` lines only, since it has no device, browser, service or app to check.

## Warnings

A `warn` line doesn't fail `doctor`. It flags something to fix soon:

- a part of [setup](#what-is-left-to-set-up) that is still open, or in doubt;
- a project with no agent wired at all, with the `init` command that wires them;
- wiring that has gone stale, such as stubs or hooks an older version wrote;
- an MCP server entry whose time limit on one call is missing or too short, with the key and value to set;
- Claude Code's skills or MCP server wired twice, by the plugin and by the project's own files;
- a project that enables the Claude Code plugin when Claude Code hasn't installed it on this machine;
- a Playwright config whose tests open an address other than the lane's, with the line to change, or that `doctor` didn't check;
- a package script that goes around the lane, with its file and line and what to run or write instead;
- `parked`: the lane is parked, with what its next call brings back. `doctor` skips the device and service checks then, and any call on the lane, such as `look`, `exec` or `up`, brings it back first.

## JSON output

```sh
npx agentlane doctor --json
```

prints the report for tools: `ok`, the lane's id, and each check with its name, result, detail and fix. The exit code is 0 when every check passes and 1 otherwise.
