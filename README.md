<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/lockup-dark.svg">
    <img src="brand/lockup-light.svg" width="300" alt="agentlane">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/agentlane"><img src="https://img.shields.io/npm/v/agentlane" alt="npm"></a>
  <a href="https://www.npmjs.com/package/agentlane"><img src="https://img.shields.io/npm/dm/agentlane" alt="npm downloads a month"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="https://github.com/north-star-hq/agentlane/actions/workflows/ci.yml"><img src="https://github.com/north-star-hq/agentlane/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

<h3 align="center">Stop your coding agents fighting over ports, simulators and databases.</h3>

<p align="center">The fast, light way to run a copy of your app for every agent, with tools to see it and drive it, all at the same time.</p>

<p align="center"><strong>Reads the screen 50x faster than stock Maestro.</strong></p>

<p align="center">
  <img src="media/demo.gif" width="960" alt="Three Claude Code sessions on one Mac, side by side. Each runs agentlane up and gets a lane of its own: the first an iOS simulator with metro 41100, api 41200 and web 41300, the second and third a browser with api 41202 and web 41302, and api 41201 and web 41301. The web sessions add a place to their own copy of the app, the iOS session taps Add one three times and types a name, and each releases its lane when it is done.">
</p>

<p align="center"><sub>Three Claude Code sessions on one Mac, recorded as they ran and shown at 4 to 8 times speed. The same clip as an MP4: <a href="media/demo.mp4">media/demo.mp4</a>.</sub></p>

Two agents work on your app at once, and both start its dev server on port 3000. The second gets `EADDRINUSE`, kills whatever holds the port and starts its own. From then on the first agent tests the second agent's code, and nothing tells it so. Then both reach for the same iPhone simulator.

The fix is one line in your project, and your agent sets up the rest. Every agent then gets a lane of its own:

```sh
npx agentlane init
```

Whether you run several Claude Code sessions on one app, Codex and Cursor side by side, or agents testing iOS and Android at once, agentlane keeps them apart.

agentlane calls each copy a **lane**. Every lane has:

- Its own [ports, dev servers and database](https://north-star-hq.github.io/agentlane/docs/services.html), so no two agents start a server on the same port.
- Its own [iOS simulator, Android emulator or browser](https://north-star-hq.github.io/agentlane/docs/devices.html), which no other agent can touch.
- [`look`, `run` and `screenshot`](https://north-star-hq.github.io/agentlane/docs/drive.html), which see and drive the app the same way on all three.
- [`doctor`](https://north-star-hq.github.io/agentlane/docs/doctor.html), which checks that every server runs this worktree's code before the agent trusts it.
- [Videos, traces, logs and screenshots](https://north-star-hq.github.io/agentlane/docs/evidence.html) the agent keeps as proof.
- [Cleanup](https://north-star-hq.github.io/agentlane/docs/guard.html) when the agent is done: servers stop, databases go, and devices go back to the pool.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/hero-dark.svg">
  <img src="media/hero-light.svg" width="960" alt="Claude Code, Codex and Cursor, each shown with its mark, run agentlane up and get their own ports, dev server, database and a browser, iOS simulator or Android emulator. Each types an item into its own copy of the Basket app, ticks items off and takes screenshots, then Codex finishes and its ports and device are released.">
</picture>

It works with Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI and Antigravity, on web apps, iOS and Android. It runs on your machine, with no account.

## Install

**1. In your project's root:**

```sh
npx agentlane init
```

**2. Then tell your agent:**

```text
Set this project up with agentlane.
```

Once setup reports ready, any agent in the project can take work like this:

> Add a "clear completed" button to the list. Bring the app up on iOS and on the web, prove the button works with a Maestro flow and a Playwright test, and record a video of it.

## Speed

An agent reads its screen in **0.12 s**, where stock Maestro takes 6.5 s.

|                               | With agentlane              | Without                |
| ----------------------------- | --------------------------- | ---------------------- |
| Read the screen               | 0.12 s                      | 6.5 s on stock Maestro |
| iOS build in a fresh worktree | 6.5 s from the shared cache | 91.5 s                 |
| Boot an Android emulator      | Under 2 s from Quick Boot   | 14.6 s cold            |

How we measured, all on an Apple M4 Max with 48 GB of memory:

- **Read the screen.** 16 reads per simulator with two iOS simulators running, on another app, stock Maestro 2.8.0 against an early agentlane build with its runner-port patch.
- **iOS build.** Single runs of agentlane 0.2.0 on the example app, a fresh worktree taking the build from the shared cache against building it.
- **Android boot.** Two boots each of a Pixel 8 emulator on Android 36, from its Quick Boot snapshot in 1.6 to 1.8 s against a cold boot.

In a clone of this repository, set up as [bench/README.md](bench/README.md#rerunning-it) describes, `node src/cli.ts bench --worktree examples/expo-app --cells warm` times reads, screenshots, taps and flows on a warm lane of the example app on your own Mac, and `--pair <second checkout>/examples/expo-app` alternates them over two simulators, as the published run did. The bench produced the warm-lane figures in the full method, where a read takes 0.15 s. The table's rows were timed apart from it: the 0.12 s read came from an earlier agentlane build.

[The full method, and what makes it fast](https://north-star-hq.github.io/agentlane/docs/speed.html)

## The skills

[The skills](https://north-star-hq.github.io/agentlane/docs/skills.html) teach an agent the whole loop in your project, from setup to proof.

- **setup** finds how your project runs its apps, servers, data and sign-in, wires your agents, writes `agentlane.json`, and brings each app up until `doctor` reports ready. It asks you only what it can't find out.
- **dev-loop** is what an agent follows whenever it runs the app: one lane per session, `up`, `doctor` before trusting an instance, `release` when done, and what counts as proof.
- **drive** covers driving the lane's device or browser, turning what worked into a committed flow or test, and keeping evidence.
- **device** is drive's old name. It sends any run skill that still loads `device` to drive.
- **create-verification-skill** writes your project's run skill, with how to launch, check, drive and capture the app and a page per user-facing feature, and runs it end to end once before it is done.
- **maintain-verification-skill** keeps the run skill and its feature pages true as the app changes. It checks each page against the code, drives each feature, and opens at most one PR of corrections.

Claude Code can load the skills, the MCP server and the hooks as the agentlane plugin, and Codex, Cursor and Gemini CLI have plugins with the skills and the MCP server.

## agentlane and the tools you already use

agentlane is the same idea as a git worktree, for the running app. A worktree gives each agent its own copy of the code, and a lane gives it its own copy of the app, up and running.

### agentlane and Simlock

[Simlock](https://github.com/callstackincubator/simlock), from Callstack, leases iOS simulators, Android emulators and enrolled phones to coding agents that run in parallel. An agent asks for a device and gets one back, booted and checked, that no other agent touches until it lets go. A lane holds a simulator, emulator or browser for one agent too, and adds the rest of the running app around it: its ports, dev servers and database.

### agentlane and agent-device

[agent-device](https://github.com/callstack/agent-device), also from Callstack, lets coding agents control mobile, TV, desktop and web apps through a CLI, an MCP server and a Node.js API, on more platforms than agentlane covers. It also coordinates device access between agents in parallel worktrees. A lane starts the app's servers and database first, so what the agent drives already runs that worktree's code.

### agentlane and portless

[portless](https://github.com/vercel-labs/portless), from Vercel Labs, gives each dev server a free port and a stable, named `.localhost` URL, and gives each linked worktree a subdomain of its own. A lane adds the database and the simulator, emulator or browser that go with those servers.

### agentlane and worktrunk

[worktrunk](https://github.com/max-sixty/worktrunk) is a CLI for git worktrees, designed for running AI agents in parallel. You switch, list and remove worktrees by branch name, with hooks and shared build caches. A lane runs the app from each worktree, and the same session in a second worktree gets a second lane.

### agentlane and Playwright

[Playwright](https://github.com/microsoft/playwright) drives Chromium, Firefox and WebKit with one API, and its `playwright-cli` is built for coding agents. agentlane drives the browser with it by default. A lane gives each agent its own Chrome for Testing, with a profile no other lane can read, and agentlane's hook stops one agent's commands from reaching another lane's browser.

### agentlane and Maestro

[Maestro](https://github.com/mobile-dev-inc/Maestro) tests Android, iOS and web apps through YAML flows, and its MCP server lets coding agents drive a live device. agentlane drives every simulator and emulator with it and keeps a Maestro session warm between calls. Its patched Maestro gives each iOS simulator's runner a port of its own, so a second simulator doesn't start cold on every call.

### agentlane and Conductor

[Conductor](https://www.conductor.build/) runs Claude Code, Codex, Cursor and OpenCode in parallel, each task in its own workspace and branch, on your Mac or in Conductor Cloud's sandboxes. A setup script runs in each new workspace to install dependencies and prepare files, and each workspace gets its own range of ports for the app's servers. On your Mac, a lane adds a database and a simulator, emulator or browser to each workspace.

### agentlane and Paradev

[Paradev](https://github.com/ParadevAI/Paradev), formerly Superset, is an open-source desktop app for running CLI coding agents in parallel. Each task gets its own git worktree, branch and terminals, and a built-in browser previews each workspace's dev server. Setup and teardown scripts run as each workspace is created and deleted, to install its dependencies or to start its containers and remove them. A lane gives each agent an iOS simulator or Android emulator of its own as well.

### agentlane and your agent's own worktrees

Claude Code's `--worktree`, the Codex app's worktrees and Cursor's worktrees each give an agent its own checkout, so parallel edits don't collide. Codex and Cursor can also run setup scripts in every new one. A lane runs the app from that checkout, and `doctor` confirms that every server is running that worktree's code.

## Where it runs

| Host                 | Web apps | iOS      | Android  |
| -------------------- | -------- | -------- | -------- |
| Mac, Apple silicon   | yes      | yes      | yes      |
| Mac, Intel           | untested | untested | untested |
| Linux, x64 and arm64 | yes      | no       | not yet  |

agentlane needs Node 24 or newer, and Xcode or the Android SDK for mobile apps. It drives simulators, emulators and browsers, not physical devices. On Linux, Chrome needs system libraries that agentlane can't pin; `agentlane doctor` names any that are missing and gives the command that installs them. [Where it runs](https://north-star-hq.github.io/agentlane/docs/requirements.html) on the docs site lists what each platform needs.

On Linux and in CI, the [Docker image](https://north-star-hq.github.io/agentlane/docs/docker.html) runs web lanes, the CLI and the MCP server with Node and the browser already installed.

## Security and telemetry

agentlane runs on your machine. It has no account, no hosted service and no telemetry of its own.

- On first use it downloads its pinned tools: the patched Maestro from this repository's releases, Playwright and agent-browser from npm, and Chrome for Testing. It checks each against a hash pinned in the package.
- The patched Maestro has its update check, error reporter, screen report and PostHog analytics removed. A check in `maestro/test/` calls every local Maestro tool and sees no connection leave the machine. Maestro's `cheat_sheet` and cloud tools still call Maestro's servers, as they are built to.
- Each lane's iOS runner answers only requests that carry the lane's token, so another process can't drive your simulator through it.
- Playwright and agent-browser run as their maintainers publish them; agentlane doesn't change what they send.
- What your agent reads through `look` and `screenshot` goes to the model it runs on, like any tool output.

To report a vulnerability, see [`SECURITY.md`](SECURITY.md).

## Acknowledgements

agentlane is built on these projects, and we're grateful to their authors:

- [Maestro](https://github.com/mobile-dev-inc/Maestro) drives every simulator and emulator. agentlane ships it with the patches in [`maestro/`](maestro/).
- [Playwright](https://github.com/microsoft/playwright) drives the browser by default, on [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/).
- [agent-browser](https://github.com/vercel-labs/agent-browser) is the other browser driver a lane can run.
- [pstack](https://github.com/cursor/plugins/tree/main/pstack), Lauren Tan's skills for Cursor, is where dev-loop and the two verification skills began. Parts of them are adapted from it under the MIT licence.

The Android robot in the animation is Google's, used under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).

## Documentation

The [docs site](https://north-star-hq.github.io/agentlane/) has per-agent setup, the config and CLI reference, platform requirements and troubleshooting, with an `llms.txt` for agents. [`examples/expo-app/`](examples/expo-app/) is the app agentlane is tested on, and [`CHANGELOG.md`](CHANGELOG.md) lists every release.

Ask a question or share an idea in [Discussions](https://github.com/north-star-hq/agentlane/discussions). For a bug, [open an issue](https://github.com/north-star-hq/agentlane/issues/new/choose) with the output of `npx agentlane doctor`.

Star the repository if agentlane helps you. It helps other people find it.

## License

[MIT](LICENSE). The patched Maestro is Apache-2.0; [`maestro/`](maestro/) holds its patches and notice, and [`NOTICE`](NOTICE) lists every third-party notice.

Made by North Star.
