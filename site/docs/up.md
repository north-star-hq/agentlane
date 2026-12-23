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

## In a project with no config yet

In a web or [Expo](#an-expo-app) project that has no `agentlane.json`, `up` works one out. It reads the start script in `package.json`, the lockfile, the env files' variable names and the code, and prints each thing it settled on with the file that says so:

```text
agentlane up: no agentlane.json here, so up worked out how to start this project:
agentlane up:   start: exec npm run dev -- --port "$AGENTLANE_WEB_PORT" --strictPort --host 127.0.0.1   (the dev script in package.json: vite)
agentlane up:   install: npm ci --no-audit --no-fund, only when node_modules is missing   (package-lock.json is its lockfile)
agentlane up:   database: lanes may share one   (DATABASE_URL in .env.example, pg in package.json)
agentlane up:   sign-in: none   (no sign of one in the dependencies, env files or code)
```

Then it starts the server on the lane's port. Once the server answers there, `up` writes `agentlane.json`, the only file it writes in the project. Change a wrong guess in that file, and commit it so other worktrees start from it. If the server fails or never answers, `up` writes nothing, releases the lane it made and prints the end of the server's log.

It starts Next.js, Vite, SvelteKit, Astro, React Router, Nuxt and other common dev servers, and a Node server of your own that takes its port from the environment.

Nobody has approved these commands yet, so `up` runs one only when it knows that it's harmless. Before it starts anything, it reads each command that the start would run: the script with its `pre` and `post` scripts, what nodemon executes, the project's own install scripts, and what a monorepo's root script does around the app. Generating code, such as `prisma generate`, is fine. When it doesn't know a command, or can't tell what to start, it stops before it claims anything, names what it found and says what to do next:

| What it finds | What to do |
| --- | --- |
| A script that starts several things | Declare each server under [`services`](services.md). |
| A command it doesn't know to be harmless before, after or around the server, such as `prisma migrate deploy` | Write `agentlane.json` with the steps you want in the `setup` hook. |
| Production: a script, mode, environment or env file with that name | Add a dev script. `up` never starts production. |
| Several apps in one repository | Pick one: `npx agentlane up --worktree apps/web`. |
| A server with a number for its port in the code or the script, or one that serves only HTTPS | Make it read the port from the environment, and serve plain HTTP for development. |
| No start script, or an app in another language, also when Vite serves its styles and scripts | Write `agentlane.json`, or [ask your agent to set the project up](getting-started.md). |
| A config on the default branch, or one somebody wrote in another worktree | Bring that one here with the command `up` prints. |

A clone made for one branch, as cloud agents often get, may not have the default branch. `up` then starts the app, says that it couldn't look for a config there, and prints the command that does.

### An Expo app

In an Expo project, `up` builds the iOS app and opens it on the lane's own simulator:

```text
agentlane up:   app: iOS   (an Expo project with no ios folder of its own)
agentlane up:   start: EXPO_NO_TYPESCRIPT_SETUP=1 exec npm run start -- --port "$AGENTLANE_METRO_PORT"   (the start script in package.json: expo start)
agentlane up:   bundle id: read from the build   (app.json names none)
```

It builds the app itself and doesn't use Expo Go, so a project with config plugins or native packages starts the same way as a new one. Expo's prebuild changes `package.json` and `app.json`, so it runs on a copy in `.expo/agentlane`, which `up` deletes after the build. The copy has the files git lists, plus env files and native files such as `GoogleService-Info.plist` that git ignores beside them. `up` writes `agentlane.json` once Metro has bundled the app's JavaScript and the app keeps running on the simulator.

The first build takes minutes. If your agent's time limit cuts `up` off, the build goes on without it. Run `up` again: it waits for that build, or takes it when it's done. A build that still runs when its lane is released or parked ends with it, and so does one that a later `up` of the lane has no use for, since the cache has what it needs.

The finished build goes into the [build cache](build-cache.md), so the next worktree with the same native code installs it in seconds. Its key is Expo's own fingerprint, plus what that misses: native files such as Swift in the app and in the workspace packages it needs, and everything in the folder of a config plugin of your own. The versions of Xcode and CocoaPods count too. A change to other JavaScript builds nothing. If the native code changes while `up` is building it, `up` says so and builds it once more before it opens the app.

Lanes with their own ports in `.env` share a build, because Metro gives the app those values. Where the native code is built with env values, they count. That is so with a package that compiles the env file into the app, such as `react-native-config`, and when a config plugin of your own reads `process.env`. A change to any line then builds the app again, except an `EXPO_PUBLIC_` one that no plugin of yours reads.

An installed package counts by its name and version, as in Expo 58's fingerprint, and by where npm got it. Its files don't count, since some packages write into their own folder as they are built. So `up` doesn't see an edit you make by hand in `node_modules`: `npx agentlane up --no-cache` builds with it. To keep such an edit, make it a patch in the project's `patches` folder, which counts.

If the project has a web app too, `npx agentlane up --platform web` opens it from the same Metro server. `up` starts the web app by itself on a machine that can't build for iOS, such as one with no Xcode, no simulator runtime or no CocoaPods, and on Linux. It does the same for a project it can't build for iOS: one outside git, one on an Expo before 52, which has no fingerprint, or one whose `platforms` in `app.json` leaves iOS out. It then says what iOS needs.

`up` leaves these to you, and says so before it starts anything:

| What it finds | What to do |
| --- | --- |
| An `ios` folder that git doesn't ignore, also one added after `up` wrote `agentlane.json` | If Expo generated it, add `/ios` to `.gitignore`. If it's your own code, put your build in the `build` hook, since `up` can't tell which scheme to build. |
| A start script that loads its variables with a tool such as `dotenv` | Write `agentlane.json` with your own build in the `build` hook, and give it those variables. |
| `expo start --ios`, `--android` or `--web` as the only start script | Add a script that runs `expo start` alone. Those flags open a simulator or browser that no lane owns. |
| A `.expo` folder that git doesn't ignore | Add `.expo/` to `.gitignore`. |
| An app that needs Android, or a React Native app without Expo | Write `agentlane.json` with an `app` block, or [ask your agent to](getting-started.md). |

Two more show once the packages are installed, and `up` then stops before the build. An app config that reads a file outside the app's folder can't be read in the copy, so move that file into the folder. An app config with a value that changes with the clock, such as a build number made from the date, would need a new build at every `up`, so `up` names the setting for you to pin.

### Files and data

An env file that git ignores isn't in a fresh worktree. When another worktree has one, `up` names it and leaves the copying to you, since it may hold secrets. It leaves out what may be a credential when it prints a script.

**Until each lane has a database of its own, your lanes may share one.** `up` says so each time it starts the app, and so does `doctor`. [Setup](setup.md) gives each lane its own. When `up` finds no sign of a database, it says that too: if the project has one, set [`setup.database`](config.md#setup) to `"open"`.

## Choosing a platform

`--platform` picks `ios`, `android` or `web`. Without it, `up` uses `app.platform` from the config, or `web` when the config declares only a web app. A lane can hold a device and a browser at once: `up --platform web` after `up --platform ios` keeps the simulator and adds the browser.

```sh
npx agentlane up --platform android
npx agentlane up --platform web
```

A service limited by `platforms`, such as Metro for the mobile app, is left out of a web `up`.

## Running it again

Run `up` again in the same folder and it reuses the lane. It keeps every healthy service. A service that fails its check is replaced, and the line names the old pid and the check that failed. `--no-setup` skips the setup hook when it already ran in this worktree.

When a step fails, the lane stays, so the next `up` picks up where it stopped. If an `up` was cut off while the install it worked out ran, as by an agent's time limit, the next one deletes the half-written `node_modules` and installs again. It deletes only a folder that such an install made and nothing has changed since. `up` releases the lane only when it made the lane in this run and a precondition refused before anything started, or when a project with no config didn't start.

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

With no lane in the folder, `exec` brings one up first, as `up` does with its defaults, and runs the command once doctor passes. `up`'s steps and doctor go to stderr, so stdout carries only the command's output. When `up` ends not ready, `exec` exits as `up` would and the command doesn't run. The lane stays up after the command, as after `up`. When one agent or session runs two `exec` calls at once in a folder with no lane, they bring up one lane and both commands run in it, or, when that `up` fails or ends not ready, neither does. An `exec` that the `up`'s own hooks or resources run goes straight into the lane, and so does one that a command under `exec` runs, with an agent above them or none. When an `exec` is killed during its `up`, as by Ctrl-C or an agent's timeout, the next `exec` finishes that `up` before its command runs. So a project's scripts can run their commands under `exec` whether or not anyone ran `up` first. With no `agentlane.json` in the folder or above it, `exec` lets `up` work one out, and refuses with exit 3 where `up` can't.

`--platform` and `--no-app` go before `--` and mean what they mean for `up`: `exec --platform web -- npx playwright test` brings up the web app, and `exec --no-app -- pnpm test` the project's data alone, with no simulator, browser or build. On a lane that is already up, `exec` runs the command in it as it is, and `--no-app` changes nothing there. On a lane not yet up for the platform, or whose last `up` for it failed or ended not ready, `exec --platform` first does what `up --platform` does there, such as adding the web app to a lane brought up with `--no-app`, and refuses where `up` would. On a lane up and ready for that platform, the command runs at once with its variables. `--devices` gives the command more simulators or emulators from the pool while it runs, as [More devices for one command](devices.md#more-devices-for-one-command) describes.

`exec` brings a [parked](lanes.md#parking) lane back before the command starts, and counts as a call on the lane once a minute while the command runs. The command reads what was piped to `exec`, and a Ctrl-C in the terminal reaches it. `exec` exits with the command's exit code.

`exec` ends with the process that ran it, or with any process above it, such as the terminal or Claude Code. When one of them exits while the command runs, as when an agent's shell is killed, `exec` sends SIGTERM to the command and every process under it, then SIGKILL to whatever still runs 5 seconds later, and exits 129. So a test run or server started under `exec` doesn't outlive the agent that started it. If the caller is already gone when the command would start, the command never runs. Under Codex, its shared app-server daemon and the processes above it don't count, since that daemon outlives the Codex window that started it.

`up --json` prints the result as JSON instead: the lane, the platform, the web app's URL, the variables, each step with its time, and the doctor report.

## Releasing

```sh
npx agentlane release
```

`release` in the same folder stops exactly the processes `up` started, the browser and its driver included, runs the teardown hook and each resource's teardown, and frees the lane. The evidence folder stays. When the session ends, its hook does this for you.

`up` on a [parked](lanes.md#parking) lane brings back its device, its services and its app on the same ports, with the same data.
