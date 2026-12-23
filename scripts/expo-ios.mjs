// Copies an Expo project for the build of its iOS app, and names the native code in a copy. expo-ios.sh runs it, in the
// project's folder:
//   expo-ios.mjs copy <folder>                       copies the project there
//   expo-ios.mjs clone <copy> <folder>               copies a copy there
//   expo-ios.mjs key <copy> <version of CocoaPods>   prints the key of the copy's native code
import { execFileSync, spawnSync } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';

/**
 * @typedef {{ type: string, id?: string, filePath?: string, contents?: string, hash?: string, reasons?: string[] }} Source
 * @typedef {{ hash?: string, sources?: Source[] }} Fingerprint
 */

const NATIVE = new RegExp(
  [
    String.raw`(?:^|/)(?:Podfile(?:\..+)?|expo-module\.config\.json|expo-target\.config\.\w+)$`,
    String.raw`\.(?:swift|mm?|h|hh|hpp|hxx|c|cc|cpp|cxx|s|metal|pch|def|modulemap|podspec|plist|entitlements|xcprivacy|xcconfig|storyboard|xib|strings|stringsdict|xcstrings|intentdefinition|a|dylib|tbd|mlmodel)$`,
    String.raw`[^/]\.(?:xcodeproj|xcworkspace|xcassets|xcframework|framework|bundle|lproj|xcdatamodeld?|mlpackage|docc)/`,
  ].join('|'),
  'i',
);
const NO_FINGERPRINT =
  'this version of Expo has no fingerprint of the native code, which up tells one build from another by. Upgrade to Expo 52 or later';

const SHOWN_LINES = 8;

class Problem extends Error {}

/** @type {(text: string) => unknown} */
const json = JSON.parse;

/** @param {string | Buffer} data */
const sha256 = data => createHash('sha256').update(data).digest('hex');

/** @param {string} dir @param {string} [folder] @returns {string[]} */
function walk(dir, folder = '') {
  return fs.readdirSync(path.join(dir, folder), { withFileTypes: true }).flatMap(entry => {
    const at = path.posix.join(folder, entry.name);
    if (!entry.isDirectory()) return [at];
    return ['node_modules', '.git', '.expo'].includes(entry.name) ? [] : walk(dir, at);
  });
}

/** What git lists in `dir`; nothing where it can't. @param {string} dir */
function gitFiles(dir) {
  const listed = spawnSync('git', ['-C', dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  return listed.status === 0 ? [...new Set(listed.stdout.split('\0'))].filter(name => name !== '') : [];
}

/**
 * The files in `dir` that git doesn't ignore, a submodule's too and another worktree's not, with the env files and native
 * files beside them that it does ignore.
 * @param {string} dir
 * @returns {string[]}
 */
function ownFiles(dir) {
  /** @type {Set<string>} */
  const files = new Set();
  const folders = new Set(['']);
  for (const name of gitFiles(dir)) {
    if (name.endsWith('/') || /(?:^|\/)node_modules\//.test(name)) continue;
    const stat = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    if (stat?.isDirectory()) for (const inner of ownFiles(path.join(dir, name))) files.add(`${name}/${inner}`);
    else if (stat) {
      files.add(name);
      folders.add(path.posix.dirname(name).replace(/^\.$/, ''));
    }
  }
  for (const folder of folders) {
    for (const entry of fs.readdirSync(path.join(dir, folder), { withFileTypes: true })) {
      const at = path.posix.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (NATIVE.test(`${at}/`)) for (const inner of walk(dir, at)) files.add(inner);
      } else if (entry.name.startsWith('.env') || NATIVE.test(at)) files.add(at);
    }
  }
  return [...files];
}

/** @param {string} to */
function copy(to) {
  const files = ownFiles('.').filter(file => !/^(?:android|\.expo)\//.test(file));
  if (files.length === 0)
    throw new Problem(`git lists no files in ${process.cwd()}, and up builds from a copy of the files it lists`);
  if (files.some(file => file.startsWith('ios/')))
    throw new Problem(
      'the project has an ios folder of its own now, and up builds only an app that Expo generates. Run up again: it says what to do',
    );
  for (const file of files) {
    const copied = path.join(to, file);
    fs.mkdirSync(path.dirname(copied), { recursive: true });
    if (fs.lstatSync(file).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(file), copied);
    else fs.copyFileSync(file, copied, fs.constants.COPYFILE_FICLONE);
  }
}

/** @param {string} dir @param {string[]} files */
function digests(dir, files) {
  return files.sort().map(file => {
    const at = path.join(dir, file);
    const readable = fs.statSync(at, { throwIfNoEntry: false })?.isFile();
    return [file, sha256(readable ? fs.readFileSync(at) : fs.readlinkSync(at))];
  });
}

/** Finds a module's file as `from` would load it. @param {string} from @param {string[]} names */
function resolve(from, names) {
  const require = createRequire(path.join(from, 'package.json'));
  for (const name of names) {
    try {
      return require.resolve(name);
    } catch {
      continue;
    }
  }
  return null;
}

/** @param {string} dir @returns {Record<string, unknown>} */
function manifestOf(dir) {
  try {
    return /** @type {Record<string, unknown>} */ (json(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')));
  } catch {
    return {};
  }
}

/** The packages that `app` needs, itself or through one of them, that aren't installed copies. @param {string} app */
function workspacePackages(app) {
  /** @type {Map<string, string>} */
  const found = new Map();
  /** @param {string} dir */
  const visit = dir => {
    const manifest = manifestOf(dir);
    const names = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap(list =>
      Object.keys(manifest[list] ?? {}),
    );
    for (const name of names) {
      let above = dir;
      while (!fs.existsSync(path.join(above, 'node_modules', name)) && path.dirname(above) !== above) above = path.dirname(above);
      const installed = path.join(above, 'node_modules', name);
      if (!fs.existsSync(installed)) continue;
      const real = fs.realpathSync(installed);
      if (real.includes('/node_modules/') || found.has(real)) continue;
      found.set(real, name);
      visit(real);
    }
  };
  visit(app);
  return [...found].map(([dir, name]) => ({ dir, name }));
}

/**
 * The folders of the config plugins that are the project's own code: of each its package, or the folder its file is in
 * when that package holds the whole app.
 * @param {string} app
 * @param {Source[]} sources
 * @param {Source | undefined} config
 */
function pluginFolders(app, sources, config) {
  const { plugins = [] } = /** @type {{ plugins?: (string | null | [string, ...unknown[]])[] }} */ (
    json(config?.contents ?? '{}')
  );
  const named = plugins
    .map(plugin => (Array.isArray(plugin) ? plugin[0] : plugin))
    .flatMap(name => (typeof name === 'string' && /^[./]/.test(name) ? [path.resolve(app, name)] : []));
  /** @type {Set<string>} */
  const folders = new Set();
  for (const { filePath, reasons } of sources) {
    if (filePath === undefined || !reasons?.includes('expoConfigPlugins') || filePath.includes('node_modules/')) continue;
    const file = path.resolve(app, filePath);
    const isNamed = named.some(name => file === name || file.startsWith(`${name}.`) || file.startsWith(`${name}/`));
    if (!isNamed && !fs.readFileSync(file, 'utf8').includes('config-plugins')) continue;
    let folder = path.dirname(file);
    while (!fs.existsSync(path.join(folder, 'package.json')) && path.dirname(folder) !== folder) folder = path.dirname(folder);
    if (`${app}/`.startsWith(`${folder}/`)) folder = path.dirname(file);
    if (folder !== app) folders.add(folder);
  }
  return [...folders].sort();
}

/**
 * Says why Expo's fingerprint left the app config out, as it does without a word when it can't read it.
 * @param {string} app
 */
function unreadConfig(app) {
  const cli = resolve(app, ['expo/bin/cli']) ?? '';
  const read = (/** @type {string} */ dir) =>
    spawnSync(process.execPath, [cli, 'config', '--json'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
  const project = process.cwd();
  const inCopy = read(app);
  console.error(inCopy.stderr.trim().split('\n').slice(0, SHOWN_LINES).join('\n'));
  return new Problem(
    inCopy.status !== 0 && read(project).status === 0
      ? `up builds from a copy of ${project}, and the app config reads something that isn't in the copy, which the error above names: a file outside that folder, or one git ignores. Keep what the app config reads in that folder, where git sees it, or write agentlane.json with the project's own build in its build hook`
      : `Expo can't read the app config in ${project}, as the error above says`,
  );
}

/** @param {string} app @returns {Fingerprint} */
function fingerprint(app) {
  const expo = path.dirname(resolve(app, ['expo/package.json']) ?? app);
  const command = resolve(app, ['expo/bin/fingerprint']) ?? resolve(expo, ['@expo/fingerprint/bin/cli.js']);
  if (command === null) throw new Problem(NO_FINGERPRINT);
  const printed = execFileSync(process.execPath, [command, 'fingerprint:generate', '--platform', 'ios'], {
    cwd: app,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const read = /** @type {Fingerprint} */ (json(printed));
  if (!read.hash) throw new Problem("Expo's fingerprint gave no hash");
  return read;
}

/** The files of a package of the project outside its app. @param {string} dir */
function packageFiles(dir) {
  const files = ownFiles(dir);
  return files.length > 0 ? files : walk(dir);
}

/** @param {string} app @param {string} cocoapods */
function key(app, cocoapods) {
  const { hash, sources } = fingerprint(app);
  const config = sources?.find(source => source.id === 'expoConfig');
  if (sources && !config) throw unreadConfig(app);
  const inCopy = (/** @type {string} */ dir) => dir.startsWith(`${app}/`);
  const parts = [
    sources?.map(source => [source.type, source.filePath ?? source.id, source.contents?.replaceAll(app, '') ?? source.hash]) ??
      hash,
    digests(
      app,
      walk(app).filter(file => NATIVE.test(file)),
    ),
    workspacePackages(app).map(({ dir, name }) => [
      name,
      digests(
        dir,
        packageFiles(dir).filter(file => NATIVE.test(file)),
      ),
    ]),
    pluginFolders(app, sources ?? [], config).map(dir => [
      path.relative(app, dir),
      digests(dir, inCopy(dir) ? walk(dir) : packageFiles(dir)),
    ]),
    cocoapods,
    ['expo-ios.sh', 'expo-ios.mjs'].map(file => sha256(fs.readFileSync(new URL(file, import.meta.url)))),
  ];
  return sha256(JSON.stringify(parts)).slice(0, 32);
}

const [command, folder = '', given = ''] = process.argv.slice(2);
try {
  if (command === 'copy') copy(folder);
  else if (command === 'clone')
    fs.cpSync(folder, given, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  else console.log(key(fs.realpathSync(folder), given));
} catch (error) {
  if (!(error instanceof Problem)) throw error;
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
