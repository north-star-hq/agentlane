---
title: "The device guard and session hooks"
short: "Keep commands on the right device and clean up lanes at session end."
summary: "The guard checks shell commands before they run. If a command targets a device or browser another lane holds, the agent gets a reason and a way to reach its own. A separate hook releases lanes when the host reports the session has ended."
---

Lanes keep agents apart only if agents use them. An agent that types `xcrun simctl install booted app.app` reaches whichever simulator is booted, which may be another agent's. The guard hook closes that gap, and denies the containers an agent would leave running when it starts a database by hand. The release hook makes sure lanes don't outlive their sessions.

## What the guard denies

Before each shell command an agent runs, the guard reads the command and denies it, the way the agent's own hooks block, when it aims at something another lane holds. That covers [every phone and browser](lanes.md#several-phones-and-browsers) of the lane, not only its first:

- `xcrun simctl`, `adb`, `emulator` and `avdmanager` commands aimed at a simulator or emulator that another lane holds, that the pool lent to a command another lane runs under [`exec --devices`](devices.md#more-devices-for-one-command), or that agentlane is [making a template on](devices.md#how-a-new-simulator-starts-fast);
- the ones that aim at every device while other lanes hold devices: `simctl ... booted` and `all`, an `adb` command with no device selected, and adb commands that act on every device;
- `playwright-cli` and `agent-browser` commands aimed at another lane's browser: its session (`-s=`, `--session`), its debugging or stream port (`--cdp`, `attach --cdp=`, `connect`);
- `playwright-cli kill-all`, which stops every Playwright browser on the machine.

The guard looks through the ways a command hides, such as `sh -c`, `npx`, package-manager scripts, variable assignments, quotes that split a name, and brace expansion (`adb -s emulator-55{54,60} shell`). The denial names the lane that holds the device and the command that recovers:

```text
agentlane: blocked: `xcrun simctl install booted build/Shop.app` aims at "booted", and a simulator this session doesn't hold here is booted.
  held by claude session 7f3c2a91 (pid 51204) in ~/code/shop/.claude/worktrees/search, since 2026-10-13 21:02:11; agentlane-pool-8e52b0 (iPhone 17, iOS 26.5), lane 71d66b95, last used 3m ago (up: doctor)
to recover:
  node_modules/.bin/agentlane up   (or agentlane claim: get a simulator of your own, then aim at "$AGENTLANE_DEVICE" with its UDID instead of "booted" or "all")
  node_modules/.bin/agentlane release --lane 71d66b95 --force   (only if you know that session no longer needs it)
  node_modules/.bin/agentlane status   (every lane with its owner)
```

## Containers

The guard also denies a `docker` or `podman` command that starts a container which keeps running after the command ends. No lane records such a container, so nothing stops it, and on a Mac it keeps Docker's VM running too. The server a project's lanes need belongs under [`shared`](shared.md), where agentlane starts it when a lane needs it and stops it when none does, and its data belongs in a [resource](resources.md).

It denies, under `docker`, `podman`, `docker-compose` and `podman-compose`, whatever global flags come first:

- `run` with `-d` or `--detach`, alone or in a cluster such as `-dit`, and `container run -d`;
- `start` and `restart`, and the same under `container`;
- `compose up` with `-d`, `--detach` or `--wait`, `compose start`, `compose restart`, and `compose run -d`;
- `podman pod start` and `restart`, and `podman kube play` without `--down`.

It allows the commands that leave nothing running, such as `run --rm` without `-d`, `compose up` in the foreground, `compose run --rm`, `exec`, `stop`, `rm`, `compose down`, `ps`, `logs`, `build`, `pull` and `create`. It reads the command as it reads a device command: through `sh -c`, `npx`, `env`, `sudo`, `nohup`, `setsid`, a full path, quotes that split the name, and brace expansion. Processes you start on the Mac in the background, with `nohup`, `&`, `setsid` or `disown`, stay allowed.

The denial names the routes through a lane:

```text
agentlane: blocked: `docker run -d -p 5432:5432 postgres:16` starts a container that keeps running after the command ends, and no lane will stop it.
to recover:
  declare the server under "shared" in agentlane.json (or its data as a resource), then node_modules/.bin/agentlane up, or node_modules/.bin/agentlane up --no-app for the data alone
  node_modules/.bin/agentlane exec -- <command>   (runs the work with that lane's servers and data)
  AGENTLANE_ALLOW_CONTAINER=1 docker run -d -p 5432:5432 postgres:16   (only if the user has asked, in this conversation, for a container outside lanes; agentlane won't track or stop it)
```

`AGENTLANE_ALLOW_CONTAINER=1` in front of the command, or exported in the agent's environment, lets it through. It is for when the user has asked, in that conversation, for a container outside lanes. agentlane doesn't track or stop that container: it runs until someone stops it. Any other value, or the variable set in front of an earlier command only, doesn't let it through.

The guard judges only the commands an agent runs in its shell. The commands of a shared service, a resource or a hook run inside agentlane, so a shared service's `start` can run `docker run -d`.

## What it leaves alone

- Devices no lane holds, and simulators or emulators you made yourself.
- Commands aimed at the session's own lane: `$AGENTLANE_DEVICE`, the browser session `exec` sets, and any other phone or browser the lane has.
- Read-only commands that touch no device, such as `simctl list` and `adb devices`.
- `docker` and `podman` commands that leave no container running.
- Everything that isn't one of those tools.

The guard is a fence against mistakes, not a sandbox. An agent can still reach a device another way; the [skills](skills.md) tell it to use its own lane, and the guard catches the common slip.

## Which commands start the guard

Every shell command an agent runs passes through its guard hook, so the hook decides in the shell, before it starts Node, whether the command names `simctl`, `adb`, `emulator`, `avdmanager`, `playwright-cli`, `@playwright/cli`, `agent-browser`, `docker` or `podman`. A command that names none of them is allowed at once. The check reads a name however the command spells it: split by quotes (`xcrun 'sim'ctl`, `a''db`, `a$'d'b`, `a$"db"`), by backslashes or a line continuation, or made by brace expansion (`a{d,}b`, `e{nv,mulator}`). A command with braces that names none of the tools, such as `mkdir -p src/{a,b}`, still starts no Node.

When the guard lets through a command aimed at the session's own device or browser, that command counts as a call on the lane, so a lane an agent drives by hand isn't [parked](lanes.md#parking) under it.

## The session-end release

The release hook starts a detached process so cleanup can continue after the host stops waiting. It releases the lanes the session holds across folders, stops their services, runs the teardown commands and frees devices and browsers.

- Claude Code gives its session-end hooks 1.5 seconds, raised to the largest `timeout` a hook in a settings file declares. `init` writes the hook into `.claude/settings.json` with a 10-second timeout, so it gets 10 seconds. A plugin's timeouts don't raise the budget, so the plugin's own session-end hook gets 1.5 seconds, and it does nothing but start the release.
- Codex caps a session-end hook at 3 seconds, which is what `init` declares.

Where Claude Code runs both the plugin's hooks and the ones in `.claude/settings.json`, both guards give the same answer, and the session's lanes are released once. In Claude Code, `/clear` and `/resume` keep the lanes, because the Claude Code process that owns them is still running.

Grok Build (Cursor), GitHub Copilot and Gemini CLI can send an end event while the owning process is still alive. The worker waits up to 30 seconds for it to exit. If the process stays alive, the worker leaves cleanup to the [sweep](lanes.md#the-sweep). The same goes for Claude Code's hook when one of these agents runs it from `.claude/settings.json`.

A crash can bypass the hook entirely. When the sweep finds a lane whose owner has exited, it parks the lane and gives the session [30 minutes to return](lanes.md#when-the-owner-is-gone) before teardown.

## Per agent

`init` writes the hooks each host supports into its project settings. The hooks can run without a plugin.

| Agent          | Guard runs on                       | Release runs on                    |
| -------------- | ----------------------------------- | ---------------------------------- |
| Claude Code    | `PreToolUse`, for `Bash` and `Monitor` | `SessionEnd`                    |
| Codex          | `PreToolUse`, for `Bash`            | `SessionEnd`                       |
| Grok Build (Cursor) | `beforeShellExecution`         | `sessionEnd`, once the owning process exits |
| GitHub Copilot | `preToolUse` | `sessionEnd`, once the owning process exits |
| Gemini CLI | `BeforeTool`, for `run_shell_command` | `SessionEnd`, once the owning process exits |
| Antigravity    | `PreToolUse`, for `run_command`     | None                               |

Antigravity has no session-end event. Its `Stop` event can fire after each turn, so agentlane leaves the lane available for the next turn. The agent should run `release` when finished. The sweep handles abandoned lanes.

Both hooks run the project's own `node_modules/.bin/agentlane hook pre-tool-use` or `hook session-end`, with `--agent` naming the agent. They look for it from the folder the hook runs in upwards, then in the other worktrees of the same repository, so a session started in a main checkout whose worktrees have the toolkit still reaches it. Where they find none, they exit quietly and block nothing.

## Checking the hooks

`agentlane doctor` has a `hooks <agent>` line for each wired agent. Each time a hook reaches the toolkit it leaves a mark, and `doctor` reads it. When the mark is missing, over a day old, or older than the hook file, the toolkit or the Node it ran on, `doctor` runs the guard hook itself on a harmless command and reports what happened. The line fails, with the fix, when the hook can't run: there is no toolkit to find, `node_modules/.bin/agentlane` dangles, the command is broken, or Claude Code is left to a plugin that isn't installed.
