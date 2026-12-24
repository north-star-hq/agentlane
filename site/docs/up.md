---
title: "Run the app in a lane"
short: "Start a browser, a mobile app or just the data for a test."
summary: "Run `agentlane up` to get a working app on free ports. Run it again to keep healthy services and replace any that failed their checks. Each session can work in the same lane while it edits, tests and retries."
---

## Pick a starting point

| What your change needs | Start with |
| --- | --- |
| A web or Expo project with no `agentlane.json`, running for the first time | [`npx agentlane up`](#in-a-project-with-no-config-yet) |
| A browser and the services for the web app | `npx agentlane up --platform web` |
| An iPhone simulator or an Android emulator | `npx agentlane up --platform ios` or `--platform android` |
| Android beside an iPhone that is running, or the other way round | [`npx agentlane up --platform android`](#a-second-phone-in-the-same-lane) in the same folder |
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
| background services | On iOS, turns on the simulator's background services the installed app uses, and lists [what is off](devices.md#background-services). On Android, turns on the [preinstalled apps](devices.md#lighter-emulators) the installed app uses, and the others off. |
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
agentlane up: setup: the setup hook ran (0.1 s)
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
agentlane up: when your task is done, end this lane: npx agentlane release   (agentlane also ends it once your session ends)
```

## In a project with no config yet

In a web or [Expo](#an-expo-app) project that has no `agentlane.json`, `up` works one out. It reads the start script in `package.json`, the lockfile, the env files' variable names and the code, and prints each thing it settled on with the file that says so:

```text
agentlane up: no agentlane.json here, so up worked out how to start this project:
agentlane up:   start: exec npm run dev -- --port "$AGENTLANE_WEB_PORT" --strictPort --host 127.0.0.1   (the dev script in package.json: vite)
agentlane up:   install: npm ci --no-audit --no-fund, only when node_modules is missing   (package-lock.json is its lockfile)
agentlane up:   database: lanes may share one   (DATABASE_URL in .env.example, pg in package.json)
agentlane up:   sign-in: none   (no sign of one in the dependencies, env files or code)
agentlane up:   this does what `npm install` and `npm run dev` would do here, and nothing worse
```

Then it starts the server on the lane's port. Once the server answers there, `up` writes `agentlane.json`, the only file of its own in the project. Change a wrong guess in that file, and commit it so other worktrees start from it. If the server fails or never answers, `up` writes nothing, releases the lane it made and prints the end of the server's log. If that `up` is killed before the app answers, run it again: until then `exec` and `restart` do nothing in its lane, and say so.

It starts Next.js, Vite, SvelteKit, Astro, React Router, Nuxt and other common dev servers, and a Node server of your own that takes its port from the environment.

**`up` does what `npm install` and `npm run dev`, or your package manager's own two, would do there, and nothing worse.** It also refuses what your scripts visibly do to data or to production. Before it starts anything, it reads each command that the start would run: the script with its `pre` and `post` scripts, what nodemon executes, the config `wrangler dev` uses, the install scripts of every package in the repository, and what a monorepo's root script does around the app. Generating code, such as `prisma generate`, is fine. When it doesn't know a command, or can't tell what to start, it stops before it claims anything, names what it found and says what to do next:

| What it finds | What to do |
| --- | --- |
| A script that starts several things | Declare each server under [`services`](services.md). |
| A command it doesn't know to be harmless before, after or around the server, such as `prisma migrate deploy` | Write `agentlane.json` with the steps you want in the `setup` hook. |
| Production: a script, mode, environment or env file with that name | Add a dev script. `up` never starts production. |
| An install script it doesn't know, in any `package.json` of the repository | Write `agentlane.json` with an install in the `setup` hook that you know is safe to run in every lane. |
| Several apps in one repository | Pick one of those it says it can start: `npx agentlane up --worktree apps/web`. It says what stops each of the others. |
| A server with a number for its port in the code or the script | Make it read the port from the environment. |
| A file that Node loads before the server, by `NODE_OPTIONS` or a flag such as `-r`, when `NODE_OPTIONS` names a file of the project or `up` can't work out which file it is, as with `$PWD/setup.cjs` | Write `agentlane.json` with the command that starts the app, once you know what that file runs. |
| A server that speaks HTTPS, such as `next dev --experimental-https` | Take the flag out, or write `agentlane.json` with a start command without it. A lane opens its web app over HTTP. |
| No start script, or an app in another language, also when Vite serves its styles and scripts | Write `agentlane.json`, or [ask your agent to set the project up](getting-started.md). |
| A config on the default branch, or one somebody wrote in another worktree | Bring that one here with the command `up` prints. |

`up` reads the scripts and not all that they lead to. It doesn't stop or warn you for these:

- What the server's own code does when it starts, such as a migration it runs itself, or production settings it takes from an env file.
- Git hooks that an install sets up, as `husky` does. In a git worktree, they can be the ones your other worktrees use too.
- An app in a folder below a lockfile it has nothing to do with. `up` installs what that lockfile lists, so the app's own packages may be missing.

A clone made for one branch, as cloud agents often get, may not have the default branch. `up` then starts the app, says that it couldn't look for a config there, and prints the command that does.

While part of the setup is open, `up` ends on what to do next: how to run the project's tests in this lane, whether lanes may share a database those tests write to, what isn't set up yet, and a question for your agent to put to you, with what to do after a yes and after a no.

```text
agentlane up: ready in 5.4 s; logs in ~/.local/state/agentlane/lanes/816197a7
agentlane up: the web app is at http://localhost:41300/
agentlane up: run the project's tests in this lane: npx -y agentlane exec -- npm test
agentlane up: database: this project's lanes may use one development database together, so what one lane writes can change what another sees
agentlane up: not set up yet: a database for each lane and a guide to checking this app
agentlane up: ask the person you work for: "Shall I finish setting up agentlane in this project? Still missing: a database for each lane and a guide to checking this app. It adds agentlane to package.json and some files for you to review."
agentlane up: after a yes, run: npx -y agentlane init --agents claude
agentlane up: after a no, set "database" and "guide" to "later" under "setup" in ~/code/shop/agentlane.json, and up won't ask again. Either way, carry on with your task
agentlane up: when your task is done, end this lane: npx -y agentlane release   (agentlane also ends it once your session ends)
```

The tests line shows when `package.json` has a script whose name says it runs the tests once: `test`, `test:run`, `test:ci`, `test:unit`, `test:e2e` or `e2e`. A part set to `"later"` is not asked about again. The warning about a shared database stays until each lane has its own. Once an agent is connected, a yes leads to `skills get setup` and no longer to `init`. Once nothing is open and no database is shared, only the web app's address and the way to end the lane are left.

### An Expo app

In an Expo project, `up` builds the iOS app and opens it on the lane's own simulator:

```text
agentlane up:   app: iOS   (an Expo project with no ios folder of its own)
agentlane up:   start: EXPO_NO_TYPESCRIPT_SETUP=1 exec npm run start -- --port "$AGENTLANE_METRO_PORT"   (the start script in package.json: expo start)
agentlane up:   bundle id: read from the build   (app.json names none)
```

It builds the app itself and doesn't use Expo Go, so a project with config plugins or native packages starts the same way as a new one. Expo's prebuild changes `package.json` and `app.json`, so it runs on a copy in `.expo/agentlane`. That copy goes when the build ends, also when no `up` waits for the build any more. It has the files git lists, plus env files and native files such as `GoogleService-Info.plist` that git ignores beside them. `up` writes `agentlane.json` once Metro has bundled the app's JavaScript and the app keeps running on the simulator.

The first build takes minutes. If your agent's time limit cuts `up` off, the build goes on without it. Run `up` again: it waits for that build, or takes it when it's done. A build that still runs when its lane is released or parked ends with it, and so does one that a later `up` of the lane has no use for, since the cache has what it needs.

The finished build goes into the [build cache](build-cache.md), so the next worktree with the same native code installs it in seconds. Its key is Expo's own fingerprint, plus what that misses: native files such as Swift in the app and in the workspace packages it needs, and everything in the folder of a config plugin of your own. The versions of Xcode and CocoaPods count too. A change to other JavaScript builds nothing. If the native code changes while `up` is building it, `up` says so and builds it once more before it opens the app.

Lanes with their own ports in `.env` share a build, because Metro gives the app those values. Where the native code is built with env values, they count. That is so with a package that compiles the env file into the app, such as `react-native-config`, and when a config plugin of your own reads `process.env`. A change to any line then builds the app again, except an `EXPO_PUBLIC_` one that no plugin of yours reads. So does another value in the shell for a variable that a plugin names, as `process.env.API_URL`, `process.env['API_URL']` or `const { API_URL } = process.env`.

A plugin may also take the environment without naming a variable, as `process.env[name]`, `{ ...process.env }` or `const env = process.env` does. Then `up` can't tell which values the app is built with, so lanes don't share that build, and `up` says which file and line is the reason. The lane keeps its own build until the native code or anything in its environment changes. When a plugin runs another program, or reads a variable through an installed package such as `getenv`, `up` doesn't see which one. Read it in the plugin as `process.env.NAME` and pass it on.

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

**Until each lane has a database of its own, your lanes may share one.** `up` says so each time it starts the app, and so does `doctor`. [Setup](setup.md) gives each lane its own. An env file that a script names counts under any name. One `up` couldn't read, one outside the app's folder that a script loads, and a dev server that sends requests to another machine count as data the lanes may share. When `up` finds none of these and no sign of a database, it says that it found no data the lanes share, and `doctor` [looks again](doctor.md#what-is-left-to-set-up) each time. That is what it found and no more: if they do share some, set [`setup.database`](config.md#setup) to `"shared"`.

## Choosing a platform

`--platform` picks `ios`, `android` or `web`. Without it, `up` uses `app.platform` from the config, or `web` when the config declares only a web app. In a config with [`apps`](config.md#apps), `up` opens the first app listed, and `--platform` the only app that can run there. When several can, `up` starts nothing and prints the command for each, such as `up --on admin`. When none can, it says which line in the config lets one. Several platforms with commas [come up side by side](#a-second-phone-in-the-same-lane). What the lane has already stays: `up --platform web` after `up --platform ios` keeps the simulator and adds the browser.

```sh
npx agentlane up --platform android
npx agentlane up --platform web
```

A service limited by `platforms`, such as Metro for the mobile app, is left out of a web `up`.

## A second phone in the same lane

With an iPhone running, ask for Android in the same folder:

```sh
npx agentlane up                       # the iPhone
npx agentlane up --platform android    # an Android phone beside it
```

The Android phone gets the app installed, launched and signed in. It uses the lane's servers and data, so what you add on one phone shows on the other. The iPhone keeps running, no healthy server restarts and no resource's `create` runs again. Your `setup` hook does run, as on every `up`, since a platform may need an install of its own. `--no-setup` skips it.

- **Names.** A phone goes by its platform, `ios` or `android`, and the browser is `web`. In a project with [`apps`](config.md#apps) each goes by its app's name. To give one another name, pass it with the platform, `up --platform ios --on tablet`, or with the app where there are `apps`, `up --on seller --app shop`. `up --on tablet` brings that one up again later. A name the lane doesn't have is refused unless you say what it is, since it may be a typo.
- **Your hooks.** Each hook runs for one phone, and gets that phone's `AGENTLANE_DEVICE`, `AGENTLANE_PLATFORM` and `ANDROID_SERIAL`, and its name in [`AGENTLANE_ON`](environment.md#only-in-some-commands). An iPhone's hook gets an `ANDROID_SERIAL` that no phone has, so Gradle's device tasks can't reach another lane's emulator from it.
- **No room.** When there is room for one of two, the first one named gets it. When the pool or the memory budget is full, `up` refuses at once and says what uses the room. It doesn't wait, and the lane and its other phone stay as they were.
- **A step that fails.** The phone that was joining stays in the lane, and the next `up --platform android` goes on from there. The first phone and the servers aren't touched. `release --on android` gives the new one back. An emulator that never boots is given back at once.
- **Two of one platform.** Give the second a name, and a type if you want another size: [two sizes side by side](devices.md#two-phones-of-one-platform).
- **Two at once.** `up --platform ios,android` brings up both side by side, in a new lane or one that has either. The setup hook runs once, with the variables of the first one named, and the servers and data are started once. If a phone needs an install of its own, have the hook do it for both, or bring them up one after the other. When one phone fails, the other stays up, and `up` says which is ready and how to try the other again. In a parked lane the phones you name come back first. When there is room for only one of them, that one comes up, and `up` says how to try the other again. When there is room for none, the lane stays parked with all it has. When both are refused before a build, a lane that this `up` made goes too. The exports it prints are the ones both share, so `AGENTLANE_DEVICE` isn't among them, also when only one phone is ready. Two separate calls may bring up a phone each at the same time too. The second one's `setup` hook then waits while the first builds, since a fresh install could take away what the build reads.
- **Given back meanwhile.** When a phone is given back while its `up` still runs, that `up` stops there and says so. It does nothing more on the phone, which another lane may have by then.

A second browser works the same way, for [two signed-in users](browsers.md#two-signed-in-users) of one website: `up --platform web --on seller`, or `up --on seller --app shop` in a project with `apps`. It starts signed out unless you add `--signin`.

Lines about one phone start with its name once the lane has another. [What a lane holds](lanes.md#several-phones-and-browsers) says how they live and end together, and [`doctor`](doctor.md#a-lane-with-several-phones) checks them all.

## Running it again

Run `up` again in the same folder and it reuses the lane. It keeps every healthy service. A service that fails its check is replaced, and the line names the old pid and the check that failed. `--no-setup` skips the setup hook when it already ran in this worktree.

When a step fails, the lane stays, so the next `up` picks up where it stopped. If an `up` or `agentlane setup` was cut off while the install that `up` worked out ran, as by an agent's time limit, the next one deletes what that install left and installs again, also when only your project's own install scripts were still to run. It deletes only a `node_modules` that install was seen to make. One in which any file has changed since, however deep, stays whole, and each `up` installs over it until an install succeeds. One it can't tell the maker of stays as it is, and `up` says so. `up` releases the lane only when it made the lane in this run and a precondition refused before anything started, or when a project with no config didn't start.

## Only the data: `--no-app`

Tests that read the project's database need its data, not its app. `up --no-app` brings up the data alone:

```sh
npx agentlane up --no-app
npx agentlane exec -- pnpm test
```

`npx agentlane exec --no-app -- pnpm test` does both in one call when the folder has no lane yet.

It runs the preflight with only the checks that need no device or browser, the preconditions that name no platform, setup, the `shared` step with the shared services the resources need, the resources, and doctor. It claims no device, browser or port, and builds, starts and launches nothing. The commands then run under `exec`, which gives them the resources' values.

- A project that declares no resources is refused, since there is no data to bring up.
- `--no-app` can't be used with `--platform`, `--on`, `--app`, `--no-cache`, `--refresh-cache` or `--timeout`, since it builds nothing and waits for no simulator.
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

`up` prints the lane's variables on stdout as shell exports, and everything else on stderr. The result comes last, so the end of the output says how it went:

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

`exec` brings a [parked](lanes.md#parking) lane back before the command starts, and counts as a call on the lane once a minute while the command runs. The command reads what was piped to `exec`, and a Ctrl-C in the terminal reaches it. `exec` exits with the command's exit code, unless its tests ran against another worktree's code.

### A command for one phone or browser

In a lane with [several phones or browsers](lanes.md#several-phones-and-browsers), `--on` says which one a command is for:

```sh
npx agentlane exec --on android -- npm run e2e
```

The project's scripts need no change. The command gets that phone's [variables](environment.md#in-a-lane-with-several-phones-or-browsers) and its name in `AGENTLANE_ON`, and the `maestro` and `adb` it calls reach that phone alone. It always gets the lane's own id, ports and resource values. The `adb` refuses the serial of any other phone, except those that `--devices` borrowed for the command.

An `exec` that the command runs is for the same phone, unless it names another. `--platform` with that phone's own platform means the same phone too. Once the lane has given the phone back, such an `exec` runs nothing and says so.

With several names, the command runs once for each, at the same time. One test script then covers both platforms:

```text
$ npx agentlane exec --on ios,android -- npm run e2e
ios: 12 passed
android: 11 passed, 1 failed
agentlane exec: ios exited 0 and android exited 1
```

Each line starts with the name it came from, and the last one, on stderr, says how each command ended. `exec` exits with 0 only when all of them did, and otherwise with the code of the first that didn't, in the order you named them. All start once every phone is ready. One that can't come back, that was given back meanwhile, or whose command can't start, is reported and doesn't stop the others. These commands read nothing from stdin and have no terminal. Ctrl-C and SIGTERM to `exec` stop all of them, and when one ends, `exec` stops what it left running. In a pipe such as `| head`, each ends when it writes after the reader has gone. The commands share the lane's data, so tests that reset it can't run side by side.

Without a name, a database script or a unit test runs as in any lane. A command that needs a phone doesn't get one by guesswork:

- With several phones, `AGENTLANE_PLATFORM` is unset, and `AGENTLANE_DEVICE` holds a text that no phone has for an id and that says how to name one. So `simctl install "${AGENTLANE_DEVICE:-booted}"` fails, where with the variable unset it would reach whichever simulator is booted, another lane's too. The lane's `maestro` and `adb` run only when they are given the id of a phone the lane holds, as in `maestro --udid` and `adb -s`. Otherwise they refuse, list the names and print the command to run instead. `adb devices` and other calls that need no phone still work.
- `./gradlew connectedCheck` and Gradle's other device tasks fail too, since on their own they would run on every emulator on the machine. In a lane with several phones, a command that isn't for an Android one gets an `ANDROID_SERIAL` that no phone has and that says what to do: `Connected device with serial 'none - name the Android phone with npx agentlane exec --on android' not found!`
- With several browsers, `playwright-cli` and `agent-browser` refuse in the same way. The project's own Playwright tests get the saved sign-in of the first browser.
- A phone that was put away counts too. Naming it brings it back. One whose last `up` failed is [brought up again](lanes.md#parking) first when it is named.

With a browser's name, the CLI of a driver that isn't that browser's refuses, and says which one to use.

`--on` takes only what the lane has, so a typo fails, adds nothing and leaves a parked lane parked. `exec --platform android` still adds an Android phone to a lane without one. It also finishes an `up` that failed. There is no `--on all`, since a command acts on what it is for.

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

Each command under `exec` leaves a record in the `runs` folder of the lane's folder: the command, the phone or browser it named, its exit code, when it started and ended, whether it was `verified`, `unverified` or `wrong-code` and why, and the worktree's branch and commit and whether it had uncommitted changes, before and after. A run of Playwright also keeps how Playwright said it ended, with its counts of passed, failed, flaky and skipped tests and of those that never ran. The newest 50 test runs are kept, and the newest 50 other commands. In the command, agentlane keeps the words it knows to be plain: programs, package scripts, the names of options and variables, numbers, files that exist, addresses on this machine without their login and query, and the tests a known runner is told to run. Of an address on any other machine it keeps the scheme, host and port. Every other word becomes `[secret]`, and so does whatever follows an option such as `--password`.

The value of an option or a variable stays only when it is itself a file, a small number or an address, or when the option belongs to a known runner or package manager and names a test, a project, a browser or the like.

The reason in the record names test runners, and servers by scheme, host and port, and calls any other script `a script`. A record that can't be written changes nothing for the command. Its tests may then be unverified.

`exec` ends with the process that ran it, or with any process above it, such as the terminal or Claude Code. When one of them exits while the command runs, as when an agent's shell is killed, `exec` sends SIGTERM to the command and every process under it, then SIGKILL to whatever still runs 5 seconds later, and exits 129. So a test run or server started under `exec` doesn't outlive the agent that started it. If the caller is already gone when the command would start, the command never runs. Under Codex, its shared app-server daemon and the processes above it don't count, since that daemon outlives the Codex window that started it.

`up --json` prints the result as JSON instead: the lane, the platform, the web app's URL, the variables, each step with its time, and the doctor report. While part of the setup is open or lanes may share a database, `next` holds the tests command, that warning, what is open, and the question to ask with what to do after a yes and a no. Otherwise it is `null`. When `up` ends not ready, the JSON holds all of that and `error`, with what `up` said, and `next` is `null`. When `up` stops before that, as when it refuses or a step fails, the JSON holds `error` alone.

## Releasing

```sh
npx agentlane release
```

`release` in the same folder stops exactly the processes `up` started, the browser and its driver included, runs the teardown hook and each resource's teardown, and frees the lane. An `agentlane exec` in either runs its command with that lane's variables and brings up no lane. The evidence folder stays. When the session ends, its hook does this for you.

`up` on a [parked](lanes.md#parking) lane brings back its device, its services and its app on the same ports, with the same data.
