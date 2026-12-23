---
title: "Questions"
short: "Coverage, cleanup, supported devices, privacy and CI."
summary: "Find out what a new agent learns, what happens when a session ends, and which parts of agentlane run on your machine."
---

## Does setup test every screen?

Setup maps features from the repository, including routes, deep links and menus. It drives the three to five that matter most, writes a page for each and runs the project's existing suites. The [feature map](skills.md#create-verification-skill) lists the others as not driven yet, so the next agent knows what still needs a live check.

## Who updates the map?

An agent following the [development loop](skills.md#dev-loop) updates a changed user path with the code and adds missing pages as it verifies features. You can ask for a [full check](skills.md#maintain-verification-skill) after a redesign or a large merge. The check reports app regressions separately from stale instructions.

## What happens if I walk away?

The lane parks after 30 minutes without a call by default. For a five-minute window, [set `parkMinutes` to 5](lanes.md#parking). The next call can wake the app with the same data. To keep it open while someone reviews it, use [`keep`](lanes.md#holding-a-lane-up).

## Does it work with physical devices?

No. Mobile lanes use iOS simulators and Android emulators. agentlane can create them, boot them and return them to a shared pool.

## Does agentlane send anything off my machine?

agentlane runs locally and has no telemetry of its own. It downloads [pinned tools](requirements.md#what-agentlane-downloads) and verifies their checksums. Our Maestro build removes the analytics, update check, error reporter and screen report.

Your agent may send screen text, screenshots and command results to its model. Browser tools, your own application and any cloud commands you choose can make their own network requests. Use test data and accounts you can share with the agent.

## Does it run on Linux or an Intel Mac?

Linux on x64 and arm64 runs the web half of a project: ports, services, resources and a browser per lane. That covers cloud agents and Linux machines. iOS needs a Mac, and Android on Linux isn't supported yet. The browser builds for Intel Macs are pinned, but no Intel Mac has run agentlane, so that host is untested. [Where it runs](requirements.md) has the table.

## Does it work in a monorepo?

Yes. `up`, `doctor` and `restart` read `agentlane.json` from the current folder or the nearest folder above it, so the config can sit at the repository's root or beside one app. In a repository with several apps and no config yet, `npx agentlane up --worktree apps/web` starts the one in that folder. Each service's `cwd` points at its package, and `init` writes the agents' files beside the config. When it installs agentlane, `init` uses the nearest `package.json` and the workspace's package manager, with `--workspace-root` at a pnpm workspace root. The build cache lives in the repository's git folder, so every worktree shares it.

## Can I use it in CI, or without an agent?

Yes. Every command works from a plain shell, so a CI job can bring the web app up, run the project's tests in the lane, and release it:

```sh
npx agentlane up --platform web
npx agentlane exec -- npx playwright test
npx agentlane release
```

Without an agent, a lane belongs to the shell that claimed it, and it is parked once that shell is gone and ended 30 minutes later. So run the three commands in one script or CI step, or set `AGENTLANE_OWNER_PID` to a process that lives as long as the lane should. Browsers run headless by default, and emulators always run without a window. On a slim Linux image, install Chrome's system libraries first; [Troubleshooting](troubleshooting.md#linux-browser-libraries) shows how.

## How many agents can run at once?

As many as the machine has room for. Ports come from blocks of 20 per service type. Devices come from a pool of 5 simulators and 5 emulators by default, inside a 20 GB memory budget, and you can raise all three in the registry's `config.json`. Web lanes need no device; the port blocks allow 20 lanes per service type, and you can widen them. When the pool is full, the next agent waits in a queue instead of failing. [What a lane holds](lanes.md) has the limits.

## Can subagents of one session share a lane?

Subagents that share an owner and folder share a lane. Use one worktree per subagent when they need independent data or control of different devices. [How agentlane identifies a lane](lanes.md#one-lane-per-session-and-folder) explains the boundary.

## Does agentlane change my app's code?

`up` writes one file, `agentlane.json`, when a project has none. `init` connects your agents: it writes their files and adds agentlane to `package.json`. During [setup](setup.md), your agent may change code that prevents the app from running in a lane. For example, a server may need to read its port from the environment, or a mobile client may need to accept the API address at launch. Review the diff and the before-and-after test results before committing.

## What happens to a lane's data when it ends?

Its resources' teardowns run, so a per-lane database is dropped. The lane's evidence folder, with its screenshots, videos, traces and logs, stays for seven days after the lane ends.

## What does it cost?

agentlane is free and MIT licensed. What it costs your machine is disk for the pool's simulators and emulators and the templates new ones are copied from, which `prune --yes` gives back, and the memory of the devices your lanes hold. For your agents' token budgets, `look` returns the screen as a few lines of text, which costs far fewer tokens than a screenshot, and the warm driver keeps each call short. [What makes it fast](speed.md) has more.

## Can I run 0.3.0 beside 0.2.x?

Yes, on the same Mac, so projects can move one at a time. Both versions share one registry and see each other's lanes. The [changelog](../changelog.md) has the rules and the steps to move a project.
