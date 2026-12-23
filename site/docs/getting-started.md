---
title: Getting started
short: Paste one sentence to your coding agent and your app runs in a lane of its own.
summary: "Your agent starts the app from one sentence. After your yes, it sets up the rest once, and every later session starts from there."
---

## What you need

- Node 24 or newer, and a project in a git repository.
- For a web app, a Mac or Linux. agentlane downloads the browser it drives.
- For an iOS app, a Mac with Xcode and an iOS simulator runtime.
- For an Android app, a Mac with the Android SDK, its emulator and a system image.
- To drive either mobile app, JDK 17, which Maestro needs.

[Where it runs](requirements.md) has the full list, including the system libraries Chrome needs on Linux.

If you'd like to try agentlane before changing your own project, [run the Places example](verify.md). It already has a config, a feature map and tests.

## 1. Start the app

Start your coding agent in the project and paste this.

```text
Run `npx -y agentlane up`, outside your sandbox if you have one, and follow what it prints.
```

In a web or Expo project, `up` works out the start command from `package.json`, starts the app on a free port with a browser or simulator of its own, and saves what it worked out in `agentlane.json`. It ends by telling your agent how to run the tests, what isn't set up yet and what to ask you. When it can't tell how a project starts, it says what it found and what to do next. [Run the app in a lane](up.md#in-a-project-with-no-config-yet) has the details.

You can run it yourself too, from the project's folder:

```sh
npx agentlane up
```

An agent's sandbox often blocks the ports and processes a running app needs. `up` then says [what to ask you](troubleshooting.md#an-agents-sandbox).

## 2. Say yes to the setup

Your agent asks whether to finish the setup. After your yes, it runs `npx -y agentlane init` and follows what that prints. `init` adds agentlane as a development dependency and connects the [skills, MCP server and hooks](parts.md). It also adds a [short note](install.md#the-note-in-your-instructions-file) to your agent's instructions file, so a new session runs the app through agentlane. It backs up files it changes and shows any trust prompts you need to accept.

To connect every agent you use, run it yourself in the project and pick them from the list. Then ask one of them to do the rest.

```sh
npx agentlane init
```

```text
Set this project up with agentlane.
```

For a scripted install, name the agents, as in `npx agentlane init --agents claude,codex`. [Install for your agent](install.md) lists the files, options and plugin setup for all six agents.

The agent reads your repository, builds on the `agentlane.json` that `up` may have written, checks which tests already pass and asks about anything it can't infer, such as where to get a test account. It starts the app on each configured platform, checks the running services and tries the instructions it wrote. The first native build can take several minutes.

[`doctor`](doctor.md#what-is-left-to-set-up) says what is left of three parts: a database for each lane, sign-in and the guide for checking the app.

Review the changes together. Two files are good places to start.

| Open | What to look for |
| --- | --- |
| [`agentlane.json`](config.md) | How each service starts, how the app finds its API, which data each lane gets and how to sign in. |
| [`.agents/skills/run/features/README.md`](skills.md) | The starting state and a list of the features your agent found, with a page for each one it has driven. |

Read the setup report for the checks that passed, the paths the agent hasn't tried and anything it needs from you. Commit the config, hooks, guide and tests you want the team to share. A [fresh worktree](up.md) gets those instructions with the code.

<details>
<summary>Loading the setup skill by name</summary>

| Agent                   | How to start setup                                |
| ----------------------- | ------------------------------------------------- |
| Claude Code             | `/setup`, or `/agentlane:setup` with the plugin   |
| Codex                   | `$setup`                                          |
| Grok Build (Cursor)     | `/setup`                                          |
| GitHub Copilot CLI      | `/setup`                                          |
| Gemini CLI, Antigravity | Ask for the setup skill by name                   |

</details>

The [setup skill](setup.md) teaches an agent how to configure the project. The CLI command `agentlane setup` runs a setup hook the project already defines.

## 3. Your first prompt

Open a fresh agent session in the project. Ask for the result you want and how you'd like to check it. These examples use [Places](https://github.com/north-star-hq/agentlane/tree/main/examples/expo-app).

**Check a feature**

> Save a place, reload the app and check that it's still there. Show me a screenshot and the test.

The agent can use the [feature guide](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.agents/skills/run/features/web-places.md) to open a signed-in browser. The test verifies the place on the page and reads the record back from the API.

**Give the agent a bug report**

> Fix the bug that lets me save a place after signing out. Check that the API rejects the write and leave a regression test.

The example already has a passing test for this case. It checks that the sign-in form returns, then submits a new place and expects HTTP `401`. [Run both checks](verify.md) to see the difference.

## 4. When you're done

Ask the agent to leave the app running if you want to try the fix yourself. It can use [`keep`](lanes.md#holding-a-lane-up) and tell you when the hold expires. Otherwise it should release the lane. To do that yourself, run this in the session and folder that own it.

```sh
npx agentlane release
```

Release stops the lane's processes and runs your cleanup commands. [Evidence](evidence.md) stays for seven days. If you step away, an idle lane [parks](lanes.md#parking) after 30 minutes by default and wakes with its data on the next call.

## Next

- [What a lane holds](lanes.md) explains how agents work in parallel on one machine.
- [How setup decides](setup.md) walks through the files your agent writes.
- [Verify a change](verify.md) takes one feature through the browser, API and mobile app.
- [CLI](cli.md) covers individual commands.
