export const TOOL = 'agentlane';
/** Where a project's install puts the toolkit, for what is written into the project's files. */
export const BIN = `node_modules/.bin/${TOOL}`;
/** What starts a printed command. src/started.ts sets it to one that runs where this process's output is read. */
export let CLI: string = BIN;
export const ENV_PREFIX = 'AGENTLANE';
export const POOL_NAME_PREFIX = `${TOOL}-pool-`;
export const EMULATOR_NAME_PREFIX = `${TOOL}-emu-`;
export const TEMPLATE_NAME_PREFIX = `${TOOL}-template-`;
export const CONFIG_FILE = `${TOOL}.json`;
export const SCHEMA_FILE = `${TOOL}.schema.json`;

export function printAs(command: string): void {
  CLI = command;
}

export function envName(suffix: string): string {
  return `${ENV_PREFIX}_${suffix}`;
}

const FORMER_TOOL = 'agent-env';

/** The names 0.2.x uses, read where 0.2.x still runs on the same Mac and in projects it set up. */
export const FORMER = {
  tool: FORMER_TOOL,
  cli: `node_modules/.bin/${FORMER_TOOL}`,
  envPrefix: 'AGENT_ENV',
  configFile: `${FORMER_TOOL}.json`,
  schemaFile: `${FORMER_TOOL}.schema.json`,
  poolNamePrefix: `${FORMER_TOOL}-pool-`,
  emulatorNamePrefix: `${FORMER_TOOL}-emu-`,
  lanesFolder: 'claims',
} as const;
