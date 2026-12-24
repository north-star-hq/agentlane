---
title: "agentlane.json"
short: "The config file, field by field."
summary: "`agentlane.json` says what a lane of the project holds: the mobile app, the web app or several apps by name, the services and their ports, per-lane resources, hooks, preconditions, capture hygiene, the build cache and the driver. `up`, `doctor` and `restart` read it from the current folder or the ones above it, and `agentlane schema` prints its JSON Schema."
---

The `setup` skill writes this file for you. This page is for reading it and changing it by hand. The site builds each field table from the JSON Schema in the package, so the tables match the version they document.

Point `$schema` at the copy in `node_modules` and your editor checks the file as you type:

```json title="agentlane.json"
{
  "$schema": "node_modules/agentlane/schema/agentlane.schema.json"
}
```

`doctor`'s `config` line validates the file and names each field that breaks the schema. `npx agentlane schema` prints the schema. Every command in the file runs with `sh -c` in the folder that holds `agentlane.json`, with the lane's `AGENTLANE_*` variables, the values of its resources, and `LANG` and `LC_ALL` set to a UTF-8 locale: `en_US.UTF-8` on macOS and `C.UTF-8` on Linux. [Environment variables](environment.md) lists what each command gets.

## Top level

<!-- generated: config top -->

## app

The mobile app: what `up` builds, installs and launches on the lane's simulator or emulator. `app.ios` and `app.android` hold what differs per platform, and replace `bundleId`, `output` and `device` when `up` runs for that platform.

<!-- generated: config app -->

## web

The web app: the service that serves it and the page to open. `up --platform web` claims ports and a browser, no device, starts the services and opens the page.

<!-- generated: config web -->

### web.browser

The lane's own browser. [Browsers for web apps](browsers.md) explains the drivers.

<!-- generated: config browser -->

## apps

The project's apps by name, for a project with several on one backend, such as a shop and its admin site, or a rider app and a driver app. A project uses `app` and `web`, or `apps`, never both.

agentlane 0.8.0 and older refuse a config with `apps`. Update agentlane in every project on the Mac before you add it, not only in this one: any project's agentlane can clean up a lane that was left behind, and an older one that can't read the config skips its `teardown` hook, so the lane's data stays.

```json title="agentlane.json"
{
  "apps": {
    "shop": { "service": "shop" },
    "admin": { "service": "admin", "hooks": { "signin": "node scripts/admin-login.mjs" } },
    "driver": {
      "platform": "ios",
      "bundleId": "com.example.driver",
      "scheme": "driver",
      "launch": "dev-client",
      "output": "driver/build/Driver.app",
      "hooks": { "build": "driver/scripts/build-ios.sh", "signin": "node scripts/driver-login.mjs" }
    }
  },
  "services": {
    "api": { "type": "api", "start": "pnpm --filter api dev", "ready": { "kind": "http", "path": "/health" } },
    "shop": { "type": "web", "start": "pnpm --filter shop dev", "ready": { "kind": "http", "path": "/" }, "platforms": ["web"] },
    "admin": { "type": "web", "start": "pnpm --filter admin dev", "ready": { "kind": "http", "path": "/" }, "platforms": ["web"] },
    "metro": { "type": "metro", "start": "pnpm --filter driver start", "ready": { "kind": "http", "path": "/status" } }
  },
  "hooks": {
    "setup": "pnpm install",
    "signin": "node scripts/customer-login.mjs"
  }
}
```

An app with a `platform` is a phone app, and one without is a website:

- **A phone app** takes the fields of [`app`](#app), and these:

<!-- generated: config apps-phone -->

- **A website** takes the fields of [`web`](#web), and this:

<!-- generated: config apps-website -->

**Names.** A name is lowercase letters, digits and dashes, and starts with a letter. No app can be called `ios`, `android`, `web` or `all`.

**Platforms.** A phone app runs on its own `platform`. It runs on the other one too when it has an `ios` or `android` block for it, with the fields that differ there. Write `"android": {}` when nothing differs there. An app moved here from `app` needs that block to keep running on both.

**Which app `up` opens.** `up` opens the first app listed, here the shop. `up --platform ios` opens the only app that can run there, here the driver app. `up --platform web` fits both the shop and the admin site, so it starts nothing and prints the command for each. `up --on admin` opens the one you name. In the lane each goes by its app's name, so a plain `up` here gives a browser called `shop`, and `release --on shop` gives that one back.

**All of them in one lane.** Open each by its name, and they share the lane's servers and data, so an order placed in the shop shows in the admin site and the driver app:

```sh
npx agentlane up                    # the shop
npx agentlane up --on admin,driver  # the admin site and the driver app beside it
```

**A second one of an app.** Pick a name for it and say which app it is with `--app`: `up --on seller --app shop` opens a second browser on the shop, for [another signed-in user](browsers.md#two-signed-in-users). Every other command needs only the name, as in `look --on seller`.

**Hooks.** An app's own `build`, `launch` or `signin` runs in place of the project's hook of that name. Here `admin` and `driver` sign in with their own scripts, and `shop` with the project's. Each app's first phone or browser signs in with its hook. A hook gets its app's name in `AGENTLANE_APP_NAME`, so one script can build or sign in all of them, as in `sh scripts/build.sh "$AGENTLANE_APP_NAME"`. `setup` and `teardown` belong to the project: `setup` runs on every `up`, whichever app it opens, and `teardown` once, when the lane ends.

**Services.** Everything outside `apps` belongs to the project. Each app gets all the services, except those whose `platforms` leave its platform out and the bundlers only other apps use. So `metro` runs for `driver` alone, and `shop` gets `api`, `shop` and `admin`. A bundler starts with the first phone that loads from it, and stops when `release --on` gives back the last one that was opened on it. One that has to stay, because a phone still runs what it was opened with before the config changed, shows as a warning in `doctor`. With several services of type `metro` or `web`, each app names its own in `bundler` or `service`. A phone app with `launch` set to `hook`, such as a native one, has no bundler unless it names one.

**Changing the list.** A lane remembers which app each phone and browser is for. When one of those apps is renamed or removed, the lane keeps its data, its services and its other apps, also after it was parked. A renamed app counts as a new one. `up` and `device reset-app` refuse for the phone or browser whose app is gone. `exec` still runs there, without that app's own values. Each says how to give the phone or browser back, and which command opens an app that is listed.

**A config for each app.** In a monorepo, each app's folder can have an `agentlane.json` of its own instead. Both apps can be up in one worktree's lane. `doctor` checks each by its own config, and a parked lane brings each back with its own hooks. `up --on` a phone or browser of the other folder's app says which folder to run it in, and changes nothing. `up --platform ios` is for the app of the folder you run it in, so it opens that one on the lane's iPhone, also when the iPhone had the other app. An app that gave its phone back no longer decides whether the lane wakes: a check of it that fails, a mistake in its `agentlane.json` or a branch without its folder doesn't stop the apps the lane still has. Servers only that app used start again when they can, and the call says which didn't. A service that both configs name is one server, so `api` in both is shared. When the two start it with other commands or in other folders, `up` says so as the second app joins, and the one that started first serves both. Two apps that each load from a server of their own need a name for each. `up` refuses a second `metro` that starts something else, also when both apps come up at once, and when the second app would take over the first one's phone while its `metro` still runs. An app that gave way to another on its phone no longer has the lane's bundler address. Opened by hand, a React Native app then loads from port 8081, which may be another project's server, so open it with `up` in its folder.

## services

The long-running servers the apps need, by name. A name is lowercase letters, digits and dashes, and it becomes the port variable: `api-v2` gets `AGENTLANE_API_V2_PORT`. [Ports and dev servers](services.md) shows them in use.

<!-- generated: config service -->

### ready

`ready` is one of two checks. An HTTP check:

<!-- generated: config ready-http -->

Or a TCP check, which passes when the port accepts a connection:

<!-- generated: config ready-tcp -->

## resources

Data each lane gets its own copy of, such as a database, by name. `up` runs each `create` once per lane, in the order listed, after the setup hook. Teardowns run when the lane ends, last created first. A resource whose data lives in a shared service names it in `needs`. [A database per lane](resources.md) walks through one.

<!-- generated: config resource -->

## shared

The servers the lanes of a repository use together, such as the database server each lane's database lives in, by name. A lane needs one when one of its resources or services names it in `needs`. agentlane starts it in `up`'s `shared` step, when a parked lane wakes, and before a teardown that needs it, and stops it 5 minutes after the last lane that needs it parks or ends. It never removes one. `start` and `stop` must cope with running twice and with finding the server already in the state they set, and `stop` must keep the data. [A server the lanes share](shared.md) walks through one.

<!-- generated: config shared -->

## hooks

Shell commands the project owns. Each one reads the lane from the environment, runs without asking anything, and exits non-zero when it didn't do its job. `up` writes each hook's output to `hooks/<name>.log` in the lane's folder.

<!-- generated: config hooks -->

## preconditions

Checks `up` runs before a slow step, each with the fix to print when it fails. Use one per tool a hook calls that the project doesn't install, one for the dependency install, and one per env file a hook needs. A precondition checks state, such as that Docker is running, and never starts a server: a server the lanes need goes under `shared`, where agentlane also stops it.

<!-- generated: config precondition -->

```json title="agentlane.json"
{
  "preconditions": [
    { "name": "CocoaPods is installed", "run": "command -v pod", "fix": "brew install cocoapods", "platforms": ["ios"] },
    { "name": "node_modules is installed", "run": "test -d node_modules", "fix": "run pnpm install", "before": "build" }
  ]
}
```

## hygiene

What capture hygiene sets on the lane's device. Leave it out for the defaults: the location 37.3349, -122.009, and light appearance. [Simulators and emulators](devices.md#capture-hygiene) lists every step.

<!-- generated: config hygiene -->

## simulator

What the lanes' simulators and emulators keep on beyond what the app uses: iOS [background services](devices.md#background-services) and preinstalled [Android apps](devices.md#lighter-emulators). Both sections list the features by name. One list can hold names of both platforms, and each device takes its own.

<!-- generated: config simulator -->

## buildCache

Lets `up` skip the native build when its inputs haven't changed. [The build cache](build-cache.md) explains the key.

<!-- generated: config buildCache -->

### A files input

<!-- generated: config cache-files -->

### A command input

<!-- generated: config cache-command -->

## setup

What is left to set up. `up` writes it when it [works out a config](up.md#in-a-project-with-no-config-yet) for a project that has none, and leaves `database` out when it finds no data the lanes share. Take a part out once it's finished and keep `setup` itself, even empty: [`doctor`](doctor.md#what-is-left-to-set-up) looks for the work behind each part. Set a part to `"none"` when the project needs none (for the database, when the lanes share no data), or to `"later"` when you don't want it now, so agents stop asking. When your lanes share some data on purpose, list its variables, as in `"database": ["KV_REST_API_URL"]`, or set `database` to `"shared"` when they share all of it. As long as they share any or may, `up` and `doctor` say so.

<!-- generated: config setup -->

## driver

<!-- generated: config driver -->

With a `driver` block, `up` and `doctor` check for Java 17, and `maestro` under `exec` is agentlane's Maestro build on the lane's device.
