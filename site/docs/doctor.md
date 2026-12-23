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
| `wiring <agent>`                 | Each wired agent's skills, MCP server and hooks are as `init` writes them.                            |
| `hooks <agent>`                  | Each wired agent's hooks reach this project's toolkit: from the mark the hook left when it last ran, or by running the guard hook on a harmless command. |
| `lane`                           | This session holds a lane in this folder, with the platform's device or browser.                      |
| Toolchain                        | Xcode, the simulator runtime, Java 17, the hook locale and the pinned Maestro are there, as the platform needs. |
| `resource <name>`                | Each resource was created for this lane and exported its values.                                      |
| `shared <name>`                  | Each [shared service](shared.md) the lane needs answers its `ready`. When it fails, the fix is `up`, which starts it. |
| `device`                         | The lane's simulator or emulator is booted.                                                           |
| `background services`            | On iOS, every [background service](devices.md#background-services) the app uses, or `simulator.keep` names, is on. The line lists what is off. |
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

The last line names every script that runs plain `maestro` or `adb`. Those need no change: `exec` puts them on the lane's device, and without it they drive whichever one they find.

`doctor` reads the project's `package.json` and those of the workspace packages the lane's services run. It takes a project's own ports from the services' start commands: the port a script, the server's file or the Vite config gives, else the tool's default. It warns only when it is sure, and says nothing about:

- any other fixed address, which may be a shared server, a mail catcher or another project's API;
- an address given to a unit test runner, `wait-on` or a tool it doesn't know;
- an address in a script that may start its own server, itself, through another script or through Playwright's `webServer`;
- a command that runs only in some cases, such as one inside an `if` or a function of a shell script.

Past six warnings, it prints five and names the rest. `--json` has every one.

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
