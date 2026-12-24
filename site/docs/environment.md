---
title: "Environment variables"
short: "What a lane exports, and the settings you can set."
summary: "Inside a lane, every service, hook and `exec` command gets the lane's variables: its id, its device, each service's port, the web app's URL, the resources' values, and the log and evidence folders. A few variables you set yourself change where agentlane keeps its state and which tools it uses."
---

## What a lane exports

`up` and `claim` print these as shell exports, and every service, hook and `exec` command gets them:

| Variable                | What it holds                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `AGENTLANE_LANE`        | The lane's id, such as `4b5850b6`. Name per-lane things after it, such as a database.                  |
| `AGENTLANE_LANE_TOKEN`  | The lane's secret. agentlane's commands use it to act for the lane, and `maestro` under `exec` binds its iOS runner to it. Resource commands don't get it. |
| `AGENTLANE_WORKTREE`    | The folder the lane belongs to.                                                                        |
| `AGENTLANE_PLATFORM`    | `ios`, `android` or `web`.                                                                             |
| `AGENTLANE_DEVICE`      | The simulator's UDID or the emulator's serial, such as `emulator-5584`.                                |
| `AGENTLANE_<NAME>_PORT` | Each service's port: `AGENTLANE_API_PORT`, `AGENTLANE_METRO_PORT`, `AGENTLANE_WEB_PORT`, and `AGENTLANE_BROWSER_PORT` for the browser's debugging port. A name with dashes uses underscores. In a project with [`apps`](config.md#apps), `AGENTLANE_METRO_PORT` and `AGENTLANE_WEB_PORT` are [the app's own](services.md#port-blocks-and-types). |
| `AGENTLANE_PORT_<NAME>` | In a project with [`apps`](config.md#apps): the port of the service of that name, whichever app the command is for, such as `AGENTLANE_PORT_WEB`. |
| `AGENTLANE_WEB_URL`     | The web app's URL on the lane's port, such as `http://localhost:41300/`.                               |
| `AGENTLANE_VARIANT`     | The mobile build variant, `Debug` by default.                                                          |
| `AGENTLANE_LOGS`        | The lane's log folder.                                                                                 |
| `AGENTLANE_EVIDENCE`    | The lane's evidence folder, which outlives the lane by seven days.                                     |
| Your resources' exports | Each value a resource's `create` wrote, such as `DATABASE_URL`.                                        |

A lane's commands never take a variable a resource exports from the caller's environment, so a `DATABASE_URL` left in your shell can't point an agent at the wrong database. Commands also run with `LANG` and `LC_ALL` set to `en_US.UTF-8` on macOS and `C.UTF-8` on Linux.

## Only in some commands

| Variable                  | Who gets it                     | What it holds                                                                     |
| ------------------------- | ------------------------------- | --------------------------------------------------------------------------------- |
| `AGENTLANE_EXPORTS`       | A resource's `create`           | The file to write `NAME=value` lines to.                                          |
| `AGENTLANE_STORAGE_STATE` | The `signin` hook, and `exec` on a browser lane | The file of the lane's saved login, in Playwright's storage-state format. For a [second browser](browsers.md#two-signed-in-users) on the same website it holds no sign-in until you save one there. |
| `AGENTLANE_ON`            | The hooks `up` runs: `setup`, `build`, `launch` and `signin`, and a command under `exec --on` | The name of the phone or browser the hook or command runs for, such as `ios`, `web` or an app of `apps`, as `--on` takes it. An `agentlane exec` in either runs its command for that one, and refuses once the lane has given it back. |
| `AGENTLANE_APP_NAME`      | In a project with [`apps`](config.md#apps): the hooks `up` runs, the build cache's command inputs, a command under `exec` that is for one app, and a flow under `agentlane run` | The app's name in `apps`, such as `shop`. It stays the same when the phone or browser has another name, as `seller` after `up --on seller --app shop`. A command that names no phone or browser gets it only when all the lane has run the same app. Services, resources and `teardown` don't get it, since they serve every app. |
| `AGENTLANE_ON`, `AGENTLANE_PLATFORM`, `AGENTLANE_APP_ID` | A flow under `agentlane run`, which reads them as `${AGENTLANE_ON}` and so on | The name of the phone the flow runs on, `ios` or `android`, and the id of the app there. See [One user on each phone](drive.md#one-user-on-each-phone). |
| `AGENTLANE_EXEC_CALL`     | `exec` in a lane with several phones or browsers, when it named none | How to run the command again with a name, which the lane's `maestro`, `adb` and browser CLIs print when they refuse. A command whose words may hold a secret is cut to its program. |
| `AGENTLANE_LAUNCH_ARGS`   | The `launch` hook               | The launch arguments that dial the lane's services, such as `-apiBaseUrl http://localhost:41201`. |
| `AGENTLANE_EXPO_IOS`      | The `build` hook and the build cache's command inputs that `up` writes for an [Expo app](up.md#an-expo-app) | The script in agentlane that builds the project's iOS app. `sh "$AGENTLANE_EXPO_IOS" build "$AGENTLANE_LOGS"` builds it, and `sh "$AGENTLANE_EXPO_IOS" key` prints what its native code depends on. |
| `AGENTLANE_EXPO_IOS_UP`, `AGENTLANE_EXPO_IOS_SETS`, `AGENTLANE_EXPO_IOS_XCODE`, `AGENTLANE_EXPO_IOS_BUILT` | The same hook and inputs | What `up` tells that script: the pid of the `up` that runs it, the variables that the project's start script sets, the version of Xcode, and, once an app is built, the folder of that build. |
| `AGENTLANE_DEVICES`       | `exec --devices`                | The devices the command has, separated by commas, the lane's own first, each named as `AGENTLANE_DEVICE` names the lane's own: simulators by UDID, emulators by adb serial. See [More devices for one command](devices.md#more-devices-for-one-command). |
| `AGENTLANE_LOAN`          | `exec --devices`                | The id of the command's loan of borrowed simulators or emulators. The lane's `maestro` drives a borrowed device only while this loan lasts, and an `exec` the command runs on the same lane passes it on. |
| `AGENTLANE_APP`           | `exec --devices`                | The file `up` installed the lane's app from, for the command to install on the devices it borrowed: the `.app` folder on iOS, the `.apk` on Android. It is the build hook's `output`, or the build cache's copy of it. Unset, and `exec` says why, when `up` knows no file it installed the app from, or didn't find the app on the device after installing it, or that file is gone, has changed since `up` installed it, or is a build of another app than the config names. An `exec` the command runs on the same lane passes it on while it still names the lane's build. See [More devices for one command](devices.md#more-devices-for-one-command). |
| `ANDROID_SERIAL`          | `exec`, and every hook and service, on an Android lane; not a resource's `create` or `teardown` | The lane's emulator's adb serial, so `adb` with no `-s` and Gradle's connected tests use the lane's emulator. A resource command that needs the emulator names it with `adb -s "$AGENTLANE_DEVICE"`. In a lane with several phones, a service gets that of the one phone that needs it. When several do, it and `AGENTLANE_DEVICE` hold a text in place of an id, as [below](#in-a-lane-with-several-phones-or-browsers). A value the caller set is replaced, or unset for a service, except in an `exec` that a command under `exec --devices` runs on the same lane while the loan lasts, where a shard's value naming one of the loan's emulators stays. |
| `AGENTLANE_OWNER_PROCESS` | Every hook, service and `exec` command of a lane no agent owns, such as one claimed from a terminal, a CI job or cron | The process that owns the lane, such as the shell that ran `agentlane`, as its pid and start time. An `agentlane` command run under it, with no agent nearer, belongs to that process and finds its lane. See [One lane per session and folder](lanes.md#one-lane-per-session-and-folder). |
| `AGENTLANE_RUN`           | `exec`                          | The folder of the run the command belongs to, while it runs. An `exec` the command runs is part of that run. |
| `PW_TEST_REPORTER`        | `exec`                          | A reporter of agentlane's that tells `exec` [where Playwright tests point](up.md#whose-code-a-command-ran-against). A value you set yourself stays, and leaves the tests unverified. |
| `AGENTLANE_BRINGING_UP`   | The hooks, resources and services `up` starts, the checks it runs, and the shared services' `ready` that `restart` and `doctor` run | The `agentlane` command that is running and its lane, so an `agentlane exec` that one of them runs goes straight into that lane. It counts only while that command runs. |
| `AGENTLANE_ENDING`        | A resource's `teardown`, and a shared service's `ready` run before it, once the lane has ended | That lane's id and the variables the teardown gets, so an `agentlane exec` in either runs with them and brings up no lane. |
| `AGENTLANE_BROWSER_OWN_CALL` | The calls agentlane itself makes to a browser driver | `1`, so the lane's driver wrapper leaves the browser's sign-in to agentlane. Don't set it. |

## In a lane with several phones or browsers

A lane can hold [several phones and browsers](lanes.md#several-phones-and-browsers). What belongs to the lane is the same for every command: its id, token, folder, service ports, log and evidence folders, and the resources' values. What belongs to one phone or browser depends on the name `exec` was given:

| `exec` with | What the command gets |
| ----------- | --------------------- |
| `--on <name>` of a phone | `AGENTLANE_ON`, and `AGENTLANE_PLATFORM`, `AGENTLANE_DEVICE` and, for an emulator, `ANDROID_SERIAL` and `AGENTLANE_EMULATOR_PORT` of that phone. |
| `--on <name>` of a browser | `AGENTLANE_ON`, `AGENTLANE_PLATFORM` as `web`, and the variables [below](#on-a-browser-lane) for that browser. |
| no name, several phones, or one that is put away, on its way back or left out for room | None of those of a phone, also when the caller had them set. `AGENTLANE_DEVICE` and `ANDROID_SERIAL` hold a text in place of an id. |
| no name, several browsers | Of the first browser `AGENTLANE_STORAGE_STATE`, `PLAYWRIGHT_TEST_BASE_URL` and `PLAYWRIGHT_BROWSERS_PATH`, which the project's own Playwright tests use, and none of the others. |

In a lane with several phones, a command that is for none of them gets an `AGENTLANE_DEVICE` that no phone has: `none - name the phone with`, and the `exec --on` to use. A script that falls back on another phone when the variable is unset, as `"${AGENTLANE_DEVICE:-booted}"` does, then fails and reaches no other lane's. To tell such a value from an id, look for `none` at its start.

A command that isn't for an Android phone, such as one under `--on ios`, gets an `ANDROID_SERIAL` of the same kind, and so do the hooks of an iPhone or a browser there. The same goes for a lane whose only phone runs Android, while that phone is put away, on its way back or left out for room: its commands and hooks get the text, and its commands an `adb` that refuses. `adb` and Gradle's device tasks fail on such a serial. With the variable unset, Gradle's connected tests would run on every emulator on the machine.

A lane's only phone needs no name beside several browsers, and its only browser needs none beside several phones. [A command for one phone or browser](up.md#a-command-for-one-phone-or-browser) shows how to use the names.

## On a browser lane

`exec` on a lane with a browser also sets:

| Variable                    | What it holds                                                        |
| --------------------------- | -------------------------------------------------------------------- |
| `AGENTLANE_BROWSER_DRIVER`  | `playwright` or `agent-browser`.                                     |
| `AGENTLANE_BROWSER_SESSION` | The driver session, such as `agentlane-4b5850b6`.                    |
| `AGENTLANE_BROWSER_PROFILE` | The lane's profile folder.                                           |
| `AGENTLANE_BROWSER_CDP`     | The browser's debugging URL, such as `http://127.0.0.1:41400`.       |
| `PLAYWRIGHT_TEST_BASE_URL`  | The web app's URL, which Playwright Test uses as `baseURL`.          |
| `PLAYWRIGHT_BROWSERS_PATH`  | agentlane's pinned browsers.                                         |
| `PATH`                      | The lane's driver wrapper first, so `playwright-cli` or `agent-browser` is agentlane's pinned build. |

It also sets the driver's own variables that bind it to the lane: `PLAYWRIGHT_CLI_SESSION` and Playwright's MCP settings for Playwright, or `AGENT_BROWSER_SESSION`, `AGENT_BROWSER_PROFILE` and the others for agent-browser.

## Settings you can set

| Variable                         | What it changes                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| `AGENTLANE_STATE_DIR`            | Where the registry and the lanes' folders live. Default `~/.local/state/agentlane` (or under `$XDG_STATE_HOME`), or `~/.local/state/agent-env` on a Mac where 0.2.x kept a registry and this version has none. |
| `AGENTLANE_OWNER_PID`            | The pid of the process that owns the lanes a command claims, for scripts that run outside an agent. |
| `AGENTLANE_JAVA_HOME`            | The JDK 17 for Maestro and the Android build, ahead of `JAVA_HOME`.                   |
| `AGENTLANE_MAESTRO`              | A Maestro binary to use instead of the pinned build, such as a local build. `doctor` flags it as not the release. |
| `AGENTLANE_PLAYWRIGHT_BROWSERS`  | A Playwright browsers folder to use instead of the pinned builds, for a host they aren't pinned for. |
| `AGENTLANE_ALLOW_CONTAINER`      | Set to `1` in front of a command, or in the agent's environment, to let the [guard](guard.md#containers) pass a `docker` or `podman` command that leaves a container running. An agent sets it only when the user has asked, in that conversation, for a container outside lanes. agentlane doesn't track or stop that container. |
| `AGENTLANE_INIT_PACKAGE`         | What `init` adds as the dev dependency instead of `agentlane@<its own version>`, such as a local tarball when you try out a build. |

`AGENTLANE_STATE_DIR`, `AGENTLANE_OWNER_PID`, `AGENTLANE_JAVA_HOME` and `AGENTLANE_BRINGING_UP` pass through to a lane's hooks, services and `exec` commands. agentlane sets `AGENTLANE_OWNER_PROCESS` there from the lane's owner, in place of any the caller had. The lane's own variables, such as its ports, its device and its token, never come from the caller's environment, so one lane's values never leak into another's. agentlane also reads `XDG_STATE_HOME` and `XDG_DATA_HOME` for its folders, `JAVA_HOME` for the JDK, and `ANDROID_HOME` or `ANDROID_SDK_ROOT` for the Android SDK.
