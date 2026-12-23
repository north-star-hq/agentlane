import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { backupProject, keepNewestBackups } from '../disk-limits.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { findConfigFile, loadProjectConfig } from '../project/config.ts';
import type { Agent } from '../registry/owner.ts';
import { agentNamed, AGENTS } from '../registry/owner.ts';
import { stateDir } from '../registry/paths.ts';
import { UsageError } from '../registry/refusal.ts';
import { resolveFolder } from '../registry-cli.ts';
import { commandUsage, groupUsage, type UsageGroup } from '../usage.ts';
import type { PluginSource } from './claude-plugin.ts';
import { describePluginSource } from './claude-plugin.ts';
import type { Terminal } from './detect.ts';
import { describeDetections, detectAgents, runsUnattended } from './detect.ts';
import type { FilePlan, InitPlan } from './init.ts';
import { applyInit, planInit } from './init.ts';
import type { InitScreen, InstallStep } from './init-screen.ts';
import { terminalScreen } from './init-screen.ts';
import type { InstallResult, Installer } from './package.ts';
import {
  addCommand,
  installedVersion,
  listedRange,
  nearestPackage,
  PACKAGE_SPEC_ENV,
  packageManagerOf,
  shellLine,
  toolVersion,
} from './package.ts';
import { setupStatus } from './setup-status.ts';
import { fetchCommand, listSkills, SETUP_SKILL, SKILLS_DIR } from './skills.ts';

export const AGENT_COMMANDS = ['init', 'skills'] as const;
export const INIT_BACKUPS_KEPT = 5;
type AgentCommand = (typeof AGENT_COMMANDS)[number];

export const AGENT_HELP: UsageGroup<AgentCommand> = {
  title: 'Agents:',
  entries: {
    init: `  init [--agents <list> | --all] [--dir <folder>] [--check]
                       Write each agent's own project files from one source: the toolkit's skills in
                       .agents/skills (mirrored into .claude/skills for Claude Code), the MCP server,
                       the device guard and session-end hooks, and a short note on running the app in
                       the instructions file the agent reads (AGENTS.md, CLAUDE.md or GEMINI.md).
                       Agents: ${AGENTS.join(', ')}.
                       cursor is Grok Build, called Cursor until November 2026; grok names it too.
                       Without --agents or --all, init wires the agents whose files the project has
                       (CLAUDE.md, .codex/, .cursor/, ...) or whose session runs it. A person in a
                       terminal is asked to confirm or change them; an agent or a CI job never is.
                       It ends by naming what is left to set up and the command that says how.
                       Where the project's package.json doesn't list ${TOOL}, init adds it as a dev
                       dependency at its own version with the project's package manager, creating a
                       private package.json when there is none, because the hooks and the MCP server
                       run ${CLI}.
                       Where Claude Code loads the ${TOOL} plugin (the project's or your settings,
                       or the session running init), the plugin brings Claude Code's skills and MCP
                       server, and init removes the copies of its skills an earlier init wrote. The
                       hooks always go in each agent's project settings, plugin or not.
                       A second run changes nothing; a changed file is backed up first, and a file
                       init can't parse is refused, with nothing written. --check writes and
                       installs nothing, and exits 1 when a file would change. The folder defaults
                       to the one with ${TOOL}.json, else the worktree.
`,
    skills: `  skills list          The toolkit's skills, each with what it is for.
  skills get <name>    Print a skill's content for this installed version; the skill files in a
                       project only point here.
`,
  },
};

export const AGENT_USAGE = groupUsage(AGENT_HELP);

export interface AgentCliDeps {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  install: Installer;
  terminal?: Terminal | null;
  skillsDir?: string;
  now?: () => number;
}

function throughPlugin(source: PluginSource): string {
  const done = `${describePluginSource(source)}, which brings the skills and the MCP server, so init wrote neither for Claude Code: it mirrored only the project's own skills and kept Claude Code from loading the .mcp.json server a second time. It wrote the hooks into .claude/settings.json, where Claude Code runs them whether or not the plugin loads and gives the session-end hook its full timeout. Where the plugin's hooks run too, both guards give the same answer and the session's lanes are released once`;
  if (source.kind === 'project') return done;
  const others = `Claude Code without the plugin gets none of them from this project's files; to wire it the same for everyone, enable the plugin in the project's .claude/settings.json`;
  return source.kind === 'session'
    ? `${done}. ${others}, or run ${CLI} init again outside a session that loads the plugin`
    : `${done}. ${others}`;
}

const NEXT: Record<Agent, (plugin: PluginSource | null) => string> = {
  claude: plugin => (plugin ? throughPlugin(plugin) : 'Claude Code asks once to approve the MCP server in .mcp.json'),
  codex: () =>
    'Codex reads .codex/ only in a trusted project, and runs each hook only after you review and trust it with /hooks, again whenever it changes',
  cursor: () =>
    "Grok Build, called Cursor until November 2026, reads the .cursor/ files in its app and in its terminal program, grok, which runs a project's hooks and MCP server only after you trust the folder with /hooks-trust. The older cursor-agent CLI runs hooks unreliably. Release at session end waits for the app or the terminal program to exit",
  copilot: () =>
    "Copilot CLI loads the MCP server and the hooks once you trust the folder; it also runs Claude Code's hooks from .claude/settings.json",
  gemini: () => 'Gemini CLI warns when the project’s hooks change, and asks before it activates a skill',
  antigravity: () =>
    'Antigravity has no session-end hook, so its lanes are freed once Antigravity exits and the next claim reaps them',
};

function parseAgents(raw: string, all: boolean): Agent[] {
  if (all) throw new UsageError('--agents and --all both name the agents', 'pass one of them');
  const names = raw
    .split(',')
    .map(name => name.trim())
    .filter(name => name !== '');
  const unknown = names.filter(name => agentNamed(name) === null);
  if (unknown.length > 0 || names.length === 0)
    throw new UsageError(`'${unknown.join(',') || raw}' is not an agent`, `pass --agents with any of ${AGENTS.join(',')}`);
  const chosen = names.map(agentNamed);
  return AGENTS.filter(agent => chosen.includes(agent));
}

async function agentsToWire(
  values: { agents?: string; all: boolean },
  root: string,
  deps: AgentCliDeps,
  screen: InitScreen | null,
): Promise<Agent[] | null> {
  if (values.agents !== undefined || values.all) {
    const agents = values.agents !== undefined ? parseAgents(values.agents, values.all) : [...AGENTS];
    screen?.wiring(agents);
    return agents;
  }
  const detected = detectAgents(root, deps.env);
  const choose = `pass --agents with the ones you use (${AGENTS.join(',')}), or --all`;
  if (screen) return screen.chooseAgents(detected);
  if (detected.length === 0)
    throw new UsageError(
      `found no agent's files in ${root} and no agent's variable in this shell, so init doesn't know which agents to wire`,
      choose,
    );
  deps.stdout(`${TOOL} init: found these agents (pass --agents to pick others):\n${describeDetections(detected)}`);
  return detected.map(d => d.agent);
}

interface PackageOutcome {
  notes: string[];
  added: string | null;
  failed: { command: string; dir: string; problem: string } | null;
}

function folderIgnoredByGit(dir: string, name: string): boolean {
  return spawnSync('git', ['-C', dir, 'check-ignore', '-q', `${name}/`]).status === 0;
}

async function provideToolkit(
  root: string,
  env: NodeJS.ProcessEnv,
  installer: Installer,
  present: (step: InstallStep) => Promise<InstallResult>,
): Promise<PackageOutcome> {
  const top = resolveFolder(root).worktree;
  const own = toolVersion();
  const override = env[PACKAGE_SPEC_ENV];
  const spec = override !== undefined && override !== '' ? override : `${TOOL}@${own}`;
  const notes: string[] = [];
  const found = nearestPackage(root, top);
  const dir = found ?? root;
  const manifest = path.relative(root, path.join(dir, 'package.json'));
  const choice = packageManagerOf(dir, top, env);
  const command = addCommand(choice, dir, spec);
  if (found !== null) {
    const range = listedRange(dir);
    if (range !== null) {
      const installed = installedVersion(dir);
      if (installed === null)
        notes.push(
          `${manifest} lists ${TOOL} ${range}, but it isn't installed: run ${choice.manager} install there, so ${CLI} exists.`,
        );
      else if (installed !== own)
        notes.push(
          `${manifest} lists ${TOOL} ${range}, with ${installed} installed; init left it as it is. This init is ${own}: ${shellLine(addCommand(choice, dir, `${TOOL}@${own}`))} moves the project to it.`,
        );
      return { notes, added: null, failed: null };
    }
  } else {
    fs.writeFileSync(path.join(dir, 'package.json'), '{\n  "private": true\n}\n');
    notes.push(`Created ${manifest}, private, to hold ${TOOL} as a dev dependency.`);
    if (!folderIgnoredByGit(dir, 'node_modules')) notes.push('node_modules/ is not in .gitignore: add it before you commit.');
  }
  const result = await present({
    title: `Adding ${spec} with ${choice.manager}`,
    done: `Added ${spec} to ${manifest} with ${choice.manager}`,
    run: onOutput => installer(command, dir, onOutput),
  });
  if (!result.ok) return { notes, added: null, failed: { command: shellLine(command), dir, problem: result.problem } };
  const added = `Added ${spec} to ${manifest} as a dev dependency with ${choice.manager}, because ${choice.source}: ${shellLine(command)}`;
  return { notes, added, failed: null };
}

function projectRoot(cwd: string, dir: string | undefined): string {
  if (dir !== undefined) {
    const folder = path.resolve(cwd, dir);
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory())
      throw new UsageError(`${folder} is not a folder`, 'pass --dir with the project folder');
    return fs.realpathSync(folder);
  }
  const config = findConfigFile(cwd);
  return config ? path.dirname(config) : resolveFolder(cwd).worktree;
}

function role(file: FilePlan): string {
  const parts = new Map<string, Set<string>>();
  for (const edit of file.edits) {
    const who = edit.agent ?? 'every agent';
    parts.set(edit.part, (parts.get(edit.part) ?? new Set()).add(who));
  }
  return [...parts].map(([part, who]) => `${part} (${[...who].join(', ')})`).join('; ');
}

const VERB: Record<FilePlan['status'], [string, string]> = {
  create: ['created', 'would create'],
  update: ['updated', 'would update'],
  remove: ['removed', 'would remove'],
  unchanged: ['unchanged', 'unchanged'],
  refused: ['REFUSED', 'REFUSED'],
};

function report(plan: InitPlan, check: boolean): string {
  const width = Math.max(...plan.files.map(f => f.file.length));
  const lines = [`${TOOL} init in ${plan.root} for ${plan.agents.join(', ')}:`];
  for (const file of plan.files)
    lines.push(`  ${VERB[file.status][check ? 1 : 0].padEnd(12)} ${file.file.padEnd(width)}  ${role(file)}`);
  return `${lines.join('\n')}\n`;
}

/** What is left to set up in a project, for init's last line; empty when nothing is. */
function leftToSetUp(root: string, env: NodeJS.ProcessEnv): string[] {
  const file = findConfigFile(root);
  if (file === null) return [CONFIG_FILE];
  try {
    const parts = setupStatus(loadProjectConfig(file), stateDir(env));
    return parts.filter(part => part.status === 'open').map(part => part.name);
  } catch {
    return [];
  }
}

async function init(args: string[], deps: AgentCliDeps): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      agents: { type: 'string' },
      all: { type: 'boolean', default: false },
      dir: { type: 'string' },
      check: { type: 'boolean', default: false },
    },
  });
  const root = projectRoot(deps.cwd, values.dir);
  const screen = deps.terminal && !runsUnattended(deps.env) ? terminalScreen(deps.terminal) : null;
  const agents = await agentsToWire(values, root, deps, screen);
  if (agents === null) {
    screen?.stop('No agents chosen, so init wrote nothing.');
    return 2;
  }
  const plan = planInit(root, agents, listSkills(deps.skillsDir ?? SKILLS_DIR), deps.env);
  if (screen) screen.files(plan, values.check);
  else deps.stdout(report(plan, values.check));
  const refusals = plan.files.filter(f => f.status === 'refused');
  if (refusals.length > 0) {
    if (screen) screen.refused(refusals);
    else {
      for (const file of refusals) deps.stderr(`${TOOL} init: ${file.reason ?? file.file}\n`);
      deps.stderr(
        `${TOOL} init: wrote nothing; fix ${refusals.length === 1 ? 'that file' : 'those files'} and run ${CLI} init again\n`,
      );
    }
    return 1;
  }
  const changes = plan.files.filter(f => f.status === 'create' || f.status === 'update' || f.status === 'remove');
  if (values.check) {
    if (screen) screen.checked(changes.length);
    else if (changes.length > 0) deps.stderr(`${TOOL} init --check: ${String(changes.length)} file(s) would change\n`);
    return changes.length > 0 ? 1 : 0;
  }
  const stamp = new Date((deps.now ?? Date.now)()).toISOString().replace(/[:.]/g, '-');
  const backupsDir = path.join(stateDir(deps.env), 'init-backups');
  const project = backupProject(root);
  const backup = `${stamp}-${project}`;
  const { backups } = applyInit(plan, path.join(backupsDir, backup));
  keepNewestBackups(backupsDir, project, INIT_BACKUPS_KEPT, backup);
  const toolkit = await provideToolkit(
    root,
    deps.env,
    deps.install,
    screen ? step => screen.install(step) : step => step.run(deps.stderr),
  );
  const notes = [...plan.left, ...toolkit.notes];
  const toSetUp = leftToSetUp(root, deps.env);
  if (screen) {
    screen.end({
      notes,
      backups: backups ?? null,
      changed: changes.length > 0,
      next: agents.map(agent => ({ agent, text: NEXT[agent](plan.claudePlugin) })),
      toSetUp,
      failed: toolkit.failed,
    });
    return toolkit.failed === null ? 0 : 1;
  }
  const out: string[] = [...notes];
  if (toolkit.added) out.push(toolkit.added);
  if (backups) out.push(`Backed up the files it changed in ${backups}.`);
  if (changes.length > 0)
    out.push(
      'Commit the files above: each agent reads them from the repository, and they hold no path or secret of this machine.',
    );
  else out.push('Nothing to change.');
  out.push('Next:');
  for (const agent of agents) out.push(`  ${agent}: ${NEXT[agent](plan.claudePlugin)}.`);
  if (toSetUp.length > 0)
    out.push(
      `Then set the project up. Still to do: ${toSetUp.join(', ')}. Run \`${fetchCommand(SETUP_SKILL)}\` in ${root} and follow what it prints.`,
    );
  deps.stdout(`${out.join('\n')}\n`);
  if (toolkit.failed === null) return 0;
  const { command, dir, problem } = toolkit.failed;
  deps.stderr(
    `${TOOL} init: wrote the files above, but ${command} failed (${problem}), so ${CLI} is missing and the hooks and the MCP server can't start\nto fix: run ${command} in ${dir}\n`,
  );
  return 1;
}

function summary(description: string): string {
  const end = description.search(/\. |\s-\s/);
  return end === -1 ? description : description.slice(0, end);
}

function skills(args: string[], deps: AgentCliDeps): number {
  const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
  const [verb, name, ...extra] = positionals;
  const all = listSkills(deps.skillsDir ?? SKILLS_DIR);
  if (verb === 'list' && name === undefined) {
    const width = Math.max(...all.map(s => s.name.length));
    for (const skill of all) deps.stdout(`${skill.name.padEnd(width)}  ${summary(skill.description)}\n`);
    return 0;
  }
  if (verb === 'get' && name !== undefined && extra.length === 0) {
    const skill = all.find(s => s.name === name);
    if (!skill) throw new UsageError(`there is no skill '${name}'`, `pass one of: ${all.map(s => s.name).join(', ')}`);
    deps.stdout(skill.body);
    return 0;
  }
  throw new UsageError(
    `'skills ${positionals.join(' ')}' is not a skills command`,
    `${CLI} skills list, or ${CLI} skills get <name>`,
  );
}

export async function runAgentCommand(command: string, args: string[], deps: AgentCliDeps): Promise<number> {
  try {
    switch (command) {
      case 'init':
        return await init(args, deps);
      case 'skills':
        return skills(args, deps);
    }
    deps.stderr(`${TOOL}: '${command}' is not an agent command\n\n${AGENT_USAGE}`);
    return 2;
  } catch (error) {
    if (error instanceof UsageError) {
      deps.stderr(`${TOOL} ${command}: ${error.message}\n`);
      return 2;
    }
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')) {
      deps.stderr(`${TOOL} ${command}: ${error.message}\n\n${commandUsage(AGENT_HELP, command as AgentCommand)}`);
      return 2;
    }
    throw error;
  }
}
