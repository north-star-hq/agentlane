<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/lockup-dark.svg">
    <img src="brand/lockup-light.svg" width="300" alt="agentlane">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/agentlane"><img src="https://img.shields.io/npm/v/agentlane" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="https://github.com/north-star-hq/agentlane/actions/workflows/ci.yml"><img src="https://github.com/north-star-hq/agentlane/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

<h3 align="center">A worktree gives each agent its own code. A lane gives it its own running app.</h3>

<p align="center">agentlane sets up a real testing environment for every coding agent on your Mac: its own servers, ports and database, and its own browser, iPhone simulator or Android emulator. Put each agent in its own worktree and run several at once, on one project or many. No two share a port, a database or a device.</p>

<p align="center"><a href="#get-started">Get started</a> &nbsp;·&nbsp; <a href="#whats-in-a-lane">What's in a lane</a> &nbsp;·&nbsp; <a href="https://north-star-hq.github.io/agentlane/docs/verify.html">Try the example</a> &nbsp;·&nbsp; <a href="#why-we-forked-maestro">Benchmarks</a> &nbsp;·&nbsp; <a href="https://north-star-hq.github.io/agentlane/">Docs</a></p>

<a href="https://north-star-hq.github.io/agentlane/#film">
  <picture>
    <source media="(max-width: 600px) and (prefers-reduced-motion: reduce)" srcset="media/marquee-mobile.jpg">
    <source media="(prefers-reduced-motion: reduce)" srcset="media/marquee.jpg">
    <source type="image/avif" media="(max-width: 600px)" srcset="media/marquee-mobile.avif">
    <source media="(max-width: 600px)" srcset="media/marquee-mobile.jpg">
    <source type="image/avif" srcset="media/marquee.avif">
    <img src="media/marquee.jpg" width="960" alt="Three sessions test a movie catalog on one Mac. The browser saves Neon Vale, the iPhone simulator saves Northline and the Android emulator saves Sun County. Android opens Neon Vale and can still add it. All 12 screenshots survive cleanup.">
  </picture>
</a>

Three sessions, one Mac. The browser saved _Neon Vale_. On Android, the same film still says _Add to watchlist_, because each session has its own database. [Watch the 20-second film at 60 fps](https://north-star-hq.github.io/agentlane/#film).

Works with **Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI and Antigravity**. Free, open source, and runs locally without an account.

## What's in a lane

Git worktrees let agents edit the same project without touching each other's files. The moment those agents run the app, they're back on one machine, reaching for the same port, the same database and the same simulator. Containers separate the servers, but an iPhone simulator needs macOS.

A lane is the missing half. It takes the worktree an agent is in and builds a running copy of your app around it.

<img src="media/lanes.png" width="960" alt="Left, worktrees: agents A and B share one port, one database and one simulator. Right, lanes: each agent has its own port, database and simulator.">

| Part                                                                                                         | What the agent gets                                                                                                        |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| [Servers and ports](https://north-star-hq.github.io/agentlane/docs/services.html)                            | Your dev servers, started from its worktree on ports nobody else has                                                       |
| [Data](https://north-star-hq.github.io/agentlane/docs/resources.html)                                        | A database of its own, created for the lane and removed with it                                                            |
| [A browser](https://north-star-hq.github.io/agentlane/docs/browsers.html)                                    | Chrome with its own profile, driven by Playwright and already signed in once you've added a test account                   |
| [A phone](https://north-star-hq.github.io/agentlane/docs/devices.html)                                       | An iOS simulator or Android emulator that no other agent can claim, driven by [our faster Maestro](#why-we-forked-maestro) |
| [A check on itself](https://north-star-hq.github.io/agentlane/docs/doctor.html)                              | `doctor` confirms that every server on its ports runs this worktree's code                                                 |
| [A guide to your app](https://north-star-hq.github.io/agentlane/docs/skills.html#what-lives-in-your-project) | How to sign in, where features are and what should happen, kept in your repo and updated by the agents                     |

One [registry](https://north-star-hq.github.io/agentlane/docs/lanes.html#the-registry) on your machine hands out the ports and devices, across every project that uses agentlane. That's how agents in different repositories stay apart too.

## What this opens up

**One change, checked on web and phone.** A lane can hold a browser and an iPhone simulator on the same database. Ask the agent to save a record in the browser and find it on the phone.

**Several bugs at once.** Give each agent a worktree and a bug, and ask for a test and a screenshot with the fix. Each one can run the whole app while the others run theirs.

**Different projects at the same time.** An agent in one repository is never handed a simulator that an agent in another is using. When they're all taken, it waits its turn.

**A new session that already knows your app.** The first agent writes down how to reach and check your main features. The next one starts from that instead of from zero.

**A Mac you can still use.** A lane nobody has called for 30 minutes stops its servers and gives its simulator back. The next call wakes it with its data.

## Whose code did your agent just test?

Playwright can start your app before the tests, or reuse one that's already running. Reusing it is a sensible default for one developer. With two agents on one Mac, the app that's already running may be the other agent's.

We tried it on two copies of a popular open-source budgeting app. Worktree A had the original code and its app open. In worktree B we broke the payee search on purpose, then ran B's own payee tests without a lane and with one, while A's app stayed open.

| B's payee tests, with B's search broken | Result        | Whose code they tested |
| --------------------------------------- | ------------- | ---------------------- |
| Worktree only                           | 6 of 6 passed | A's                    |
| Worktree with a lane                    | 3 of 6 failed | B's                    |

The first run is a green check for code that doesn't work. This isn't a bug in the app or in Playwright. It's what happens when two copies of an app share one address.

agentlane covers this in two steps. During setup, your agent [points your Playwright config at the lane's own address](https://north-star-hq.github.io/agentlane/docs/browsers.html#your-own-playwright-tests). Then [`doctor`](https://north-star-hq.github.io/agentlane/docs/doctor.html) checks that the server answering there was started from this worktree.

## Get started

**1. Run this in your project** with Node 24 or newer.

```sh
npx agentlane init
```

**2. Ask your coding agent**

```text
Set this project up with agentlane.
```

Your agent maps the screens and flows, configures the services and tries the steps in a fresh lane. Review and commit [`agentlane.json`](examples/expo-app/agentlane.json) and [the guide](examples/expo-app/.agents/skills/run/). The next agent gets both with the code.

[Getting started](https://north-star-hq.github.io/agentlane/docs/getting-started.html) · [Install for your agent](https://north-star-hq.github.io/agentlane/docs/install.html)

## What a verified fix looks like

> Fix the bug that lets me save a place after signing out. Check that the API rejects the write and leave a regression test.

Seeing the sign-in screen again only tells you what the browser did. In the [Places example](examples/expo-app/), the [regression test](examples/expo-app/web/tests/signed-out.spec.ts) tries to save another place and checks that the server returns `401`. The [feature guide](examples/expo-app/.agents/skills/run/features/web-places.md) tells the next agent to sign in separately for this test so your working browser stays signed in.

> Save a place, reload the app and check that it's still there. Show me a screenshot and the test.

The [Playwright test](examples/expo-app/web/tests/signed-in.spec.ts) checks the saved place on the page and reads it back from the API. In our run, [Chrome](site/assets/places-web.png) and [the iPhone](site/assets/places-ios.jpg) both showed `Test place eb144ab3` on port `41200`. A second lane on `41201` never saw it. We released the first lane and the second kept running.

[Run both checks yourself](https://north-star-hq.github.io/agentlane/docs/verify.html)

## How the next agent knows your app

During [setup](https://north-star-hq.github.io/agentlane/docs/setup.html), your agent follows routes, deep links and menus to build a [feature map](examples/expo-app/.agents/skills/run/features/). Each detailed page gives the starting state, the controls to use and the result to expect. The map flags paths the agent hasn't tried.

Move **Sign out** into **Settings** and the [development loop](https://north-star-hq.github.io/agentlane/docs/skills.html#dev-loop) tells the agent to update the path alongside the fix. If a feature has no page, it writes one from the steps it just verified.

Ask for a [full map check](https://north-star-hq.github.io/agentlane/docs/skills.html#maintain-verification-skill) and the agent tries each mapped feature on its platforms. It corrects stale steps and reports product regressions separately.

## The development loop

In a configured web project, your agent can go straight to the test.

```sh
npx agentlane exec --platform web -- npx playwright test
```

[`exec`](https://north-star-hq.github.io/agentlane/docs/up.html) starts the lane on the first run. Run the same command after an edit and it reuses the servers, database and saved login. Our [Places check](https://north-star-hq.github.io/agentlane/docs/speed.html#rerunning-a-browser-test) took **4.25 seconds** the first time and **1.23 seconds** on the next run.

| While you work           | What your agent can do                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start the right services | Run web tests without a mobile build. For a database check, [skip the app](https://north-star-hq.github.io/agentlane/docs/up.html#only-the-data-no-app) and add it later with the same data.           |
| Check the running code   | [`doctor`](https://north-star-hq.github.io/agentlane/docs/doctor.html) checks which checkout owns the listening process. A server in another worktree can pass a health check and still fail `doctor`. |
| Edit and retry           | Change a flag and [restart just the API](https://north-star-hq.github.io/agentlane/docs/up.html#restarting-one-service). The browser stays on the page you're debugging.                               |
| Review the result        | Save a test and a [recording or trace](https://north-star-hq.github.io/agentlane/docs/evidence.html). Use `keep` to leave the app open for you to try.                                                 |

[`release`](https://north-star-hq.github.io/agentlane/docs/lanes.html#a-lanes-life) stops the lane's servers, frees its device and cleans up its data. Screenshots, videos and traces stay for seven days. Supported session hooks release lanes automatically. An idle lane parks after 30 minutes by default and wakes with its data on the next call. Set [`parkMinutes` to `5`](https://north-star-hq.github.io/agentlane/docs/lanes.html#parking) for a five-minute idle window.

## Why we forked Maestro

Two iOS simulators used to compete for the same runner port. Alternating between them meant starting the runner over and over. [Our Maestro fork](maestro/README.md#patches) gives each session a port of its own. agentlane keeps the connection warm between actions.

On Android, an agent exploring a screen can skip a fixed 750 ms wait on a tap. On both platforms, [`run`](https://north-star-hq.github.io/agentlane/docs/drive.html) reports what changed on screen. When a step fails, the agent can see whether the action reached the device or whether it needs to look again. `record save` turns successful steps into a Maestro flow you can commit.

| What we timed                             | Speedup  | Measured time                | Compared with                  |
| ----------------------------------------- | -------- | ---------------------------- | ------------------------------ |
| Read an iOS screen with two simulators    | **50×**  | 0.12 s                       | 6.5 s with stock Maestro 2.8.0 |
| Get an iOS build in a new worktree        | **14×**  | 6.5 s from cache             | 91.5 s to rebuild              |
| Start an Android emulator                 | **8×**   | 1.6 to 1.8 s with Quick Boot | 14.6 s cold                    |
| Repeat a Playwright test in the same lane | **3.4×** | 1.23 s                       | 4.25 s including app startup   |

[How we measured each task](https://north-star-hq.github.io/agentlane/docs/speed.html#how-these-were-measured) covers the versions, hardware, sample sizes and commands. The film shows three local CLI sessions with edited timing and illustrative agent names.

## Where it fits

Run web apps on macOS or Linux, including [Docker](https://north-star-hq.github.io/agentlane/docs/docker.html). Mobile lanes use Xcode simulators or Android SDK emulators on a Mac. [Check requirements](https://north-star-hq.github.io/agentlane/docs/requirements.html).

Keep your existing [Playwright tests](https://north-star-hq.github.io/agentlane/docs/browsers.html#your-own-playwright-tests) and [Maestro flows](https://north-star-hq.github.io/agentlane/docs/drive.html#running-maestro-under-exec). Playwright drives the browser by default. You can choose agent-browser or [run Bombadil](https://north-star-hq.github.io/agentlane/docs/browsers.html#explore-with-bombadil) against the lane's browser to explore sequences of actions.

[How agentlane works with your other tools](https://north-star-hq.github.io/agentlane/docs/neighbours.html) · [CLI, MCP and plugins](https://north-star-hq.github.io/agentlane/docs/parts.html) · [Configuration](https://north-star-hq.github.io/agentlane/docs/config.html)

## Security and telemetry

agentlane runs locally and sends no telemetry of its own. It checks the downloads it pins, including its Maestro build and browser tools. The Maestro fork removes the update check, error reporter, screen report and PostHog analytics. Maestro's cloud tools still contact its servers. Playwright and agent-browser retain their upstream behavior.

Your coding agent can send screen content and screenshots to its model. Use test accounts and data. See [what leaves your machine](https://north-star-hq.github.io/agentlane/docs/faq.html#does-agentlane-send-anything-off-my-machine) and [how to report a vulnerability](SECURITY.md).

## Acknowledgements

agentlane is built on these projects, and we're grateful to their authors:

- [Maestro](https://github.com/mobile-dev-inc/Maestro) drives every simulator and emulator. agentlane ships it with the patches in [`maestro/`](maestro/).
- [Playwright](https://github.com/microsoft/playwright) drives the browser by default, on [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/).
- [agent-browser](https://github.com/vercel-labs/agent-browser) is the other browser driver a lane can run.
- [pstack](https://github.com/cursor/plugins/tree/main/pstack), Lauren Tan's skills for Cursor, is where dev-loop and the two verification skills began. Parts of them are adapted from it under the MIT licence.

The Android robot is reproduced or modified from work created and shared by Google and used according to terms described in the [Creative Commons 3.0 Attribution License](https://creativecommons.org/licenses/by/3.0/).

[Documentation](https://north-star-hq.github.io/agentlane/) · [CLI reference](https://north-star-hq.github.io/agentlane/docs/cli.html) · [Guide for agents](https://north-star-hq.github.io/agentlane/llms.txt) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). Our Maestro build uses the [Apache 2.0 license](maestro/LICENSE-maestro). See the [patches and notices](maestro/).

Made by North Star.
