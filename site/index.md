---
title: agentlane
problem: Run and test your app in parallel with AI coding agents
description: >-
  Give each AI coding agent its own running app and a shared map of how to test it. Run web, iOS and Android side by side with Claude Code, Codex, Grok Build (Cursor), GitHub Copilot, Gemini CLI and Antigravity.
badge:
  text: Free, open source, runs on your machine
  href: https://github.com/north-star-hq/agentlane
headline: Stop your coding agents fighting over ports, simulators and databases.
marked: fighting
sentence: Every agent gets its own running copy of your app, with tools to see it, drive it and test it.
buttons:
  - label: Get started
    href: docs/getting-started.html
    primary: true
  - label: Star on GitHub
    href: https://github.com/north-star-hq/agentlane
    icon: star
install:
  - label: Paste this to your coding agent
    prompt: Run `npx -y agentlane up`, outside your sandbox if you have one, and follow what it prints.
  - label: Connect every agent you use
    command: npx agentlane init
agents:
  - Claude Code
  - Codex
  - Grok Build (Cursor)
  - GitHub Copilot
  - Gemini CLI
  - Antigravity
heroAlt: >-
  Three sessions test a movie catalog on one Mac. The browser saves Neon Vale, the iPhone simulator saves Northline and the Android emulator saves Sun County. Android opens Neon Vale and can still add it. All 12 screenshots survive cleanup.
cards:
  - icon: plug
    title: Run only what you need
    text: A web test skips the mobile build. Start with just a database, then open the app against the same data.
    href: docs/up.html
  - icon: phone
    title: Give each agent a lane
    text: Each session gets its own ports and servers. Connect a browser and a phone to one database while a second agent tests against another.
    href: docs/lanes.html
  - icon: eye
    title: Map the app once
    text: Setup finds features in routes, menus and deep links. As an agent changes a flow, it updates the instructions the next agent will use.
    href: docs/skills.html
  - icon: shield
    title: Catch the wrong checkout
    text: A server can answer on the right port and still run the wrong code. `doctor` checks which process is listening and where it started, and `exec` stops a test run aimed at another worktree.
    href: docs/doctor.html
  - icon: play
    title: Turn a fix into a test
    text: Save working taps as a Maestro flow. On web, have the agent write a Playwright test that checks the screen and the API.
    href: docs/verify.html
  - icon: cycle
    title: Get your machine back
    text: Idle lanes give up their devices and wake with their data intact. Release a lane and you keep the screenshots and traces for seven days.
    href: docs/lanes.html#a-lanes-life
about:
  title: What happens when you ask for a fix?
  paragraphs:
    - >-
      "I signed out and I can still save changes. Fix it and leave a regression test."
    - >-
      A fresh agent opens the [feature map](docs/skills.html), finds the sign-in steps and starts the web app in its own [lane](docs/lanes.html). It can reproduce the bug, edit the code and retry on the same running server.
    - >-
      Getting back to the sign-in screen is half the check. The [test](docs/verify.html) also tries to save a new record and expects the API to return `401`. You can run that check again on the next change.
speed:
  - comparison: '**50×** faster iOS screen reads'
    value: 0.12 s
    label: per screen read with two iOS simulators, against 6.5 s with stock Maestro 2.8.0
  - comparison: '**¼** of the memory per iOS simulator'
    value: 0.9 GB
    label: for an idle iOS simulator in a lane, against 3.4 GB with all its background services on
  - comparison: '**14×** faster iOS builds from cache'
    value: 6.5 s
    label: to get a cached iOS build in a new worktree, against 91.5 s to rebuild
  - comparison: '**8×** faster Android emulator starts with Quick Boot'
    value: 1.6–1.8 s
    label: to start an Android emulator with Quick Boot, against 14.6 s for a cold boot
---
