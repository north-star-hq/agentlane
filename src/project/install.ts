import path from 'node:path';
import { shellQuote } from '../registry/format.ts';
import { unknownInScript, type Package } from './commands.ts';

/** A package of the project by its folder from the top of the worktree, '' for the top itself. */
export interface PlacedPackage extends Package {
  folder: string;
}

/** npm's install that follows the lockfile and leaves it as it is, and unlike `npm ci` deletes no node_modules. */
export const NPM_KEEPING_LOCK = 'npm install --no-save';

const GUARD = '[ -d node_modules ]';
const PLUG_AND_PLAY = ' || [ -f .pnp.cjs ]';
const HOOK =
  /^(?:cd ('(?:[^']|'\\'')+'|\S+) && \{ )?\[ -d node_modules \](?: \|\| \[ -f \.pnp\.cjs \])? \|\| (.+) \|\| \{ rm -rf node_modules(?: \.pnp\.cjs)?; exit 1; \}(?:; \})?$/;

/** The setup hook `up` writes for a project: it installs in `folder`, from the config's, when there's no node_modules. */
export function installHook(command: string, folder: string, plugAndPlay: boolean): string {
  const undo = `{ rm -rf node_modules${plugAndPlay ? ' .pnp.cjs' : ''}; exit 1; }`;
  const guarded = `${GUARD}${plugAndPlay ? PLUG_AND_PLAY : ''} || ${command} || ${undo}`;
  return folder === '' ? guarded : `cd ${shellQuote(folder)} && { ${guarded}; }`;
}

export interface InstallHook {
  /** The folder it installs in, '' for the config's own. */
  folder: string;
  /** Runs its install over what is installed there and takes nothing away first, as `npm ci` would. */
  over: string;
}

/** What `installHook`'s hook does; null for a hook somebody else wrote. */
export function readInstallHook(hook: string | undefined): InstallHook | null {
  const [whole, quoted = '', command = ''] = HOOK.exec(hook ?? '') ?? [];
  if (whole === undefined) return null;
  const folder = quoted.startsWith("'") ? quoted.slice(1, -1).replaceAll(`'\\''`, "'") : quoted;
  const over = command.replace(/^npm ci /, `${NPM_KEEPING_LOCK} `);
  return { folder, over: folder === '' ? over : `cd ${quoted} && ${over}` };
}

/** The scripts of a project's own that npm, pnpm, Yarn or Bun runs by itself on an install, each with its pre and post script. */
const RUN_BY_INSTALLS = ['install', 'prepublish', 'prepare', 'dependencies', 'pnpm:devPreinstall'];
const OTHER_MANIFEST = /(?:^|\/)package\.(?:yaml|json5)$/;

/**
 * What an install in the repository may run that `up` doesn't know to be harmless, as a clause; null when it knows it all.
 * It counts every package here, since which ones an install takes in is for each package manager to say.
 */
export function unknownInInstalls(packages: readonly PlacedPackage[], files: readonly string[]): string | null {
  const unread = files.some(file => path.posix.basename(file) === 'pnpm-workspace.yaml')
    ? files.find(file => OTHER_MANIFEST.test(file))
    : undefined;
  if (unread !== undefined) return `installing the packages may run scripts in ${unread}, which up can't read`;
  for (const pkg of [...packages].sort((a, b) => a.folder.length - b.folder.length)) {
    for (const name of RUN_BY_INSTALLS) {
      const ran = unknownInScript(name, pkg);
      if (ran !== null)
        return `installing the packages may run ${ran} in ${path.posix.join(pkg.folder, 'package.json')}, and up can't tell what that changes`;
    }
  }
  return null;
}
