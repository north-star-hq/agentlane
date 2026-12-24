---
title: "What a lane holds"
short: "Ports, a device or browser, data and processes, claimed per session and folder."
summary: "A lane is a running copy of your project for one session in one folder. It can hold a browser and a mobile device at the same time, both talking to the same API and test database. Another session can run the same app alongside it with different data."
---

## Two agents on one machine

A worktree separates the code an agent edits. A lane separates what that code runs. In the [Places walkthrough](verify.md), two sessions open the same project on one Mac.

| What we checked | First lane | Second lane |
| --- | --- | --- |
| Web app | `localhost:41300` | `localhost:41301` |
| API | Port `41200` | Port `41201` |
| After adding a place in the first browser | The browser and iPhone show it | The API still returns the original list |
| After releasing the first lane | The test database is gone | The API still answers on `41201` |

These are the ports from one run. agentlane picks free ports on your machine and passes them to the services and tests. Use different worktrees when the agents also need to edit different copies of the code.

## What's in a lane

| Part              | What the lane gets                                                                   | Passed to commands as                       |
| ----------------- | ------------------------------------------------------------------------------------ | ------------------------------------------- |
| Ports             | One free port per service, from that service type's block                            | `AGENTLANE_<NAME>_PORT`                     |
| A device          | A simulator or emulator from the pool, which no other lane can touch                 | `AGENTLANE_DEVICE`                          |
| A browser         | Its own profile folder, debugging port and driver session                            | `AGENTLANE_BROWSER_SESSION` and others      |
| Resources         | Its own copy of the data, such as a database, made by your `create` command          | the variables `create` exports              |
| Processes         | The services `up` started, each recorded by pid and start time                       |                                             |
| Logs and evidence | A folder of logs, and an evidence folder that outlives the lane by seven days        | `AGENTLANE_LOGS`, `AGENTLANE_EVIDENCE`      |

One lane can hold a device and a browser at once, so a project with a mobile app and a web app runs both in one lane. A lane brought up with `up --no-app` holds only its resources. [Environment variables](environment.md) lists every variable.

### Several phones and browsers

A lane can hold more than one phone and more than one browser, all on the same servers and data. [`up`](up.md#a-second-phone-in-the-same-lane) adds one to a lane that is running:

```sh
npx agentlane up --platform android
```

[`exec --on android -- <command>`](up.md#a-command-for-one-phone-or-browser) runs a project's own script on one of them, and `look`, `run` and the other commands take the same `--on`. Each goes by a name. The lane's first phone is called by its platform, `ios` or `android`, and its browser is called `web`. Another one takes a name of its own, such as `seller`, or its platform's name when the lane has none of that platform yet. In a project with [`apps`](config.md#apps) each is called by its app.

They live and end together:

- A call on any of them counts as a call on the lane, so none is parked while another is in use, and `keep` holds them all.
- A parked lane [comes back](#parking) with all of them.
- When the lane ends, each goes back to the pool, and the project's teardown hook runs once. In a lane with apps that each have a [config of their own](config.md#apps), each config's hook runs once.
- Each counts toward the pool's size and the memory budget. A phone added beside another never waits in the [queue](#queues): the lane gets it at once, or a refusal that names what holds the room and leaves the lane as it was.
- `status` lists each under its lane, with its name, whether it is running, put away or not up, and its device.

`release --on <name>` gives one back and frees its name. The lane keeps its servers, its data and the others, also when that was its only phone:

```sh
npx agentlane release --on android
```

It takes the exact name, so the same command run again never gives back another phone. While another call is adding or giving back a phone of that name, it waits, and says after a few seconds which process it waits for. If the lane has another phone under that name by then, nothing is given back. It is refused while a running `exec --devices` uses that phone with the ones it borrowed, and a browser that may still run stays with the lane until a later `release` has stopped it.

In a project with [`apps`](config.md#apps), a bundler that no phone of the lane loads from any more stops with it.

To free a phone's memory and go on with it later, [put it away](#putting-an-android-phone-away) instead.

Only agentlane versions after 0.8.0 know about the names. An older version on the same Mac shows each phone as a lane of its own, and its guard blocks the lane's own session from any but the first. Its calls and its `keep` count for them all. Its `release` leaves the others running until a newer version's next command, or until they have gone unused for 30 minutes. When it claims a phone for a lane that gave its own back, the lane can end up with two phones of one name: a call by that name then touches neither, and says how to give one back. Update agentlane in every project on the machine before you use more than one phone in a lane, and restart the agent sessions that began before the update, since their MCP servers still run the older version. A call from one of those on a parked lane brings back the lane's first phone alone, on whichever device is free. That can be the second phone's, with the second person signed in, and the older version doesn't say so. The next call of a newer version on that phone does, and [`up` for it](devices.md#two-phones-of-one-platform) starts its app with no data.

If your databases live on a [shared server](shared.md), all worktrees of the repository can use one server while each lane gets a separate database. A lane whose resources or services name it in `needs` keeps it running while the lane is active, neither parked nor ended, and agentlane stops it 5 minutes after the last such lane parks or ends.

## Claim and release

Most of the time you don't claim a lane yourself: `up` claims one and brings the app up on it. `claim` takes just the ports and a device, for scripts that start things their own way:

```sh
eval "$(npx agentlane claim --boot)"     # ports, and a booted simulator
npx agentlane exec -- printenv AGENTLANE_DEVICE
npx agentlane release
```

`release` stops exactly the processes the lane started, after checking each one's pid and start time, so it never stops a process that reused a pid. Then it runs the project's teardown hook and each resource's teardown, shuts the device down and frees the lane, with [every phone and browser it has](#several-phones-and-browsers). A teardown that fails is kept, and the next release or reap on the machine tries it again.

Once `release` has begun, adding a phone or browser to the lane is refused, and the refusal names the process that is ending it. One that another call is still preparing is waited for and then cleaned up like the rest.

## One lane per session and folder

The registry uses the owner and the worktree to find a lane. For an identified Codex thread it uses the thread ID. Most other agents use the owning process and its start time. Commands from that owner in the same folder reach the same lane without a lane ID.

- The same session in a second worktree gets a second lane. That is how parallel subagents of one session stay apart: each works in its own worktree.
- A distinct owner in the same folder gets a different lane. Two chats that share an owning process and folder can share a lane.
- Releasing touches only the caller's lane. A lane of another live session is refused, with its holder named and the command that recovers.

A script with no agent around it can pin the owner with `AGENTLANE_OWNER_PID`, the pid of a process that lives as long as the lane should. Without it, a lane claimed from a terminal, a CI job or cron belongs to the shell that ran agentlane. Every hook, service and command agentlane runs for that lane then gets `AGENTLANE_OWNER_PROCESS`, naming that shell by its pid and start time. So an `agentlane exec` in a script under `exec`, in a hook or resource of `up`, or in a service that `restart` starts again finds the same lane rather than bringing up another for its own shell. The nested call needs an agentlane later than 0.6.4: one made through another install at 0.6.4 or older, such as a project's `node_modules/.bin/agentlane`, doesn't read `AGENTLANE_OWNER_PROCESS`, so it finds no lane for its own shell and exits 3. An agent started under one of them, as by `agentlane exec -- claude`, still has lanes of its own, and its session end releases only those. Once that shell has ended, such a call refuses with exit 2 rather than take a process that reused its pid for the owner.

## The registry

The local SQLite registry coordinates port and device claims across projects. Each claim locks the registry just long enough to update the records. Slow device operations run outside that lock, so creating a simulator in one lane doesn't block another lane from releasing its ports.

`status` prints the registry path on the first line. It normally lives at `~/.local/state/agentlane/registry.sqlite`. [Environment variables](environment.md) can move it.

On a Mac with a 0.2.x registry and no newer registry, agentlane keeps using `~/.local/state/agent-env`. Both versions then see the same claims. In that folder, lane files live under `claims/` instead of `lanes/`, and pool devices use the prefixes `agent-env-pool-` and `agent-env-emu-`.

```text
lanes (1):
  d2bc030e  claude session 7f3c2a91 (pid 51204)  [alive]
      folder       ~/code/shop/.claude/worktrees/checkout-fix
      started      2026-10-13 22:18:09   idle 2s   last action: exec: maestro
      held         until 2026-10-14 00:18:11 (1h 59m left): the user is reviewing the checkout screen
      device       agentlane-emu-4c1d9a (Pixel 8, Android API 36 (Google APIs, arm64-v8a)) emulator-5584  booted
      ports        metro 41100, emulator 5584
      process      metro pid 51388 (started Tue Oct 13 22:18:40 2026 UTC)  running
```

A lane with [several phones and browsers](#several-phones-and-browsers) has one line for each, by name, in place of `device` and `browser`:

```text
      ios          running    agentlane-pool-8e52b0 (iPhone 17, iOS 26.5) 5F0C1A52-7C3E-4D0B-9A41-2B7D9E6C8F13  booted
      android      running    agentlane-emu-4c1d9a (Pixel 8, Android API 36 (Google APIs, arm64-v8a)) emulator-5584  booted
```

Each process the lane started shows as `running`, `gone`, or `can't tell` when `ps` can't read it. A pid that another process has taken counts as gone. After the lanes, `status` lists each shared service: whether it runs, the lanes that need it, and when it stops. `lanes --json` prints the same for tools, with the shared services in a top-level `shared` array and a lane's several phones and browsers in its `phonesAndBrowsers`. The machine-wide settings live beside the registry in `config.json`:

| Setting            | Default  | What it limits                                                     |
| ------------------ | -------- | ------------------------------------------------------------------ |
| `poolSize`         | 5        | Simulators in the pool                                             |
| `emulatorPoolSize` | 5        | Emulators in the pool                                              |
| `memoryBudgetGB`   | 20       | Memory that claimed devices may use together ([2 to 4 GB per simulator](devices.md#background-services), [4.5 or 6.5 GB per emulator](devices.md#lighter-emulators)) |
| `parkMinutes`      | 30       | How long after its last call a lane is parked                      |
| `ports`            | see below | The port block of each service type                               |

`idleHours` is still accepted and does nothing in this version: only agentlane 0.4.1 and earlier read it. Remove it once no project on the machine runs those versions. They refuse a `config.json` that sets `parkMinutes`, so leave that setting out while any project still runs them.

## Port blocks

Each service type takes its ports from its own block, so a lane's ports are easy to read and never collide with another type's:

| Type      | Ports         |
| --------- | ------------- |
| `metro`   | 41100–41119   |
| `api`     | 41200–41219   |
| `web`     | 41300–41319   |
| `browser` | 41400–41439   |

A service of your own type declares its block with `ports` in `agentlane.json`, and the machine's blocks win where they overlap. Before it hands out a port, the registry checks that nothing on the machine listens there, including processes agentlane didn't start. Blocks may not overlap the Android emulator's ports, 5554–5585.

## The device pool

Simulators and emulators come from a pool that every project on the machine shares. A free pool device of the type the lane asks for is reused, already set up, and only when none is free does agentlane create one. When the pool is full, a lane takes a free device of another type rather than deleting one, unless the config sets `strict`. [Simulators and emulators](devices.md) has the details.

## Queues

When the pool is full, `claim` and `up` wait in a queue, first come first served, for up to 600 seconds (`--timeout`). While it waits, the command names the lanes ahead of it and the holders of the devices. That is for a lane's first phone, also when a parked lane comes back. [Another phone](#several-phones-and-browsers) is given or refused at once, also when a call brings it back by name, and never goes ahead of a lane that waits for its first.

No lane takes over another, however long it has gone unused. A claim short of a device waits in the queue, and one short of ports is refused, naming the lanes that hold them. Lanes nobody uses give their devices back by parking, so the queue moves without anyone ending them.

## A lane's life

Parking frees the expensive parts of a running app while keeping its data. Releasing ends the lane and runs the cleanup commands. Neither action shuts down the coding agent.

| Event | What happens | When |
| --- | --- | --- |
| You run `release` | The lane ends and agentlane runs its teardown commands. | On request |
| The agent reports the session ended | A [session hook](guard.md#the-session-end-release) releases its lanes on supported hosts. | Once the host confirms the end |
| A live session stops using a lane | The lane parks unless you used `keep`. | After 30 minutes by default |
| No active lane needs a shared server | The [shared server](shared.md#when-it-stops) stops. | After 5 minutes |
| The owner process disappears | The sweep parks its lane. | Usually within 5 minutes with an active MCP server, otherwise when a sweep next runs |
| The owner stays gone | The sweep ends the lane. | 30 minutes after it discovered the owner was gone |

These are the thresholds for the [sweep](#the-sweep). When agentlane isn't running, cleanup waits until it runs again. A live owner's database stays intact during an idle break.

### What counts as a call

Idle time runs from the lane's last call. Every command and MCP tool that acts on the lane is a call: `up`, `exec`, `restart`, `doctor`, `keep`, `touch`, `look`, `run`, `screenshot`, `record`, `driver start`, `driver stop`, `evidence`, `device` and `park`. A long `exec` command, a long `up` hook and a long tool call each count once a minute while they run, so a 40-minute test suite never looks idle. A `simctl`, `adb`, `playwright-cli` or `agent-browser` command that the [guard](guard.md) lets through on the lane's own device or browser counts too. A call on one of the lane's phones or browsers counts for all of them. `status`, `lanes`, `driver status` and `evidence list` only read, and don't count.

### Parking

For a five-minute idle window, set `"parkMinutes": 5` in the machine's [`config.json`](#the-registry). The default is 30 minutes since the last call on the lane. The setting applies across projects.

A parked lane has stopped its dev servers, its browser, its driver and Maestro, and any screen recording. It has shut its simulator or emulator down and given it back to the pool, and removed the bundler pin, the dial defaults and the `adb reverse` rules it set. It keeps its ports, its resources such as its database, its browser's saved login, and its record. `status` says since when it has been parked and what its next call brings back, and `lanes --json` has a `park` field.

The next call brings everything back before it runs: `exec`, `restart`, `up`, any MCP tool, and the CLI's `look`, `run`, `screenshot`, `record`, `driver start`, `evidence` and `device`. The lane gets its own device back when that is still free, and another from the pool when it isn't, waiting in the queue as `up` does when the pool is full. It skips the setup hook and the resources' `create`, since the lane still has what they made. One you gave back with `release --on` stays away. `doctor` doesn't wake a lane: it warns `parked` and names the calls that do. A call that comes while the lane is being parked or brought back waits for that to finish, for up to 30 minutes, then refuses with `lane-busy`.

In a lane with several phones and browsers, the ones a call names, such as `exec --on android` or `up --platform android`, get their places first. The lane's first phone waits in the queue, and any other is refused at once when there is no room for it. Then the call fails, nothing else comes back, and the lane stays parked with all it had. When a phone fails after it had its device, such as at its build or its `signin` hook, the call fails and the rest of the lane is up. When a call names several and only some come back, it goes on for those. Each of the others gets its own answer, with its own cause and log.

No phone holds up a call for another. While one is built, signed in or waited for, a call for another phone or browser, or for none, goes on as soon as the lane's servers run and what it names is there. A call that names the phone waits for it. The call that woke the lane ends once everything has come back or failed.

The lane's other phones and browsers come back beside them and don't wait in the queue. One with no room, or whose build or `signin` hook fails, is left out, and the call says so and goes on. A call that names nothing waits for the lane's first phone and first browser, and fails when there is no room for one of those. What else came back stays up.

A phone the lane came back without still counts as the lane's: a call that names no phone asks for a name, and never reaches the one that is left. `status` shows it as `not up`, and naming it is refused with the two commands that go on: `up --platform ios` brings it up again, and `release --on ios` goes on without it.

In a lane with several phones or browsers, a phone whose last `up` failed, such as at its `signin` hook, is brought up again by the next `exec` or `run` that names it, before that runs. A call that looks at it or drives it by hand, such as `look`, `screenshot` or `device`, takes it as it is, so you can see what stopped the `up`. Its answer starts with a line that says the last `up` failed, that the app there may be an older build or signed out, and which command brings it up. A call for another phone leaves it as it is.

When a phone's app has left `agentlane.json`, the phone comes back as it was, without an `up`. Each call on it says so, with the `release --on` that gives it back.

A parked lane no longer needs its shared services. When the last lane that needs one parks, the shared service stops 5 minutes later, and its data stays. Waking a lane starts its shared services again before its services start, so the lane comes back to the same database.

### Putting an Android phone away

An agent that is done with Android for a while, such as while it writes the next part, can free the emulator's memory and keep the rest of the lane:

```sh
npx agentlane park --on android
```

The emulator saves what it is at, shuts down and goes back to the pool. The lane keeps its servers, its data and its other phones and browsers. The phone keeps its name and still counts as the lane's, so a call that names no phone still asks for one, and never reaches the one that is left. `status` says since when it has been put away.

The next call that names it brings it back, such as `look --on android` or `exec --platform android`. The servers only it needs start first. It opens on the screen it was on, with the way to the lane's servers open again, and with the memory and the preinstalled apps that the config it was brought up with asks for. The app runs the code it had, and hot reload no longer reaches it, because React Native takes that up again only when the app reloads. So after an edit, run `up --platform android`, which opens the app with the current code. The answer says so.

If another lane used that emulator meanwhile, or the emulator didn't start from what it had saved, the phone comes back as `up` leaves it, with the app at its start. The answer then says so, because what was done by hand is lost, such as a sign-in. Every call that waited for the phone hears it, not only the one that brought it back. The pool lends an emulator that was put away only when no other free one fits.

When the phone came from `claim` and `up` never ran for it, there is no app to open again. The answer then says that the phone shows what was last done on that emulator, which another lane may have left.

While a phone is on its way back, a call for something else in the lane, such as `exec --on web` or `up --platform web`, goes on without waiting for it. The command gets [a text in place of the phone's serial](environment.md#in-a-lane-with-several-phones-or-browsers) and doesn't keep `park` from putting it away again. A hook of the `up` that brings it back can use agentlane on the phone too, `agentlane exec` and `agentlane restart` included.

- **When Android restarts by itself.** An emulator does that now and then after it has loaded what it saved, mostly on a busy Mac, and the screen is lost. Each call on the phone in the first 10 minutes looks for it, and its answer says so with the command that opens the app again.
- **While something uses the phone.** `park` refuses with exit 3, changes nothing and names what uses it: a command under `exec` that got the phone, a `look --wait-for`, a flow, each `up` at work on it, or a recording. It also refuses when it can't read what uses the phone.
- **What it doesn't see.** An `adb` or `maestro` you run straight from the shell, outside `exec`, is cut off. So is a script under `exec` that named none of the lane's several phones, except while the `adb` or `maestro` it calls runs. Run those with `exec --on android -- <command>`. A command under the `exec` of agentlane 0.8.0 or earlier isn't seen either.
- **A recording whose note was cut short.** `park` refuses for it, and `evidence video stop` can't end it. Start a new recording and stop that one.
- **While it is away.** Nothing on the phone runs, so a background job, a timer or a download in the app stops until it is back.
- **When the whole lane parks.** The phone stays away when the lane comes back, until a call names it.
- **A lane's only phone.** It can be put away too, without its name: `npx agentlane park`. The next call that needs a phone brings it back. So does any command under `exec` when the lane has nothing but that phone, `exec -- node --version` included, because such a command gets the phone. In a lane that has a browser too, a command that names nothing runs without the phone, and `exec --on android` brings it back. When the pool is full, the call waits in line for up to 10 minutes, as `up` does.
- **`claim`.** It refuses to take the lane's own phone while that is put away, since it can't tell whether the phone is still as it was, and prints the call that brings it back. It never brings back a phone beside the lane's own: there it gives the lane's own phone again.
- **When the emulator doesn't shut down.** `park` says so and exits with 1, because its memory isn't free then.
- **An iPhone or a browser.** `park` refuses both and changes nothing. A simulator can't save the screen it is on, and neither can a browser its page. `release --on <name>` frees an iPhone's memory while the lane keeps its servers and data, and `up` brings one up again with the app at its start. A browser takes little memory, so leave it open.

agentlane never puts one phone away by itself while the lane is in use. In a lane with more than one phone, once an Android phone has had no call for 5 minutes, the next answer on the lane says so once, with this command.

### Holding a lane up

When a person will look at the running app, the session holds its lane, so the simulator stays booted and the servers keep running past the park window:

```sh
npx agentlane keep --for 2h --reason "the user is reviewing the checkout screen"
```

`--for` takes minutes or hours, such as `45m`, `2h` or `1h30m`. It is 1 hour when left out, and a hold longer than 24 hours is refused. `--reason` is required, and `status` shows it with the hold's end. Running `keep` again replaces the hold, whether shorter or longer. The hold ends with the lane, at `release` or the session's end, and when the owner is found gone. `keep` counts as a call. On a parked lane it doesn't wake anything: the next call brings the lane back, and the hold keeps it up from then.

Nothing in `agentlane.json` or `config.json` holds lanes by default, because a project that held every lane would keep its simulators booted after every session.

### When the owner is gone

A lane's owner is gone when its process has exited, its pid now belongs to another process, or the lane's folder was deleted. A sweep that finds such a lane parks it at once and ends it 30 minutes later, with everything `release` does: it stops the services and recordings, runs the project's teardown hook and each resource's teardown, and gives the device back.

In those 30 minutes, the owner's own session can take the lane back. A Claude Code session that calls on the lane from its folder with the same `CLAUDE_CODE_SESSION_ID`, or a Codex thread with the same thread id, becomes its owner again, finds its ports and resource values unchanged, and its next call wakes the lane. This is how a lane survives a Claude Code background session that was stopped while idle and started again, or a crashed session that was resumed. No other session gets the lane, in that window or after it. Once the window has passed, the same session gets a new lane. Other agents and scripts have no session id that outlives their process, so their lanes get the same 30 minutes and nothing can take them back. `status` shows an `owner gone` line with when the lane ends and which session can still take it back.

A [confirmed session end](guard.md#the-session-end-release) skips the recovery window.

### The sweep

Most CLI commands check the registry for work that is due. If they find any, they start a separate process to handle it and continue without waiting. Each running MCP server checks once a minute. The sweep handles these tasks.

- Park idle lanes that have no active hold.
- Check the processes that own lanes and park any lanes whose owners have exited.
- Release lanes whose owners have been gone for 30 minutes.
- Stop any recording that an ended lane left running.
- Stop an unused [shared service](shared.md#when-it-stops) after five minutes and retry a failed stop a minute later.
- Remove the files of a released lane, including its evidence, after seven days.
- Make the [template](devices.md#how-a-new-simulator-starts-fast) new simulators are copied from, when there is none, a lane has come up and no other is starting. A sweep that a command starts as it begins leaves this to a later one.

When there is nothing to do, no sweep starts, and a sweep in which every owner was seen lately runs no `ps`. With no agentlane process running, such as no agent session with the MCP server open, work that is due, a shared service's stop included, happens at the next agentlane command. To run it on a schedule of your own, such as cron or launchd, call `reap`, which runs it now, prints what it did, and exits 1 when something failed, such as a shared service's stop:

```sh
npx agentlane reap
```

The sweep logs to `sweep.log` in the state folder.
