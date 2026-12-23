---
title: "How setup decides"
short: "What setup learns from your code, what it asks you and how it verifies the result."
summary: "Your agent works out how to run and test the project from a fresh checkout. It saves the commands in the repository and tries them in a new lane before handing the project back."
---

Setup starts when you say yes to the question [`up`](up.md#in-a-project-with-no-config-yet) has your agent ask, or when you ask for it with "Set this project up with agentlane." The agent runs [`init`](install.md) and follows the `setup` skill. It keeps what a first `up` worked out and fills in the rest. It can adapt project code where needed, for example to let a server accept a different port. Review those changes along with the config and tests.

## Survey

The agent reads the repository before it decides anything, and notes where it found each answer, or that the project has none:

- **Apps.** A mobile app (Expo or React Native, an Xcode project, a Gradle project), a web app, or both, and where each lives in a monorepo.
- **Servers.** Every long-running process the apps need, such as Metro, an API, a web dev server, workers or a local database container, how the repository starts each, and the port each binds.
- **Data.** The databases and other stores, local or hosted, and how the tests create, migrate, seed and reset them.
- **Sign-in.** The test accounts, where their credentials come from (by variable name, never by value), and any seam the tests already use.
- **Proof that exists.** Committed Maestro flows, Playwright suites, other end-to-end tests, and how CI runs them.
- **How agents run it today.** Existing run skills, `AGENTS.md`, `CLAUDE.md`, the README, and the agent folders the repository commits.

## Baseline

Before it changes anything, the agent records which committed flows and suites pass. It runs each one where it can without installing simulators or browsers, or reads its last result in CI, or marks it unknown. That baseline is how the summary shows that setup broke nothing.

## Decisions

Each of these gets an answer and a one-line reason:

| Decision                | How setup decides                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Platforms               | Each app the project ships: `app` for the mobile app, `web` for the web app, or both.                                                   |
| Data per lane or shared | Per lane, as a [resource](resources.md), when the tests already create a local database, test-only databases included. The server they live in as a [shared service](shared.md). A hosted database, with its variables listed as shared and its cleanup named, when only a hosted one exists. |
| Sign-in                 | The app's own sign-in endpoint with a test account, called from the `signin` hook.                                                       |
| Browser driver          | Playwright, unless the project already drives browsers with agent-browser.                                                               |
| Agents to wire          | The agent running setup, and every agent whose folder the repository commits.                                                            |

What only you can answer, such as a real trade-off, a credential it can't find or a hosted database the project must keep, it asks in one message, each question with its recommended answer. It keeps working on everything else while it waits. In a run with nobody to answer, it takes its recommendation and lists it as an assumption.

## Wiring the agents

When `node_modules/.bin/agentlane` is missing, setup runs `npx -y agentlane init`, which adds agentlane as a dev dependency with the project's package manager. Then it runs `init` with the agents it decided on:

```sh
node_modules/.bin/agentlane init --agents claude,codex
node_modules/.bin/agentlane init --agents claude,codex --check
```

It keeps the notes `init` prints for each agent: those are the trust prompts you accept once.

## Config and run skill

The agent uses [`create-verification-skill`](skills.md#create-verification-skill) to turn the survey into two things future sessions can use.

- **A runnable config.** [`agentlane.json`](config.md) tells the CLI what to start, where services listen and how to create and clean up the data for one lane. The agent adjusts existing Playwright tests and Maestro flows to use the lane's addresses. `doctor` checks the config against the schema.
- **A map of the user paths.** The agent reads the project's feature index or discovers features through routes, tabs, menus, commands, deep links and docs. It writes a [run skill and feature pages](skills.md#what-lives-in-your-project) in `.agents/skills/run/`.

The map lists every feature the agent found and marks the ones it hasn't driven. Setup drives three to five important ones and writes a page for each. A page holds what an agent can't find out quickly: the exact commands and the result that proves the feature, the test account and data it needs, the names of its controls and what can fool the test. For example, the [Places page](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.agents/skills/run/features/web-places.md) explains why a test should look for a unique place instead of counting rows.

## Bringing each platform up

For each configured platform, the agent runs `up --platform <name>`, follows the fixes from [`doctor`](doctor.md) and tries again until the app is ready and `doctor` lists [no part of setup as open](doctor.md#what-is-left-to-set-up), or it finds a blocker. The first native build can take several minutes.

The agent follows its new guide in a fresh lane, drives one mapped feature per app and checks that cleanup leaves the evidence intact. It runs the project's committed suites and flows through `exec`, compares the results with the baseline and releases the lane. If setup wrote instructions for data-only tests, the agent tries those too.

## The summary

Review the files the agent changed and the decisions behind them. The report should show `doctor` results per platform, the before and after result for each suite, any paths the agent couldn't test, and the accounts or trust prompts it still needs you to handle.

Commit the files you reviewed. The [development loop](skills.md#dev-loop) tells the next agent to keep the feature pages current as it works. Use the [maintenance pass](skills.md#maintain-verification-skill) to check the entire map.
