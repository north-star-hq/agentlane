---
title: "Run the app in a lane"
short: "Start a browser, a mobile app or just the data for a test."
summary: "Run `agentlane up` to get a working app on free ports. Run it again to keep healthy services and replace any that failed their checks. Each session can work in the same lane while it edits, tests and retries."
---

## Pick a starting point

| What your change needs | Start with |
| --- | --- |
| A browser and the services for the web app | `npx agentlane up --platform web` |
| An iPhone simulator or an Android emulator | `npx agentlane up --platform ios` or `--platform android` |
| Just the database for an integration test | `npx agentlane up --no-app` |
| The Playwright suite in a configured web project | `npx agentlane exec --platform web -- npx playwright test` |

In the last case, `exec` starts the lane if needed and runs the suite with its environment. Two commands arriving together in the same session and folder wait for a single startup. The next run reuses the lane. [Verify a change](verify.md) shows the commands in a real project.

## The steps

```sh
npx agentlane up
```

`up` prints one line per step with its time, and writes each hook's output to a log in the lane's folder, naming the log as the hook starts. It stops at the first step that fails and names the fix.

| Step                | What happens                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------- |
| preflight           | Checks the toolchain (Xcode, the simulator runtime, JDK 17, the hook locale) and your `before: claim` preconditions, before anything is claimed. |
| claim               | Claims the lane: a port per service, and a pool simulator or emulator for a mobile app or a browser for a web app. |
| setup               | Runs your `setup` hook, such as the dependency install. The device boots at the same time.                    |
| build preconditions | Runs your `before: build` preconditions.                                                                      |
| shared              | Starts each [shared service](shared.md) the lane's resources and services name in `needs`, unless it already answers. |
| resources           | Runs each resource's `create` the first time, and passes the values it exports on.                            |
| build               | Runs your `build` hook through the [build cache](build-cache.md), or installs a cached build.                 |
| background services | On iOS, turns on the simulator's background services the installed app uses, and lists [what is off](devices.md#background-services). |
| services            | Starts each service on its port in its own process group, and waits for its ready check.                      |
| hygiene             | Sets the device's location, appearance, keyboard and status bar so screenshots are stable.                    |
| launch              | Launches the app on the lane's bundler and API ports.                                                         |
| signin              | Runs your `signin` hook.                                                                                      |
| driver              | Starts Maestro when the project configures a driver, so the first `look` can reuse it.                                                 |
| doctor              | Runs every [doctor](doctor.md) check and prints the result.                                                   |

The `shared` step shows only when `agentlane.json` declares shared services. A web app skips the device steps. It claims a browser, opens the web app in it, and signs in through the same `signin` hook, which writes the saved login the browser starts with. This is `up --platform web` on the example app in the agentlane repository, on Linux:

```text
agentlane up: preflight: hook locale (0.0 s)
agentlane up: claim: claimed lane 4b5850b6: no device, a playwright browser, api 41200, web 41300, browser 41400 (0.0 s)
agentlane up: setup: pnpm install --frozen-lockfile   (log: ~/.local/state/agentlane/lanes/4b5850b6/hooks/setup.log)
agentlane up: setup: done (0.1 s)
agentlane up: build preconditions: node_modules is installed (0.0 s)
agentlane up: resource db: node api/database.mjs create   (log: ~/.local/state/agentlane/lanes/4b5850b6/resources/db.log)
agentlane up: resources: created db (0.1 s)
agentlane up: service api: started on 41200 (pid 1890, log ~/.local/state/agentlane/lanes/4b5850b6/api.log) (0.3 s)
agentlane up: service web: started on 41300 (pid 1909, log ~/.local/state/agentlane/lanes/4b5850b6/web.log) (0.3 s)
agentlane up: browser: opened http://localhost:41300/ (playwright session agentlane-4b5850b6, debugging port 41400) (0.7 s)
agentlane up: signin: node scripts/signin.mjs   (log: ~/.local/state/agentlane/lanes/4b5850b6/hooks/signin.log)
agentlane up: doctor: ready (0.1 s)
agentlane up: ready in 2.0 s; logs in ~/.local/state/agentlane/lanes/4b5850b6
agentlane up: the web app is at http://localhost:41300/
```

## Choosing a platform

`--platform` picks `ios`, `android` or `web`. Without it, `up` uses `app.platform` from the config, or `web` when the config declares only a web app. A lane can hold a device and a browser at once: `up --platform web` after `up --platform ios` keeps the simulator and adds the browser.

```sh
npx agentlane up --platform android
npx agentlane up --platform web
```

A service limited by `platforms`, such as Metro for the mobile app, is left out of a web `up`.

## Running it again

Run `up` again in the same folder and it reuses the lane. It keeps every healthy service. A service that fails its check is replaced, and the line names the old pid and the check that failed. `--no-setup` skips the setup hook when it already ran in this worktree.

When a step fails, the lane stays, so the next `up` picks up where it stopped. `up` releases the lane only when it made the lane in this run and a precondition refused before anything started.

## Only the data: `--no-app`

Tests that read the project's database need its data, not its app. `up --no-app` brings up the data alone:

```sh
npx agentlane up --no-app
npx agentlane exec -- pnpm test
```

`npx agentlane exec --no-app -- pnpm test` does both in one call when the folder has no lane yet.

It runs the preflight with only the checks that need no device or browser, the preconditions that name no platform, setup, the `shared` step with the shared services the resources need, the resources, and doctor. It claims no device, browser or port, and builds, starts and launches nothing. The commands then run under `exec`, which gives them the resources' values.

- A project that declares no resources is refused, since there is no data to bring up.
- `--no-app` can't be used with `--platform`, `--no-cache`, `--refresh-cache` or `--timeout`, since it builds nothing and waits for no simulator.
- In a folder whose lane already has the app, `--no-app` is refused, and `exec`, with or without `--no-app`, gives the command the resources' values there.
- A plain `up` later in the same folder adds the app to the lane, with the same data.

A data-only lane parks and wakes like any other: waking starts its shared services again. `doctor` checks its lane, its resources and its shared services, and `restart` refuses, since it runs no service.

## Restarting one service

To change one service's environment, such as a feature switch or an admin toggle, restart that service instead of the whole lane:

```sh
FEATURE_CHECKOUT_V2=1 npx agentlane restart api
```

`restart` stops the service and starts it again on the same port, with the lane's variables plus that call's environment, and returns once its ready check passes. The device, the app and the other services stay as they are. A variable you passed to `up` and not to `restart` is gone, so pass every one you still want. Before it stops the service, `restart` starts any shared service the lane needs that isn't running, so a failed shared start leaves the running service alone.

## Exports and JSON output

`up` prints the lane's variables on stdout as shell exports, and everything else on stderr:

```sh
eval "$(npx agentlane up)"
echo "$AGENTLANE_WEB_URL"
```

An agent's shell commands often start with a fresh environment, so `exec` is the surer way to run a command with the lane's variables:

```sh
npx agentlane exec -- npx playwright test
```

With no lane in the folder, `exec` brings one up first, as `up` does with its defaults, and runs the command once doctor passes. `up`'s steps and doctor go to stderr, so stdout carries only the command's output. When `up` ends not ready, `exec` exits as `up` would and the command doesn't run. The lane stays up after the command, as after `up`. When one agent or session runs two `exec` calls at once in a folder with no lane, they bring up one lane and both commands run in it, or, when that `up` fails or ends not ready, neither does. An `exec` that the `up`'s own hooks or resources run goes straight into the lane, and so does one that a command under `exec` runs, with an agent above them or none. When an `exec` is killed during its `up`, as by Ctrl-C or an agent's timeout, the next `exec` finishes that `up` before its command runs. So a project's scripts can run their commands under `exec` whether or not anyone ran `up` first. With no `agentlane.json` in the folder or above it, `exec` refuses with exit 3.

`--platform` and `--no-app` go before `--` and mean what they mean for `up`: `exec --platform web -- npx playwright test` brings up the web app, and `exec --no-app -- pnpm test` the project's data alone, with no simulator, browser or build. On a lane that is already up, `exec` runs the command in it as it is, and `--no-app` changes nothing there. On a lane not yet up for the platform, or whose last `up` for it failed or ended not ready, `exec --platform` first does what `up --platform` does there, such as adding the web app to a lane brought up with `--no-app`, and refuses where `up` would. On a lane up and ready for that platform, the command runs at once with its variables. `--devices` gives the command more simulators or emulators from the pool while it runs, as [More devices for one command](devices.md#more-devices-for-one-command) describes.

`exec` brings a [parked](lanes.md#parking) lane back before the command starts, and counts as a call on the lane once a minute while the command runs. The command reads what was piped to `exec`, and a Ctrl-C in the terminal reaches it. `exec` exits with the command's exit code, unless its tests ran against another worktree's code.

### Whose code a command ran against

A test that passes against another worktree's server proves nothing about yours. So `exec` checks the lane's services before the command starts and again when it ends:

- When a process from another worktree of the repository answers on one of the lane's ports, `exec` runs nothing, names the process, its folder and the way out, and exits 3.
- When that happens while tests run, `exec` says so and exits 3, even when they passed. Any other command keeps its exit code, and `exec` prints one line that names the process.

A service that your own config starts in another folder, or in a container, stops no command. [`doctor`](doctor.md) reports it.

`exec` checks where Playwright tests point too, however they were started: `npx playwright test`, a package script or a shell script. A config with a fixed `baseURL` reaches whatever server has that port. When that is another worktree's copy of what the lane serves, `exec` ends Playwright before its first test, exits 3, and names the line to change:

```text
agentlane exec: stopped before any test ran: playwright.config.ts:4 sets baseURL to http://localhost:3000, and pid 4188 answers there with the code of ~/code/shop, not of this worktree ~/code/shop-checkout-fix
to fix: change playwright.config.ts:4 to baseURL: process.env.PLAYWRIGHT_TEST_BASE_URL ?? 'http://localhost:3000'
```

Test files can send their tests somewhere else than the config does: they set a `baseURL` of their own, or they write no path and name one of this worktree's servers. Then the config's address stops nothing. The tests run, and what they open settles the result. A `baseURL` counts as the tests' own when it is given to Playwright, as in `test.use` or `newContext`, or when a file exports it and doesn't show who takes it. One given to another client, such as `axios.create({ baseURL })`, doesn't count.

A test that opens another worktree's copy past `baseURL` makes `exec` exit 3 once the run ends. agentlane takes that address from the steps Playwright reports. An address that is only written in a test file never stops a run, though it can leave it unverified. Playwright 1.53 to 1.62 leaves the server out of its steps, so there such a run is unverified.

A server counts as another worktree's copy only when it runs the same program from the same place in its checkout, with the same options apart from its port and host. With another option, such as `--mode mock`, or with a server of this worktree on the same port, agentlane can't tell.

What `verified` means depends on what Playwright reports:

- **Up to 1.52, and from 1.63:** every page and request that Playwright reported reached this worktree's code, and nothing agentlane read in the test files leads anywhere else.
- **From 1.53 to 1.62:** `baseURL` leads to this worktree's code, and the test files write out the path of every page and request they open, as `page.goto('/login')` does. A path from a variable, a template or a link leaves the run unverified there. So does a full address, even the lane's own. An update to Playwright 1.63 or later settles these.

It covers the whole command. One that also runs tests agentlane can't follow, such as `npx playwright test && node tests/smoke.js` or `make e2e`, is unverified, and `exec` names them. Run Playwright in an `exec` of its own to have it verified. A script, file or task whose name says that it prepares something, such as `build:e2e`, `db:test:reset` or `tests/seed.js`, doesn't count as a test unless agentlane finds a test runner in it.

When agentlane can't tell, the command runs and keeps its exit code, and `exec` adds one line on stderr that says why:

```text
agentlane exec: unverified: agentlane can't see which server Cypress used, so if its tests open the app, their result doesn't prove that this worktree's code ran
```

That is what these get:

- Cypress, Vitest, Maestro, shell scripts and other runners that agentlane can't ask.
- Playwright tests that open a server the worktrees share, another repository's, another machine, a container or a proxy.
- Playwright tests whose files build an address agentlane can't read, take a `baseURL` from somewhere it can't see, or import a file it can't find.
- Playwright tests whose files are more than agentlane reads: 2,000 files, 4 MB in one of them, or five seconds of processor time.
- Playwright tests from 1.53 on with a fixture marked `box: true` that does more than set up, because Playwright leaves its steps out of the report.
- A Playwright run in which no test ran, or that Playwright reported as failed though the command exited 0, as in `npx playwright test | tail -3`.

Treat such a pass as unproven. A command that runs no tests gets no such line. A verified run can still have done one of these, which agentlane doesn't see:

- The app sent its own requests to another server, or a link that a test clicked led to one.
- A test sent a request without Playwright, to an address it got from a package or a file.
- The Playwright config or its global setup opened another server.
- A proxy that runs in this worktree passed requests on to another worktree's server.
- A test read a whole set of options from a file and gave it to `newContext`, or to `test.use` before Playwright 1.55, with a `baseURL` among them.
- A test gave a `baseURL` that agentlane can't read to a function of the project's own, which passed it on to Playwright.
- A script whose name says that it prepares something ran tests in a way agentlane doesn't recognise.

An `exec` that a command under `exec` runs belongs to that command, so it checks nothing again and leaves no record of its own.

### What each run leaves behind

Each command under `exec` leaves a record in the `runs` folder of the lane's folder: the command, its exit code, when it started and ended, whether it was `verified`, `unverified` or `wrong-code` and why, and the worktree's branch and commit and whether it had uncommitted changes, before and after. A run of Playwright also keeps how Playwright said it ended, with its counts of passed, failed, flaky and skipped tests and of those that never ran. The newest 50 test runs are kept, and the newest 50 other commands. In the command, agentlane keeps the words it knows to be plain: programs, package scripts, the names of options and variables, numbers, files that exist, addresses on this machine without their login and query, and the tests a known runner is told to run. Of an address on any other machine it keeps the scheme, host and port. Every other word becomes `[secret]`, and so does whatever follows an option such as `--password`.

The value of an option or a variable stays only when it is itself a file, a small number or an address, or when the option belongs to a known runner or package manager and names a test, a project, a browser or the like.

The reason in the record names test runners, and servers by scheme, host and port, and calls any other script `a script`. A record that can't be written changes nothing for the command. Its tests may then be unverified.

`exec` ends with the process that ran it, or with any process above it, such as the terminal or Claude Code. When one of them exits while the command runs, as when an agent's shell is killed, `exec` sends SIGTERM to the command and every process under it, then SIGKILL to whatever still runs 5 seconds later, and exits 129. So a test run or server started under `exec` doesn't outlive the agent that started it. If the caller is already gone when the command would start, the command never runs. Under Codex, its shared app-server daemon and the processes above it don't count, since that daemon outlives the Codex window that started it.

`up --json` prints the result as JSON instead: the lane, the platform, the web app's URL, the variables, each step with its time, and the doctor report.

## Releasing

```sh
npx agentlane release
```

`release` in the same folder stops exactly the processes `up` started, the browser and its driver included, runs the teardown hook and each resource's teardown, and frees the lane. The evidence folder stays. When the session ends, its hook does this for you.

`up` on a [parked](lanes.md#parking) lane brings back its device, its services and its app on the same ports, with the same data.
