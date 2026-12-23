---
title: "The CLI, the MCP server and the plugins"
label: "CLI, MCP and plugins"
short: "How a request reaches the right running app."
summary: "The CLI starts and manages the app. The MCP server lets agents inspect it and take actions. Both use the same lane, so a test in the terminal can check what the agent just did on screen."
---

## The CLI

The project installs agentlane as a development dependency. Your lockfile pins the version. Every operation is available in a shell, so the [same commands](cli.md) work in an agent session and a CI script.

```sh
node_modules/.bin/agentlane up
node_modules/.bin/agentlane look --interactive
node_modules/.bin/agentlane release
```

The CLI looks up the current session and folder in a [local registry](lanes.md#the-registry). That tells the command which servers, browser or device belong to it. You don't have to paste a URL, simulator ID or lane number between commands.

## The MCP server

`agentlane mcp` serves three [tools over stdio](mcp.md). `look` reads the current screen and `screenshot` returns the image itself. On a mobile device, `run` executes Maestro YAML and reports what changed. A web agent drives the browser through the [browser CLI under `exec`](browsers.md).

## The plugins and hooks

`init` connects the skills, the MCP server and the [hooks each host supports](guard.md#per-agent). The guard checks shell commands that could reach the wrong device or browser. A session-end hook starts cleanup when the host reports the session has finished.

Claude Code, Codex, Grok Build (Cursor) and Gemini CLI can also load skills and MCP through the [plugins](install.md). The Claude Code plugin puts `agentlane` on the Bash tool's PATH. Keep the hooks `init` writes in the project so they work on machines without the plugin.

## Skills

The [development loop](skills.md#dev-loop) tells the agent when to start the app, what to verify and which evidence to leave. The [project guide](skills.md#what-lives-in-your-project) supplies the local details, such as how to sign in, how to reach a screen and which records should change.

## Which to use

| Task | Use |
| --- | --- |
| Start the app, check it and release the lane | `up`, `doctor` and `release` in the CLI |
| Read the screen or take a screenshot | `look` and `screenshot` in the CLI or MCP |
| Try a mobile flow | `run` in the CLI or MCP |
| Drive a browser | `exec` with Playwright or agent-browser |
| Keep a trace or change device settings | `evidence` or `device` in the CLI |
| Run the project's existing tests | `exec -- <command>` |

## Why node_modules/.bin/agentlane

Skills and run skills write every command as `node_modules/.bin/agentlane <command>`, run from the project root. That path works in every agent's shell. A bare `agentlane` is on the PATH only in Claude Code with the plugin, and a skill has to work in whichever agent reads it. You can type `npx agentlane` yourself; it runs the same binary.
