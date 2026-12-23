import path from 'node:path';
import type { PackageManager } from '../agents/package.ts';
import { shellQuote } from '../registry/format.ts';
import { unknownInScript, type Manifest, type Package } from './commands.ts';

/** A package of the project by its folder from the top of the worktree, '' for the top itself. */
export interface PlacedPackage extends Package {
  folder: string;
}

const GUARD = '[ -d node_modules ]';
const PLUG_AND_PLAY = ' || [ -f .pnp.cjs ]';
const UNDO = '{ rm -rf node_modules; exit 1; }';
const HOOK =
  /^(?:cd ('(?:[^']|'\\'')+'|\S+) && \{ )?\[ -d node_modules \](?: \|\| \[ -f \.pnp\.cjs \])? \|\| .+ \|\| \{ rm -rf node_modules; exit 1; \}(?:; \})?$/;

/** The setup hook `up` writes for a project: it installs in `folder`, from the config's, when there's no node_modules. */
export function installHook(command: string, folder: string, plugAndPlay: boolean): string {
  const guarded = `${GUARD}${plugAndPlay ? PLUG_AND_PLAY : ''} || ${command} || ${UNDO}`;
  return folder === '' ? guarded : `cd ${shellQuote(folder)} && { ${guarded}; }`;
}

/** The folder `installHook`'s hook installs in, '' for the config's own; null for a hook somebody else wrote. */
export function installHookFolder(hook: string | undefined): string | null {
  const read = HOOK.exec(hook ?? '');
  if (!read) return null;
  const folder = read[1] ?? '';
  return folder.startsWith("'") ? folder.slice(1, -1).replaceAll(`'\\''`, "'") : folder;
}

function workspaceGlobs(root: PlacedPackage): string[] {
  const listed = root.manifest.workspaces as unknown[] | { packages?: unknown[] } | null | undefined;
  const own = Array.isArray(listed) ? listed : (listed?.packages ?? []);
  const pnpm = [...root.read('pnpm-workspace.yaml').matchAll(/^\s*-\s*["']?([^"'#\n]+?)["']?\s*(?:#.*)?$/gm)].map(m => m[1]);
  return [...own, ...pnpm].filter(glob => typeof glob === 'string');
}

function matcher(glob: string): RegExp {
  const plain = glob.replace(/^\.\//, '').replace(/\/$/, '');
  const source = plain
    .split(/(\*\*|\*)/)
    .map(part => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')));
  return new RegExp(`^${source.join('')}$`);
}

function localFolders(pkg: PlacedPackage): string[] {
  return ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap(field => {
    const listed = pkg.manifest[field] as Manifest | null | undefined;
    return Object.values(listed ?? {}).flatMap(spec => {
      const at = typeof spec === 'string' ? /^(?:file|link|portal):(.+)$/.exec(spec)?.[1] : undefined;
      return at === undefined ? [] : [path.posix.normalize(path.posix.join(pkg.folder, at)).replace(/^\.$/, '')];
    });
  });
}

/** The packages of the project whose own install scripts an install in `root` runs: its own, its workspaces' and those it takes from a folder. */
function installedIn(root: PlacedPackage, packages: readonly PlacedPackage[]): PlacedPackage[] {
  const globs = workspaceGlobs(root).map(matcher);
  const found = new Set([root]);
  for (const pkg of packages) {
    if (globs.some(glob => glob.test(path.posix.relative(root.folder, pkg.folder)))) found.add(pkg);
  }
  for (const pkg of found) {
    for (const folder of localFolders(pkg)) {
      const local = packages.find(p => p.folder === folder);
      if (local) found.add(local);
    }
  }
  return [...found];
}

/** The first command of the project's own that an install in `root` would run and `up` doesn't know to be harmless. */
export function unknownInInstall(
  root: PlacedPackage,
  packages: readonly PlacedPackage[],
  { manager, classicYarn }: { manager: PackageManager; classicYarn: boolean },
): { file: string; ran: string } | null {
  const names = [
    'install',
    'prepare',
    'dependencies',
    'pnpm:devPreinstall',
    ...(manager === 'yarn' && classicYarn ? ['prepublish'] : []),
  ];
  for (const pkg of installedIn(root, packages)) {
    for (const name of names) {
      const ran = unknownInScript(name, pkg);
      if (ran !== null) return { file: path.posix.join(pkg.folder, 'package.json'), ran };
    }
  }
  return null;
}
