---
title: "MCP server"
short: "The `look`, `run` and `screenshot` tools over MCP."
summary: "Let an agent inspect the current screen, run a mobile flow and take screenshots without passing a device ID. The MCP server uses the same lane as the CLI in the agent's session and folder."
---

## Starting the server

You don't start it yourself: each agent starts it from the entry `init` wrote. By hand it is:

```sh
npx agentlane mcp
```

The server speaks MCP over stdio. It finds the lane from the agent session that started it and the folder it runs in, so no tool takes a device id or a browser session, and no tool can reach another lane. In a lane with [several phones or browsers](drive.md#several-phones-in-one-lane), `on` names the one a call is for, or several with commas, which are then called at the same time. `look` and `screenshot` also take `all`. The answers come in one text, each under its name, with the pictures after it. A tool called before the session has a lane answers with the command that makes one. A tool called on a parked lane brings the lane back first, and every call counts toward the lane's last use.

While it runs, the server checks every minute whether the lanes on the machine need the sweep, which parks unused lanes and ends those whose owner is gone, and starts it in a process of its own when they do, so its tool calls never wait on it. [What a lane holds](lanes.md#the-sweep) describes the sweep.

The server serves the whole agent session. When one session holds lanes in several folders, as parallel subagents in their own worktrees do, each subagent should run `look`, `run` and `screenshot` as shell commands from its own worktree, or pass them `--worktree <dir>`.

The site builds the tool sections below from the server's own tool definitions.

## Tools

<!-- generated: mcp look -->

<!-- generated: mcp run -->

<!-- generated: mcp screenshot -->

## Where init registers it

`init` adds the server under the name `agentlane` to each agent's own config:

| Agent          | File                      | Time limit on one call                                 |
| -------------- | ------------------------- | ------------------------------------------------------ |
| Claude Code    | `.mcp.json`               | `"timeout": 3600000` only in place of a shorter one you set; Claude Code's own is about 28 hours |
| Codex          | `.codex/config.toml`      | `tool_timeout_sec = 3600`                              |
| Grok Build (Cursor) | `.cursor/mcp.json`   | none; the file has no documented setting for it        |
| GitHub Copilot | `.mcp.json`               | `"timeout": 3600000`                                   |
| Gemini CLI     | `.gemini/settings.json`   | `"timeout": 3600000`                                   |
| Antigravity    | `.agents/mcp_config.json` | `"timeoutSeconds": 3600`                               |

Codex stops an MCP call after 60 seconds, GitHub Copilot after 30, Antigravity after 3 minutes and Gemini CLI after 10. One call on agentlane's server can take much longer. A first `look` on a fresh iOS simulator can take several minutes, the server waits up to 28 minutes for a `run`, and the same call may first wake a parked lane, install Maestro or restart the driver. So `init` sets each of those four limits to 60 minutes, enough for a call that wakes a parked lane, installs Maestro and runs the longest flow. The agent stops a call that stacks more waits than that, such as a wake that first waits for another worktree's build, before agentlane can end it with an error of its own. `init` raises a shorter value, and keeps a longer one or Antigravity's `-1`, which turns its limits off. In GitHub Copilot, Gemini CLI and Antigravity the same value also limits how long the server has to start, and 60 minutes is longer than each one's default. Claude Code gets the value only in place of a shorter one, since its own limit is longer. Where Copilot is wired too, Claude Code reads Copilot's 60 minutes from the same `.mcp.json`. `doctor` warns when an entry has no limit or a shorter one, and names the file, the key and the value it needs.

Grok Build's app documents no limit on an MCP call, and its terminal program, `grok`, allows 100 minutes by default. The older `cursor-agent` command-line program stops a call after 60 seconds, and a project can't change that, so there a first call on a fresh iOS simulator can fail before the server answers.

Each entry runs a short `sh` script that looks for `node_modules/.bin/agentlane` from the project folder upwards and runs its `mcp` command, so the tools always come from the version the project installed. Without agentlane installed, the server exits with a message that says to add it:

```json title=".mcp.json"
{
  "mcpServers": {
    "agentlane": {
      "command": "sh",
      "args": ["-c", "d=\"$PWD\"; while [ ! -x \"$d/node_modules/.bin/agentlane\" ] && [ \"$d\" != / ]; do d=$(dirname \"$d\"); done; if [ -x \"$d/node_modules/.bin/agentlane\" ]; then exec \"$d/node_modules/.bin/agentlane\" mcp; fi; echo \"agentlane: no node_modules/.bin/agentlane in $PWD or the folders above it; add the toolkit to this project\" >&2; exit 1"]
    }
  }
}
```

With the Claude Code plugin, the same server is `plugin:agentlane:device`, and in a project without agentlane it still starts and answers every call with the install command.
