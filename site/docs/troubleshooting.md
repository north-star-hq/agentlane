---
title: "Troubleshooting"
short: "Common failures and their fixes."
summary: "Start with the failed step in `up` or the failing check in `doctor`. Both print a suggested fix. Use the cases below when the fix needs more context."
---

## Reading a failure

`up` stops at the first failed step and prints the last lines of its log. `doctor` puts a `fix:` line under each failure. After correcting the issue, run `up` again. It keeps healthy services and retries what failed.

The commands they print run as printed from the folder you're in: `node_modules/.bin/agentlane` in a folder that has the package, and `npx -y agentlane`, which works with or without an install, everywhere else. One meant for another folder starts with a `cd` to it.

| Exit code | Meaning                                                                 |
| --------- | ----------------------------------------------------------------------- |
| 1         | A step or check failed. The output names the fix.                       |
| 2         | The command line or `agentlane.json` is wrong, such as a field the schema doesn't allow. |
| 3         | Refused: another session holds what you asked for, this folder has no lane, or a sandbox keeps agentlane from what it needs. Under `exec`, also tests that ran, or a command that would have run, against another worktree's code. |

In a web or Expo project with no `agentlane.json`, `up` [works one out](up.md#in-a-project-with-no-config-yet). When it can't, or no agent is wired, `up` and `doctor` say so and name the `setup` skill. Ask your agent to set the project up with agentlane.

## An agent's sandbox

Some agents run commands in a sandbox. Codex's blocks the network, local ports, the process list and folders outside the project, all things agentlane needs. When a sandbox is why a command failed, the last line says what it blocks and what to ask:

```text
agentlane up: a sandbox keeps this command from reading the process list, using local ports and reaching the network, which agentlane needs. Run it outside the sandbox. If you can't do that yourself, ask the person: "May I run agentlane outside the sandbox? It runs this project's servers and a browser on this machine." Then run: npx -y agentlane up
```

Let the agent run agentlane outside its sandbox; in Codex, approve the command when it asks. When npx itself can't download agentlane in the sandbox, the error comes from npm, and the answer is the same.

## Doctor cannot confirm the owner

If `doctor` reports `no process recorded` and `can't tell` for a lane, check that you ran the commands in the same live session and folder. In a script or CI job, use the process that owns the whole run. For example, put this line before the first `up` in a shell script.

```sh
export AGENTLANE_OWNER_PID=$$
```

Run the checks and `release` in the same script. This setting overrides automatic session detection for the commands that inherit it. [Lane ownership](lanes.md#one-lane-per-session-and-folder) describes the normal behavior.

## The pool is full

Every simulator or emulator in the pool is held by a lane. No lane takes over another, but a lane that goes 30 minutes without a call parks and gives its device back, and the next claim in the queue gets it. `claim` and `up` wait in the queue for up to 600 seconds, naming the lanes ahead and the holders, then refuse with three ways out:

```text
node_modules/.bin/agentlane claim --timeout 1800   (wait up to 30 minutes for a slot)
node_modules/.bin/agentlane release   (run by a holder's session, in its folder)
set "poolSize": 6 or "memoryBudgetGB": 24 in ~/.local/state/agentlane/config.json   (allow one more simulator)
```

`npx agentlane status` shows who holds each device and when each lane last did something. A lane of your own in another folder counts too: release the ones you're done with.

## A port is taken

A port can be taken by a process agentlane didn't start, such as a dev server you ran by hand or one another checkout left behind. The registry skips ports something already listens on when it hands them out, so this shows up as a service that answers with the wrong code. `doctor` fails that service and names the listener's pid and the folder it runs in:

```text
FAIL  service web: ... the listener pid 4188 runs in ~/code/shop, outside this worktree ~/code/shop/.claude/worktrees/checkout-fix, so 41300 serves that folder's code
        fix: node_modules/.bin/agentlane release   (then node_modules/.bin/agentlane up, which gives this lane a fresh port and leaves pid 4188 running); or kill 4188   (only if pid 4188 is yours to stop; then node_modules/.bin/agentlane up)
```

`exec` refuses to run a command on that lane while the process belongs to another worktree of the repository. When the listener is the lane's own service, started from the wrong folder, `exec` still runs commands, and the fix is to make its `start` run this worktree's code.

When the server hard-codes its port, make it read `AGENTLANE_<NAME>_PORT`. Every hard-coded port is a collision between agents.

## Linux browser libraries

On a slim Linux image, Chrome for Testing can't start without system libraries the image leaves out. `doctor`'s `browser libraries` check names each missing library, and `up` stops before it opens the browser. The fix it prints runs `install-deps chromium` from agentlane's pinned Playwright, with `sudo` when you aren't root. In a Dockerfile, run the same command once at build time.

## A quarantined Maestro download

agentlane downloads its Maestro build on first use. When that download can't run, such as behind a proxy, download the zip in a browser and install it from the file:

```sh
npx agentlane driver install --from ~/Downloads/maestro-2.14.0-agentlane.1.zip
```

`install` checks the zip's sha256 against the pinned one before it unpacks anything. On macOS, a zip a browser downloaded carries the `com.apple.quarantine` attribute, and `unzip` copies it onto every file it unpacks, which can make Gatekeeper block Maestro. `driver install --from` clears the attribute from what it unpacked, so there is nothing for you to do.

## Releasing a stuck lane

`release` in a folder frees that folder's lane for the session that holds it. A lane whose session has died is parked within 5 minutes while an agentlane MCP server runs on the machine, or at the next agentlane command, and ends 30 minutes later. `npx agentlane reap` runs that sweep now. To free one by hand:

```sh
npx agentlane status
npx agentlane release --lane 71d66b95
npx agentlane release --lane 71d66b95 --force
```

Without `--force`, `release --lane` frees your own lane or one whose owner is proven gone. `--force` frees it even when its owner is alive or can't be judged, so use it only when you know that session is finished. For a lane that has already ended, `release --lane` runs the teardowns still pending for it, and with `--force` drops the record of a teardown that fails again.

## The app is gone after a break

A lane that goes 30 minutes without a call is parked: its simulator or emulator shuts down and its servers stop, while it keeps its ports and data. `status` says since when, and `doctor` warns `parked`. The next call, such as `look`, `exec` or `up`, brings it back before it runs. To keep a lane up while someone looks at the app, hold it first:

```sh
npx agentlane keep --for 2h --reason "the user is reviewing the checkout screen"
```

## doctor fails `hooks <agent>`

The agent's hooks can't reach the toolkit, so its guard doesn't run and its session's lanes aren't released when it ends. The line names the cause and the fix. Most often the project's dependencies aren't installed, so `node_modules/.bin/agentlane` is missing, or the hooks are older than this version: run `npx agentlane init` again and commit what it changes. In a project that enables the Claude Code plugin, `init` writes the hooks into `.claude/settings.json` too, so they run where the plugin isn't installed.

## The browser opens signed out

A page that shows a sign-in form means the `signin` hook or its account is wrong. Read the hook's log, at `hooks/signin.log` in the lane's folder, fix the hook, and run `up --platform web` again. Signing in by hand would hide the problem from the next lane.

## A build that seems stuck

When `up` prints `waiting for <worktree>'s build of <key>`, another worktree is building the same native app, and `up` will install that build when it lands. It builds by itself after 45 minutes, or at once if that build's process has died. A first native build takes many minutes anyway; follow it in the log `up` names, `hooks/build.log`.

## Something in the app never answers on a simulator

A call that works in a simulator you made and never answers in a lane, such as a push token, a contact list or a CloudKit request, can need a background service agentlane turned off. `doctor`'s `background services` line lists what is off. Add the feature's name to `simulator.keep` in `agentlane.json` and run `up`. [Background services](devices.md#background-services) has the names. To rule the services out, set `"keep": "all"` and run `up` again.

## A link or a voice feature does nothing on an emulator

A lane's emulator runs without some preinstalled Google apps, so a `tel:` or `sms:` link, speech recognition or text to speech can find nothing to answer it. `doctor`'s `background services` line lists what is off. Add the feature's name to `simulator.keep` in `agentlane.json` and run `up`. [Lighter emulators](devices.md#lighter-emulators) has the names. To rule out the emulator's smaller memory as well, set `"keep": "all"` and run `up` again.

## Simulators use far more memory than the budget counts

Look at one iOS process in Activity Monitor. When small ones, such as `cfprefsd`, take around 90 MB each, the iOS runtime has lost its shared library cache, which can happen after a macOS or Xcode update, and every simulator on it needs several times its usual memory. `xcrun simctl runtime dyld_shared_cache update --all` builds the caches again.

## Moving from 0.2.x

0.3.0 renamed the package, the command, the config file and the variables. `up`, `doctor` and `restart` refuse a project that still has only `agent-env.json`, and their message names the renames. The [changelog](../changelog.md) has the steps.
