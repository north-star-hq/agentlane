---
title: How agents learn to test your app
label: The feature map
short: How agents learn the routes through your app and keep the instructions current.
summary: "A new session can start with the test account, the path to a screen and the exact result to check. Those instructions live next to your code. They work even when the person who wrote them used a different coding agent."
---

## A task for a new agent

> Save a place, reload the app and check that it's still there. Show me a screenshot and the test.

Open the [Places feature map](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.agents/skills/run/features/README.md). It tells the agent which data the app starts with and which pages cover web and mobile. Two pages answer different parts of the same question.

| Read | What the agent learns |
| --- | --- |
| [Web places](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.agents/skills/run/features/web-places.md) | The browser starts signed in. Add a unique name, reload and check the same name and minutes in the API. Earlier runs can leave extra rows. |
| [Mobile API screen](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.agents/skills/run/features/mobile-api.md) | Tap `home-open-api` and then `api-reload`. A place saved in the browser should appear here when both apps use the same lane. |

A second task uses the same map.

> Fix the bug that lets me save a place after signing out. Check that the API rejects the write and leave a regression test.

The [existing regression test](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/web/tests/signed-out.spec.ts) signs in through the form first. Signing out of the saved session would also sign the lane's browser out. The feature page records that detail so the next agent can avoid disrupting other checks. [Run both examples](verify.md).

## What lives in your project

The **run skill** is the guide your agent writes for your project. You can read it, edit it and review changes in a pull request.

```text
agentlane.json                     Services, ports, data, sign-in and build inputs
.agents/skills/run/
  SKILL.md                         How to launch, check and release the app
  features/
    README.md                      Starting state and a list of features
    web-places.md                  Commands, controls and traps for the web app
    mobile-api.md                  The same for the API screen on a phone
    mobile-home.md                 The same for Home, the sheet and Details
```

Your feature names come from your app. A page holds only what an agent can't find out quickly from the app and the code: exact commands and the result that proves the feature, test accounts, the names of the controls on each platform and known traps. Commit these files and a fresh checkout gets the instructions with the code.

## The suite at a glance

The project guide tells the agent where to go in **your app**. The skills that ship with agentlane tell it how to do the work.

| Skill | When the agent uses it |
| --- | --- |
| [`setup`](#setup) | When adding agentlane to the project, or finishing what [`doctor`](doctor.md#what-is-left-to-set-up) lists as open. |
| [`create-verification-skill`](#create-verification-skill) | When writing the config, the run skill and the first feature map. |
| [`dev-loop`](#dev-loop) | While changing code and checking it in a running app. |
| [`drive`](#drive) | When exploring a screen, acting on it or recording a test. |
| [`maintain-verification-skill`](#maintain-verification-skill) | When checking the whole map against the current app. |
| `device` | When older instructions need to redirect to `drive`. |

## setup

Ask your agent to "Set this project up with agentlane." The agent reads the repository and establishes which checks already pass. It identifies services, native builds, dependencies, test accounts and data. It asks you for decisions the code can't settle, then tries the setup on each platform. [How setup decides](setup.md) covers the choices and the report you get back.

## create-verification-skill

The agent uses the project's own feature list if one exists. Otherwise it follows routes, tabs, menus, deep links, commands and documentation to find the screens and flows. It lists every feature it finds in an index.

It drives the three to five most important ones and writes a page for each. The index marks the others as not driven yet. For each app, it starts a fresh lane, follows the guide through one mapped feature, runs a committed test or flow and confirms the evidence still exists after release.

## dev-loop

The development loop keeps the agent working in the same running copy while it edits the code.

1. **Run the smallest useful part.** Start the web app without a simulator or get [only the project's data](up.md#only-the-data-no-app). A test under `exec` can bring up its own lane on the first call.
2. **Check where the app is running.** [`doctor`](doctor.md) checks the services, the checkout and the installed build. The feature page tells the agent which account, data or flag to expect.
3. **Reproduce the behavior.** Follow the user's path and observe what happens before editing. After the change, try it again. Restart a service if its environment changed.
4. **Verify the fix.** Run the project's test through `exec`, which [stops a run that would test another worktree's code](up.md#whose-code-a-command-ran-against) and says when it can't tell. Check the side effect where it landed, such as a record in the API. Try a nearby failure case. A check that couldn't reach the screen stays unverified.
5. **Leave the next agent the working path.** If the change moved a control or changed what proves success, update the feature page in the same change. If there's no page yet, write one with the commands, controls and traps you just found. Save the evidence and release the lane, or hold it for review.

For example, moving **Sign out** from the home screen into **Settings** changes how a user reaches the action. The agent updates that route and the affected test. The API should still refuse the next write.

## drive

Use [`look`](drive.md#reading-the-screen) to find a control by its label, role or test ID. On a device, `run` executes Maestro steps and reports what changed. The agent can [save successful steps](drive.md#recording-a-flow) as a YAML flow. In a browser it uses the [driver's CLI](browsers.md) under `exec` and writes a Playwright test alongside yours.

A screenshot helps someone judge the result. A test with an assertion lets someone repeat it. [Verify a change](verify.md) shows how the two fit together.

## maintain-verification-skill

The agent updates individual pages as it works. For a wider check, ask it to review the map.

> Check the feature map against the code and the running app. Try each feature on the platforms it supports. Fix stale instructions and report any product bugs separately.

This pass checks the index against the source and recent changes, looks for missing features and tries each feature on every platform it ships on. It records any path it couldn't reach and the missing prerequisite. If a page or test setup is wrong, the agent corrects it and reruns the check. If sign-out now accepts a write that should fail, it reports the regression and leaves the expected `401` in the guide.

The maintenance skill can propose one pull request with verified corrections. It runs when requested, when a broader review is warranted or when you schedule it. A commit alone doesn't start an audit.

## How the stubs work

The files `init` writes in `.agents/skills/` are stubs. Each holds the skill's name and description, so the agent knows when to load it, and one instruction:

```text title=".agents/skills/drive/SKILL.md"
Run `node_modules/.bin/agentlane skills get drive` from the project root and follow what it prints.
It prints this skill for the version of the toolkit installed in this project.
```

Because the full text ships in the package, upgrading agentlane upgrades those instructions. To inspect the version your project uses, run these commands.

```sh
npx agentlane skills list
npx agentlane skills get dev-loop
```

> [!NOTE]
> Parts of `dev-loop` and both verification skills are adapted from [pstack](https://github.com/cursor/plugins/tree/main/pstack), Lauren Tan's skills for Cursor, under the MIT License. Each of those skills' folders in the package carries the licence. [Honorable mentions](acknowledgements.md) has more.
