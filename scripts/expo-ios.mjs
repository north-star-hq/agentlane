// Copies an Expo project for the build of its iOS app, and names the native code in a copy. expo-ios.sh runs it, in the
// project's folder:
//   expo-ios.mjs copy <folder>            copies the project there
//   expo-ios.mjs clone <copy> <folder>    copies a copy there
//   expo-ios.mjs key <copy> <tools> <lane folder>
//                                         prints the key of the copy's native code, which <tools> will build, and says in
//                                         the lane's folder when no other lane can have that build, and why
//   expo-ios.mjs steady <copy>            fails when the app config changes by itself, and names the settings that do
//   expo-ios.mjs same <copy> <tools>      fails when what the copy's key was taken from is no longer there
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
 * @typedef {[name: string, value: unknown][]} Parts
 */

const NATIVE = new RegExp(
  [
    String.raw`(?:^|/)(?:Podfile(?:\..+)?|expo-module\.config\.json|expo-target\.config\.\w+)$`,
    String.raw`\.(?:swift|mm?|h|hh|hpp|hxx|c|cc|cpp|cxx|s|metal|pch|def|modulemap|podspec|plist|entitlements|xcprivacy|xcconfig|storyboard|xib|strings|stringsdict|xcstrings|intentdefinition|a|dylib|tbd|mlmodel)$`,
    String.raw`[^/]\.(?:xcodeproj|xcworkspace|xcassets|xcframework|framework|bundle|lproj|xcdatamodeld?|mlpackage|docc)/`,
  ].join('|'),
  'i',
);
const CODE = /\.[cm]?[jt]sx?$/;
const CODE_ENDINGS = ['', '.js', '.ts', '.cjs', '.mjs', '.cts', '.mts', '.tsx', '.jsx', '/index.js', '/index.ts'];
const LOADS = /\b(?:from|import|require\s*\(|import\s*\()\s*['"]([^'"]+)['"]/g;
const MAKES_PLUGIN = /config-plugins|\bmods\b/;
const READS_ENV_FILE = /dotenv|(?<!\w)\.env\b/i;
/** Variables that tell one call or one simulator from another, and say nothing about the app. */
const OF_THE_CALL = /^(?:_|PWD|OLDPWD|SHLVL|INIT_CWD|npm_.*|AGENTLANE_(?:BRINGING_UP|DEVICE|EXPO_IOS.*))$/;
const ENV_LINE = /^(?:export\s+)?([\w.-]+)\s*[=:]/;
/** Expo puts these in the app's JavaScript, which the native build leaves to Metro. */
const IN_JAVASCRIPT = 'EXPO_PUBLIC_';

const NO_FINGERPRINT =
  'this version of Expo has no fingerprint of the native code, which up tells one build from another by. Upgrade to Expo 52 or later';

const SHOWN_LINES = 8;

class Problem extends Error {}

/** @type {(text: string) => unknown} */
const json = JSON.parse;

/** @param {string | Buffer} data */
const sha256 = data => createHash('sha256').update(data).digest('hex');

/** @param {string} dir */
const namesIn = dir => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

/** @param {string} file */
const isFile = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;

/** @param {string} file */
const textOf = file => fs.readFileSync(file, 'utf8');

/** The file of code that a module is in, which may be named without its ending. @param {string} name */
const codeAt = name => CODE_ENDINGS.map(ending => name + ending).find(isFile);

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
    return [file, sha256(isFile(at) ? fs.readFileSync(at) : fs.readlinkSync(at))];
  });
}

/** A path from the copy as the project's people know it. @param {string} file */
const outOfCopy = file => file.replace(/^(?:\.\.\/)+/, '');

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
 * The config plugins that are the project's own code: their files, and the folders that hold them. A folder is the
 * plugin's package, or the one its file is in when that package holds the whole app.
 * @param {string} app
 * @param {Source[]} sources
 * @param {Source | undefined} config
 */
function ownPlugins(app, sources, config) {
  const { plugins = [] } = /** @type {{ plugins?: (string | null | [string, ...unknown[]])[] }} */ (
    json(config?.contents ?? '{}')
  );
  const named = plugins
    .map(plugin => (Array.isArray(plugin) ? plugin[0] : plugin))
    .flatMap(name => (typeof name === 'string' && /^[./]/.test(name) ? [path.resolve(app, name)] : []));
  const files = namesIn(app)
    .filter(name => name.startsWith('app.config.') && MAKES_PLUGIN.test(textOf(path.join(app, name))))
    .map(name => path.join(app, name));
  /** @type {Set<string>} */
  const folders = new Set();
  for (const { id = '', filePath = id, reasons } of sources) {
    if (!reasons?.includes('expoConfigPlugins') || filePath.includes('node_modules/')) continue;
    const at = path.resolve(app, filePath);
    // Expo 58 lists a plugin written in TypeScript under the name of the JavaScript it makes of it.
    const file = isFile(at) ? at : codeAt(at.replace(/\.[cm]?js$/, ''));
    if (file === undefined) continue;
    const isNamed = named.some(name => file === name || file.startsWith(`${name}.`) || file.startsWith(`${name}/`));
    if (!isNamed && !MAKES_PLUGIN.test(textOf(file))) continue;
    files.push(file);
    let folder = path.dirname(file);
    while (!fs.existsSync(path.join(folder, 'package.json')) && path.dirname(folder) !== folder) folder = path.dirname(folder);
    if (`${app}/`.startsWith(`${folder}/`)) folder = path.dirname(file);
    if (folder !== app) folders.add(folder);
  }
  return { files, folders: [...folders].sort() };
}

/** The project's own file that `from` loads as `name`: by a relative path, or from a package of its workspace. @param {string} from @param {string} name */
function ownModule(from, name) {
  if (name.startsWith('.')) return codeAt(path.resolve(path.dirname(from), name));
  const file = resolve(path.dirname(from), [name]);
  return file !== null && path.isAbsolute(file) && !file.includes('/node_modules/') ? file : undefined;
}

/** These files of code and those of the project's own that they load, each with its text. @param {string[]} files */
function codeOf(files) {
  /** @type {Map<string, string>} */
  const read = new Map();
  /** @param {string} file */
  const visit = file => {
    if (read.has(file) || !CODE.test(file)) return;
    const text = textOf(file);
    read.set(file, text);
    for (const [, name = ''] of text.matchAll(LOADS)) {
      const loaded = ownModule(file, name);
      if (loaded !== undefined) visit(loaded);
    }
  };
  files.forEach(visit);
  return read;
}

const QUOTED_NAME = /^(['"`])(?:node:)?[\w$]+\1$/;
const PART_OF_CODE = /\/\/.*|\/\*[^]*?(?:\*\/|$)|(['"])(?:\\[^]|(?!\1)[^\\\n])*\1?|`[\w$]*`|[`{}]|\s+|[\w$]+|[^]/y;
const PATTERN = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/\w*/y;
const TEMPLATE_TEXT = /(?:\\[^]|\$(?!\{)|[^\\`$])*(?:`|\$\{|$)/y;
/** What a pattern may follow. After anything else a slash divides. */
const BEFORE_PATTERN = /^(?:[(,=:[!&|?{};+*%~^>-]|return|typeof|case|in|of|do|else|void|delete|throw|new|await|yield)?$/;

/**
 * The code of a file at the same places, with its comments, its patterns and the text in its quotes blanked. A name in
 * quotes stays, as in `process.env['API_URL']`, and so does the code inside a template.
 * @param {string} text
 */
function codeOnly(text) {
  let code = '';
  let last = '';
  /** @type {number[]} */
  const templates = [];
  let depth = 0;
  /** @param {RegExp} part */
  const next = part => {
    part.lastIndex = code.length;
    return part.exec(text)?.[0] ?? '';
  };
  const blank = (/** @type {string} */ found) => (code += found.replace(/[^\n]/g, ' '));
  const template = () => {
    const found = next(TEMPLATE_TEXT);
    blank(found);
    if (found.endsWith('${')) templates.push(depth);
    last = found.endsWith('${') ? '{' : '`';
  };
  while (code.length < text.length) {
    const pattern = text[code.length] === '/' && BEFORE_PATTERN.test(last) ? next(PATTERN) : '';
    const found = next(PART_OF_CODE);
    if (/^\/[/*]/.test(found)) blank(found);
    else if (pattern !== '') {
      blank(pattern);
      last = '/pattern/';
    } else if (found === '`') {
      blank(found);
      template();
    } else if (found === '}' && templates.at(-1) === depth) {
      templates.pop();
      blank(found);
      template();
    } else {
      if (found === '{') depth++;
      if (found === '}') depth--;
      if (/^['"]/.test(found) && !QUOTED_NAME.test(found)) blank(found);
      else code += found;
      if (found.trim() !== '') last = found;
    }
  }
  return code;
}

/** What follows an object that is used whole, and isn't read by a name. */
const WHOLE = String.raw`(?![\w$])(?!\s*(?:\?\.|[.[]))`;
/** Before a name that is no property of another object. */
const FREE = String.raw`(?<![\w$]|(?<!\.\.)\.)`;
/** `process` where it may give the environment away: not where the code asks what type it is, calls it, or reads another of its members. */
const GIVES_ENV = new RegExp(
  [
    String.raw`(?<!\btypeof\s+|['"\`])${FREE}process(?![\w$])(?!\s*(?:\(|&&|(?:\?\.|\.)\s*(?!env\b)[\w$]))(?!(?<=[{,]\s*process)\s*:)`,
    String.raw`${FREE}(?:globalThis|global)${WHOLE}`,
    String.raw`(?:\bfrom|\b(?:require|import)\s*\()\s*['"](?:node:)?process['"]`,
  ].join('|'),
);

/**
 * What a file of code takes from the environment: the names it reads there, and the line where it takes the environment
 * in any other way, such as `process.env[name]`, `{ ...process.env }` or `const env = process.env`. Another file may read
 * any name through what the last one makes.
 * @param {string} text
 */
function envReads(text) {
  const names = new Set([...text.matchAll(/\bprocess\??\.env\??\.(\w+)/g)].map(([, name = '']) => name));
  let code = codeOnly(text);
  /** Blanks each read of names, so that what is left names none. @param {RegExp | string} pattern @param {(...groups: string[]) => boolean | void} [read] */
  const strike = (pattern, read = () => undefined) => {
    code = code.replace(new RegExp(pattern, 'g'), (found, /** @type {string[]} */ ...groups) =>
      read(...groups) === false ? found : found.replace(/[^\n]/g, ' '),
    );
  };
  /** Reads the names in a destructuring; false when it takes the rest too, or one by a name it works out. @param {string} list */
  const take = list => {
    const parts = list.split(',').map(part => part.trim());
    const found = parts.filter(Boolean).map(part => /^(['"]?)([\w$]+)\1\s*(?:[:=]|$)/.exec(part)?.[2]);
    for (const name of found) if (name !== undefined) names.add(name);
    return !found.includes(undefined);
  };

  strike(/import\s+(?:\*\s+as\s+)?process\s+from\s*['"](?:node:)?process['"]/);
  strike(/\bprocess\s*=\s*require\(\s*['"](?:node:)?process['"]\s*\)/);
  code = code
    .replace(
      new RegExp(String.raw`${FREE}(?:globalThis|global)\s*(?:\??\.\s*process\b|(?:\?\.)?\[\s*(['"\`])process\1\s*\])`, 'g'),
      'process',
    )
    .replace(new RegExp(String.raw`${FREE}process\s*(?:\??\.\s*env\b|(?:\?\.)?\[\s*(['"\`])env\1\s*\])!?`, 'g'), 'process.env')
    .replace(/(?<![\w$)\]])\(\s*process\.env(?:\s+(?:as|satisfies)\s[^()]*)?\)/g, 'process.env');
  strike(/process\.env\s*(?:\?\.|\.)\s*([\w$]+)/, name => (name in Object.prototype ? false : void names.add(name)));
  strike(/process\.env\s*(?:\?\.)?\[\s*(['"`])([\w$]+)\1\s*\]/, (_, name) => void names.add(name));
  strike(String.raw`(['"\`])([\w$]+)\1\s+in\s+process\.env${WHOLE}`, (_, name) => void names.add(name));
  strike(String.raw`\{([^{}]*)\}\s*(?::[^=;{}]*)?=\s*process\.env${WHOLE}`, take);
  strike(String.raw`\{([^{}]*)\}\s*=\s*process${WHOLE}`, list => !/\benv\b|\.\.\.|\[/.test(list) && undefined);
  const left = GIVES_ENV.exec(code);
  return { names: [...names], unnamed: left && code.slice(0, left.index).split('\n').length };
}

/** The podspecs of the native packages that Expo links into the app, and of the app's own. @param {string} app @param {Source[]} sources */
function podspecs(app, sources) {
  const linked = sources
    .filter(({ reasons }) => reasons?.some(reason => reason.includes('Autolinking')))
    .flatMap(({ type, filePath }) => (filePath === undefined ? [] : [type === 'dir' ? filePath : path.dirname(filePath)]))
    .flatMap(dir => [path.resolve(app, dir), path.resolve(app, dir, 'ios')]);
  const own = walk(app).map(file => path.join(app, file));
  return [...linked.flatMap(dir => namesIn(dir).map(name => path.join(dir, name))), ...own].filter(file =>
    file.endsWith('.podspec'),
  );
}

/**
 * What the native code is built with from the environment, or null where nothing builds it with any: a pod that reads the
 * env files does, and a config plugin that reads the environment. With all of it where a plugin takes it without a name.
 * @param {string} app
 * @param {Source[]} sources
 * @param {ReadonlyMap<string, string>} code
 */
function envValues(app, sources, code) {
  const plugins = [...code.values()].join('\n');
  const reads = [...code].map(([file, text]) => ({ file, ...envReads(text) }));
  const whole = reads.find(({ unnamed }) => unnamed !== null);
  const inPlugins = reads.some(({ names }) => names.length > 0) || READS_ENV_FILE.test(plugins);
  if (!whole && !inPlugins && !podspecs(app, sources).some(file => READS_ENV_FILE.test(textOf(file)))) return null;
  const { ENVFILE = '' } = process.env;
  const files = new Set([...namesIn(app).filter(name => name.startsWith('.env')), ENVFILE]);
  const names = new Set(reads.flatMap(read => read.names));
  const lines = [...files].sort().flatMap(file => {
    const at = path.resolve(app, file);
    const counted = (isFile(at) ? textOf(at).split('\n') : []).filter(line => {
      const name = ENV_LINE.exec(line.trim())?.[1] ?? '';
      if (name !== '' && plugins.includes(name)) names.add(name);
      const counts = whole !== undefined || !name.startsWith(IN_JAVASCRIPT) || names.has(name);
      return line.trim() !== '' && !line.trim().startsWith('#') && counts;
    });
    return counted.length > 0 ? [[file, counted]] : [];
  });
  const all = Object.keys(process.env).filter(name => !OF_THE_CALL.test(name));
  const values = [...(whole ? all : names)].sort().map(name => [name, process.env[name]]);
  return {
    values: sha256(JSON.stringify([ENVFILE, lines, values])),
    takenWhole: whole ? `${outOfCopy(path.relative(app, whole.file))}:${String(whole.unnamed)}` : null,
  };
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

/** @param {string} app @param {NodeJS.ProcessEnv} [env] @returns {Fingerprint} */
function fingerprint(app, env = process.env) {
  const expo = path.dirname(resolve(app, ['expo/package.json']) ?? app);
  const command = resolve(app, ['expo/bin/fingerprint']) ?? resolve(expo, ['@expo/fingerprint/bin/cli.js']);
  if (command === null) throw new Problem(NO_FINGERPRINT);
  const printed = execFileSync(process.execPath, [command, 'fingerprint:generate', '--platform', 'ios'], {
    cwd: app,
    env,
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

/** @param {Fingerprint} read */
const configIn = ({ sources }) => sources?.find(source => source.id === 'expoConfig');

/**
 * What the installed package that holds `inside` is: its name and version, as in Expo 58's own fingerprint, and what npm
 * installed it from. Older fingerprints hash its files, and some packages write into their own folder as they are built.
 * @param {string} inside
 */
function installedPackage(inside) {
  let dir = inside;
  while (!isFile(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const { name, version } = manifestOf(dir);
  const top = dir.slice(0, dir.lastIndexOf('/node_modules/'));
  const lock = path.join(top, 'node_modules/.package-lock.json');
  const { packages = {} } = /** @type {{ packages?: Record<string, { resolved?: string, integrity?: string }> }} */ (
    isFile(lock) ? json(textOf(lock)) : {}
  );
  const { resolved, integrity } = packages[path.relative(top, dir)] ?? {};
  return [name, version, resolved, integrity];
}

/** @param {string} app @param {Source} source @returns {[string, unknown]} */
function expoPart(app, { type, id = type, filePath = '', contents, hash }) {
  const isInstalled = ['dir', 'package'].includes(type) && filePath.includes('node_modules/');
  if (isInstalled) return [filePath, installedPackage(path.resolve(app, filePath))];
  return [filePath || id, contents?.replaceAll(app, '') ?? hash];
}

/** The part of what an app is made from that comes from the environment and the env files. */
const ENVIRONMENT = 'the env files';

/** What the app's native code is made from. @param {string} app @param {string} tools @returns {Parts} */
function partsOf(app, tools) {
  const read = fingerprint(app);
  const { hash, sources = [] } = read;
  const config = configIn(read);
  if (read.sources && !config) throw unreadConfig(app);
  const inCopy = (/** @type {string} */ dir) => dir.startsWith(`${app}/`);
  const plugins = ownPlugins(app, sources, config);
  return [
    ...(read.sources ? sources.map(source => expoPart(app, source)) : [['the project', hash]]),
    [
      "the app's native files",
      digests(
        app,
        walk(app).filter(file => NATIVE.test(file)),
      ),
    ],
    ...workspacePackages(app).map(({ dir, name }) => [
      name,
      digests(
        dir,
        packageFiles(dir).filter(file => NATIVE.test(file)),
      ),
    ]),
    ...plugins.folders.map(dir => [path.relative(app, dir), digests(dir, inCopy(dir) ? walk(dir) : packageFiles(dir))]),
    [ENVIRONMENT, envValues(app, sources, codeOf(plugins.files))],
    ['Xcode or CocoaPods', tools],
    [
      "agentlane's build script",
      ['expo-ios.sh', 'expo-ios.mjs'].map(file => sha256(fs.readFileSync(new URL(file, import.meta.url)))),
    ],
  ];
}

/** Where the parts that the key of a copy was taken from are kept. @param {string} app */
const partsFile = app => path.join(path.dirname(app), 'made-from.json');

/** @param {string} app @param {string} tools @param {string} lane */
function key(app, tools, lane) {
  const parts = partsOf(app, tools);
  const environment = /** @type {ReturnType<typeof envValues>} */ (new Map(parts).get(ENVIRONMENT));
  const alone = path.join(lane, 'expo-ios-alone');
  if (environment?.takenWhole) fs.writeFileSync(alone, environment.takenWhole);
  else fs.rmSync(alone, { force: true });
  const made = JSON.stringify(parts);
  fs.writeFileSync(partsFile(app), made);
  return sha256(made).slice(0, 32);
}

/** The names of the settings that differ between two readings of an app config. @param {unknown} one @param {unknown} two @returns {string[]} */
function differing(one, two, at = '') {
  if (typeof one !== 'object' || typeof two !== 'object' || one === null || two === null) return one === two ? [] : [at];
  const [before, after] = [one, two].map(value => /** @type {Record<string, unknown>} */ (value));
  const names = new Set([...Object.keys(one), ...Object.keys(two)]);
  return [...names].flatMap(name => differing(before?.[name], after?.[name], at === '' ? name : `${at}.${name}`));
}

/** An environment in which Node's clock is a day and some off, and in the same month, for the programs it starts too. */
function anotherDay() {
  const ahead = new Date().getDate() < 15 ? 1 : -1;
  const by = ahead * (25 * 3600 + 61) * 1000;
  const clock = `const now = Date.now, other = () => now() + ${String(by)};
globalThis.Date = new Proxy(Date, {
  apply: () => new Date().toString(),
  construct: (real, given, made) => Reflect.construct(real, given.length > 0 ? given : [other()], made),
  get: (real, name, self) => (name === 'now' ? other : Reflect.get(real, name, self)),
});`;
  const set = `--import data:text/javascript,${encodeURIComponent(clock)}`;
  return { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, set].filter(Boolean).join(' ') };
}

/** @param {string} app */
function steady(app) {
  const saved = /** @type {Parts} */ (json(textOf(partsFile(app)))).find(([name]) => name === 'expoConfig')?.[1];
  const other = configIn(fingerprint(app, anotherDay()))?.contents?.replaceAll(app, '');
  if (typeof saved !== 'string' || other === undefined || other === saved) return;
  const settings = differing(json(saved), json(other)).slice(0, SHOWN_LINES).join(', ');
  throw new Problem(
    `the app config gives ${settings} another value as time passes, so no build would ever be the one this project needs. Pin it: give it a fixed value, or take it from a variable that only your releases set, and run up again`,
  );
}

/** @param {string} app @param {string} tools */
function same(app, tools) {
  const now = new Map(partsOf(app, tools));
  const saved = /** @type {Parts} */ (json(textOf(partsFile(app))));
  const changed = saved.filter(([name, value]) => JSON.stringify(now.get(name)) !== JSON.stringify(value)).map(([name]) => name);
  if (changed.length === 0 && now.size === new Map(saved).size) return;
  throw new Problem(
    `${changed.map(outOfCopy).slice(0, SHOWN_LINES).join(', ') || 'a package'} changed while the app was being built`,
  );
}

const [command, folder = '', given = '', lane = ''] = process.argv.slice(2);
try {
  if (command === 'copy') copy(folder);
  else if (command === 'clone')
    fs.cpSync(folder, given, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  else if (command === 'steady') steady(fs.realpathSync(folder));
  else if (command === 'same') same(fs.realpathSync(folder), given);
  else console.log(key(fs.realpathSync(folder), given, lane));
} catch (error) {
  if (!(error instanceof Problem)) throw error;
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
