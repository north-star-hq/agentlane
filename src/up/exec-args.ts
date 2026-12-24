import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';

export const EXEC_OPTIONS = {
  on: { type: 'string', multiple: true },
  platform: { type: 'string' },
  'no-app': { type: 'boolean', default: false },
  devices: { type: 'string' },
} satisfies ParseArgsOptionsConfig;

/** exec's options that take the next argument as their value, as `--name`; `--name=value` is one argument. */
export const EXEC_VALUE_OPTIONS: ReadonlySet<string> = new Set(
  Object.entries(EXEC_OPTIONS).flatMap(([name, option]) => (option.type === 'string' ? [`--${name}`] : [])),
);

export interface ExecArgs {
  /** The arguments exec reads as its own options. */
  own: string[];
  command: string[];
}

/**
 * Splits exec's arguments into its own options and the command it runs. The command starts after `--`, or at the
 * first argument that is neither an option nor an option's value, so `exec ls --help` runs `ls --help`.
 */
export function splitExecArgs(args: readonly string[]): ExecArgs {
  const { tokens } = parseArgs({ args: [...args], options: EXEC_OPTIONS, strict: false, allowPositionals: true, tokens: true });
  const start = tokens.find(token => token.kind !== 'option');
  if (start === undefined) return { own: [...args], command: [] };
  return {
    own: args.slice(0, start.index),
    command: args.slice(start.kind === 'option-terminator' ? start.index + 1 : start.index),
  };
}
