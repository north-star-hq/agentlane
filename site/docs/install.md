---
title: "Install for your agent"
short: "What init detects, installs and writes for each agent, and the Claude Code plugin."
summary: "Run `npx agentlane init` in the project and choose the coding agents you use. Each one gets access to the same project guide and the version of agentlane your lockfile pins."
---

## One command

```sh
npx agentlane init
```

Run it at the root of your project, then commit what it writes. Every agent reads its files from the repository, and they hold no path or secret from your machine. The rest of this page says what `init` decides and what it writes.

## Which agents init wires

With no flags, `init` checks each agent in turn. It looks first for the variable that agent sets in the shells it runs commands in, which tells `init` that the agent itself is running it. Then it looks for that agent's files in the project.

| Agent          | Variable                                                      | Project files                                                                                    |
| -------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Claude Code    | `CLAUDE_PID`                                                  | `CLAUDE.md`, `CLAUDE.local.md`, `.claude/`                                                       |
| Codex          | `CODEX_THREAD_ID`                                             | `.codex/`                                                                                        |
| Grok Build (Cursor) | `CURSOR_AGENT`, `CURSOR_CONVERSATION_ID`, `GROK_SESSION_ID`, `GROK_AGENT` set to `1` | `.cursor/`, `.cursorrules`, `.grok/` |
| GitHub Copilot | `COPILOT_CLI`, `COPILOT_AGENT_SESSION_ID`, `COPILOT_RUN_APP`  | `.github/copilot-instructions.md`, `.github/instructions/`, `.github/copilot/`, `.github/hooks/` |
| Gemini CLI     | `GEMINI_CLI`                                                  | `GEMINI.md`, `.gemini/`                                                                          |
| Antigravity    | `ANTIGRAVITY_AGENT`, `ANTIGRAVITY_TRAJECTORY_ID`              | `.agents/rules/`, `.agents/workflows/`, `.agents/mcp_config.json`, `.agents/hooks.json`, `.agent/` |

Cursor became Grok Build in November 2026. agentlane treats them as one agent and calls it `cursor`, so a project that already uses either needs no change. `--agents grok` does the same as `--agents cursor`.

`AGENTS.md`, `.mcp.json`, `.agents/skills/` and `.agents/plugins/` are read by several agents, so none of them names one.

In a terminal, `init` lists all six agents with the ones it found checked, and the signal beside each:

```text
Which agents do you use in this project?
  1. [ ] claude
  2. [ ] codex
  3. [ ] cursor
  4. [ ] copilot
  5. [x] gemini       GEMINI.md
  6. [ ] antigravity
Press Enter to wire gemini, or type the numbers or names to wire instead (such as 1,3 or claude,codex):
```

When an agent or a CI job runs it, `init` never asks, even in a terminal. It wires what it found, prints the signal for each, and ends with what is left to set up and the command that tells the agent how. When it finds nothing, it exits 2 and asks for `--agents` or `--all`.

An agent `init` doesn't recognize sees the list. When nobody presses a key for 30 seconds, `init` writes nothing, prints the command that needs no answers and exits 2. Once you press a key, it waits for as long as you take. Both flags work the same everywhere:

```sh
npx agentlane init --agents claude,codex
npx agentlane init --all
```

## The package

The hooks and the MCP server that `init` writes run `node_modules/.bin/agentlane`, found from the project folder upwards. So when the nearest `package.json` doesn't list agentlane, `init` adds it as a dev dependency, at `init`'s own version, with the project's package manager. It picks the manager from the `packageManager` field, then the lockfile, then the package manager that ran `init`, and uses npm when none of them names one.

| Package manager | Command `init` runs                                                     |
| --------------- | ----------------------------------------------------------------------- |
| pnpm            | `pnpm add --save-dev`, with `--workspace-root` at a workspace root      |
| Yarn            | `yarn add --dev`, with `--ignore-workspace-root-check` at a Yarn 1 workspace root |
| Bun             | `bun add --dev`                                                         |
| npm             | `npm install --save-dev`, with `--no-package-lock` in a project that has no lockfile |

- A project with no `package.json` gets a private one to hold the dependency. `init` warns when `node_modules/` isn't in `.gitignore`.
- A project that already lists agentlane keeps its version. `init` says so when that version differs from its own.
- When the install fails, the files `init` wrote stay. It exits 1 and prints the exact command to run.
- `init --check` writes and installs nothing, and exits 1 when a file would change.

## What init writes

`init` connects the same skills and MCP tools to each agent using its own configuration format. All six support the guard. Antigravity lacks the session-end event the other five use for release.

| Agent          | Skills                                                  | MCP server                | Guard and release hooks                         |
| -------------- | ------------------------------------------------------- | ------------------------- | ----------------------------------------------- |
| Claude Code    | `.agents/skills/`, linked into `.claude/skills/`        | `.mcp.json`               | `.claude/settings.json`                         |
| Codex          | `.agents/skills/`                                       | `.codex/config.toml`      | `.codex/hooks.json`                             |
| Grok Build (Cursor) | `.agents/skills/`                                  | `.cursor/mcp.json`        | `.cursor/hooks.json`                            |
| GitHub Copilot | `.agents/skills/`                                       | `.mcp.json`               | `.github/hooks/agentlane.json`                  |
| Gemini CLI     | `.agents/skills/`                                       | `.gemini/settings.json`   | `.gemini/settings.json`                         |
| Antigravity    | `.agents/skills/`                                       | `.agents/mcp_config.json` | `.agents/hooks.json` (the guard only)           |

The MCP server entry also raises the agent's time limit on one call to 60 minutes, where the agent's own limit is shorter and a project can set it. That is enough for a call that wakes a parked lane, installs Maestro and runs the longest flow, and the agent stops a call that waits longer. [MCP server](mcp.md#where-init-registers-it) lists each agent's key.

Each skill file is a short stub that runs `node_modules/.bin/agentlane skills get <name>`, so the agent reads the skill for the version the project has installed. [The skills](skills.md) explains why.

`init` edits a file it shares with you, such as `.claude/settings.json`, in place: it adds or replaces only its own entries. Running it again changes nothing. A file it changes is backed up first, and a file it can't parse is refused, with nothing written.

Before it writes, `init` tries what it is about to change. When it can't write a file, then or later, it names the file, puts back any it had changed and exits 1. If it can't put one back either, it names that file and the folder with its backups. Each file is replaced whole or not at all, so a disk that fills up halfway leaves your text as it was. Codex's own sandbox stops it this way, because it keeps `.agents/` and `.codex/` read-only: the agent then asks you to let it run `init` outside the sandbox.

### The note in your instructions file

An agent in a new session reads the project's instructions file before anything else. `init` adds a short note there that says to run the app through agentlane, with the three commands for it.

| Agent | File |
| --- | --- |
| Codex | `AGENTS.md`, or the file your Codex settings name in `project_doc_fallback_filenames` when the project has that one instead |
| Grok Build (Cursor) | `AGENTS.md`, else `AGENT.md` or `CLAUDE.md` when the project has one. Only its terminal program reads those two |
| GitHub Copilot | `AGENTS.md`, else `CLAUDE.md` or `GEMINI.md` when the project has one |
| Antigravity | `AGENTS.md`, else `GEMINI.md` when the project has one |
| Claude Code | `CLAUDE.md` or `.claude/CLAUDE.md` when the project has one, else `AGENTS.md`, which Claude Code reads when there is no `CLAUDE.md` |
| Gemini CLI | `GEMINI.md`, or the file `context.fileName` names in the project's `.gemini/settings.json` |

When `CLAUDE.md` or `GEMINI.md` imports `AGENTS.md` or links to it, `AGENTS.md` gets the only note. `init` creates the file when there is none, unless the new file would hide one the project has. Some agents read only the first instructions file they find, so in a project with only a `CLAUDE.md`, a new `AGENTS.md` would take its place for them. `init` then says which agent gets the skills and no note: a new session of it won't know to run the app through agentlane until you tell it. To give every agent the note, make `AGENTS.md` a link to the file the project has, and run `init` again. `init` prints the command with the project's own paths, which runs from any folder. In the project's folder it is:

```sh
ln -s CLAUDE.md AGENTS.md
```

The note stands between two `agentlane` comments. Running `init` again updates it where it is, and touches nothing outside them even when it takes a note out, so write your own text outside. When one of the two comments is missing, `init` refuses the file.

## Per agent

Each agent asks you once to trust what `init` wrote. `init` prints these notes after it runs.

### Claude Code

Claude Code asks once to approve the MCP server in `.mcp.json`. The hooks are in `.claude/settings.json`, with or without the plugin: the guard on `Bash` and `Monitor` commands, and the release on `SessionEnd`, with a 10-second budget.

### Codex

Codex reads `.codex/` only in a trusted project. It runs each hook only after you review and trust it with `/hooks`, and again whenever the hook changes, as it does when an upgrade's `init` rewrites it.

### Grok Build (Cursor)

Grok Build is Cursor's name since November 2026. Its app and its terminal program, `grok`, both read the `.cursor/` files `init` writes, whether you installed Grok Build or updated from Cursor. In the app, the project's hooks run without another step. `grok` runs a project's hooks and MCP servers only after you trust the folder: type `/hooks-trust`, or start it with `grok --trust`.

Grok Build also runs Claude Code's hooks from `.claude/settings.json`. Where a project is wired for both, the guards give the same answer.

The release at session end waits for the app or the terminal program to exit. Conversations in one app, and `grok` windows started with `--leader`, share an owner, so give each its own worktree. Closing a `--leader` window doesn't release its lane, because the leader process keeps running and owns it: have the agent run `npx agentlane release` when it finishes.

The older command-line program, `cursor-agent`, runs hooks unreliably. It also stops an MCP call after 60 seconds, a limit a project can't change, so a first call on a fresh iOS simulator can fail there. `cursor-agent update --channel grok` moves it to `grok`.

### GitHub Copilot

Copilot CLI loads the MCP server and the hooks once you trust the folder. It also runs Claude Code's hooks from `.claude/settings.json`.

### Gemini CLI

Gemini CLI warns when the project's hooks change, and asks before it activates a skill.

### Antigravity

Antigravity gets the guard hook only, because it has no session-end event. Its lanes are parked 30 minutes after their last call, and end 30 minutes after the sweep finds Antigravity gone. [The device guard and session hooks](guard.md#per-agent) says why its `Stop` event isn't used.

## The Claude Code plugin

In Claude Code, the skills and the MCP server can come from a plugin instead of the files `init` writes. The plugin brings the same skills, the MCP server as `plugin:agentlane:device`, its own copy of the guard and release hooks, and `agentlane` on the Bash tool's PATH. It starts the MCP server from the project's own `node_modules/.bin/agentlane`, so the tools and the CLI are always the same version.

Install agentlane in the project as above, then commit this to `.claude/settings.json`:

```json title=".claude/settings.json"
{
  "extraKnownMarketplaces": {
    "agentlane": { "source": { "source": "github", "repo": "north-star-hq/agentlane" } }
  },
  "enabledPlugins": { "agentlane@agentlane": true }
}
```

Start setup with `/agentlane:setup`. Wherever Claude Code loads the plugin (the project's settings, your user settings, or `--plugin-dir` in the session that runs `init`), `init` leaves the skills and the MCP server to the plugin and removes the copies of its skills an earlier `init` wrote.

`init` still writes the hooks into `.claude/settings.json`. Claude Code runs them there whether or not the plugin is installed on the machine, and gives the session-end hook its declared 10 seconds, where a plugin's session-end hook gets 1.5. Where the plugin's hooks run too, both guards give the same answer, and the session's lanes are released once. `agentlane doctor` warns when a project wires Claude Code's skills or MCP server twice, and when the project enables the plugin but Claude Code hasn't installed it on this machine.

The same plugin folder holds manifests for Codex (`.codex-plugin/plugin.json`), Grok Build and Cursor (`.cursor-plugin/plugin.json`) and Gemini CLI (`gemini-extension.json`). They bring the skills and the MCP server, with the same time limit on one call that `init` writes for Codex and Gemini CLI. The hooks still come from `init`, because hooks don't carry over between agents.

## Checking the wiring

```sh
npx agentlane init --check
npx agentlane doctor
```

`init --check` exits 0 when every file is as `init` would write it. `doctor` prints a `wiring` line per agent, and warns when the wiring is missing or stale, for example after an upgrade changed the stubs.
