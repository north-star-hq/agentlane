import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE } from '../name.ts';
import { scriptsOf, type Manifest } from './commands.ts';
import {
  CODE,
  COMPOSE_FILE,
  ENV_EXAMPLE,
  envFilesIn,
  isTestFile,
  isUsualEnvFile,
  proxiedServers,
  type Running,
  saysData,
} from './signs.ts';
import {
  foldersInRepository,
  GIT_TIMEOUT_MS,
  isUnreadable,
  lines,
  otherWorktrees,
  readText,
  withoutConfigComments,
} from './worktree.ts';

/** Where data is, seen from two lanes: in each one's worktree, in one place, or in a place the files don't tell. */
export type Reach = 'own' | 'shared' | 'unclear';

/**
 * Something that leads the app to data: a variable, a SQLite file its code names, a Cloudflare Worker's binding, a server
 * its requests are sent on to, or an env file that wasn't read.
 */
export interface DataLead {
  kind: 'variable' | 'file' | 'binding' | 'server' | 'env file';
  /** A file that reads, sets or names it. */
  file: string;
  reach: Reach;
}

/** What leads an app to its data. No variable's value is in it. */
export interface AppData {
  leads: Leads;
  /** Whether all of the app's code was read for them. */
  whole: boolean;
}

/** The leads by the name of the variable, file, binding or host. */
type Leads = Map<string, DataLead>;

export interface DataSource {
  top: string;
  files: readonly string[];
  /** The folder the project's config is in, relative to `top`. */
  home: string;
  /** The folders whose env files the app reads, in this worktree and in the others. */
  envDirs: readonly string[];
  /** Folders, relative to `top`, of code the project's lanes don't run. */
  without: readonly string[];
  /** Files, relative to `top`, that make and reset a lane's data and aren't the app. */
  scripts: ReadonlySet<string>;
  runs: readonly Running[];
  packages: readonly { folder: string; manifest: Manifest }[];
}

const MORE_DATA = /(?:^|_)(?:PG|PGVECTOR|KV|RABBITMQ|AMQP|KAFKA|REPLICA)(?:_|$)/;
/** What marks a variable that a test or a CI job reads in place of the app's own. */
const FOR_TESTS = /(?:^|_)(?:TESTS?|TESTING|E2E|CI)(?:_|$)/;
/** What a variable about data ends in when it says how to use a database, or what went wrong, and not which one it is. */
const NOT_WHICH = new RegExp(
  [
    '(?:^PG|_)(?:USER|USERNAME|PASS|PASSWORD|PWD|KEY|TOKEN|SECRET|CERT|CA|SSL|SSLMODE|TLS|DRIVER|DIALECT|TYPE|PROVIDER|ADAPTER|VERSION|REGION|ENABLED|DEBUG|LOG|LOGS|LOGGING|POOL|SIZE|MAX|MIN|LIMIT|COUNT|RETRIES|TTL|MS|SECONDS|TIMEOUT|EMAIL|DOMAIN|APP_ID|SENDER_ID|MEASUREMENT_ID)$',
    '_(?:ERROR|ERRORS|FAILED|FAILURE|MISSING|INVALID|REFUSED|LOST|UNAVAILABLE)$',
    '_(?:SSL|TLS|CERT|CA|LOG|MIGRATIONS?|SEEDS?|BACKUPS?|SCHEMA)_(?:\\w+_)?(?:PATH|FILE|FILENAME|DIR)$',
    '(?:SUPABASE|FIREBASE)_(?:\\w+_)?BUCKET$',
  ].join('|'),
);
/** What a name has when it holds a whole address. */
const WHOLE =
  /(?:^|_)(?:URLS?|URI|DSN|CONN(?:ECTION|STR)?|STRING|ENDPOINT|NODES?|BROKERS?|SERVERS?|PATH|FILE(?:NAME)?|DIR)(?:_|$)/;
const PART =
  /(?:^PG|_)(?:HOSTS?|HOSTNAME|ADDR(?:ESS)?|PORT|NAME|DBNAME|SCHEMA|CLUSTER|INSTANCE|DEPLOYMENT|PROJECT|REF|TABLE)(?:_|$)/;
/** A variable that names one piece of a database's address, and what the pieces of one address have in common. */
const PIECE = /^(PG|(?:\w*_)?)(?:HOSTS?|HOSTNAME|ADDR(?:ESS)?|PORT|NAME|DBNAME|DB|DATABASE|SCHEMA)$/;
/** What a database's container image creates its first database from, which the app itself may never read. */
const FOR_THE_IMAGE = /^(?:POSTGRES_DB|MYSQL_DATABASE|MARIADB_DATABASE|MONGO_INITDB_DATABASE)$/;

function isAboutData(name: string): boolean {
  return saysData(name) || MORE_DATA.test(name);
}

function saysWhich(name: string): boolean {
  if (!isAboutData(name) || NOT_WHICH.test(name)) return false;
  return WHOLE.test(name) || PART.test(name) || isAboutData(name.slice(name.lastIndexOf('_') + 1));
}

export function pieceOf(name: string): string | null {
  return PIECE.exec(name)?.[1] ?? null;
}

const ENGINE =
  'postgres(?:ql)?|pgsql|postgis|timescaledb|cockroach(?:db)?|mysql[2x]?|mariadb|mssql|sqlserver|oracle(?:db)?|mongodb|rediss?|valkeys?|libsql|turso|duckdb|clickhouses?|neo4j|bolt|cassandra|scylla|couchdb|couchbases?|elasticsearch|opensearch|memcacheds?|influxdb|surrealdb|prisma|amqps?|rabbitmq|nats|kafka';
const HOSTED =
  'upstash\\.io|vercel-storage\\.com|supabase\\.(?:co|com)|neon\\.tech|turso\\.io|psdb\\.cloud|mongodb\\.net|convex\\.cloud|firebaseio\\.com';
const DATA_ADDRESS = new RegExp(
  [
    `^(?:[a-z\\d]+[+:])?(?:${ENGINE})(?:\\+[\\w.+]+)?://`,
    '^jdbc:(?!sqlite)',
    `^https?://[^/]*\\.(?:${HOSTED})(?:[:/]|$)`,
    '(?:^|;)\\s*(?:server|host|data source|database|initial catalog)\\s*=[^;]*;',
    '\\bdbname=',
    '@(?:tcp|unix)\\(',
  ].join('|'),
  'i',
);
const SETTING = new RegExp(
  `^(?:true|false|yes|no|on|off|none|null|undefined|\\d+(?:\\.\\d+)?[a-z]{0,2}|sqlite3?|${ENGINE})$`,
  'i',
);
const SQLITE_FILE = /\.(?:db|db3|sqlite|sqlite3)$/i;
const A_PLACE = /^(?:\w[\w+.-]*:\/\/|[\w.-]+:\d+(?:,|$))/;

/** What a value says of its variable. The value itself goes no further. */
interface Look {
  /** It is the address of a database, a cache or a queue, or a SQLite file. */
  data: boolean;
  /** It is an address of some kind. */
  place: boolean;
  /** It is a switch, a number or the name of a database engine. */
  setting: boolean;
  reach: Reach;
}

function isInside(root: string, from: string, file: string): boolean {
  if (/^~|\$/.test(file)) return false;
  try {
    const at = path.resolve(from, file);
    let there = at;
    while (!fs.existsSync(there)) there = path.dirname(there);
    const real = path.join(fs.realpathSync(there), path.relative(there, at));
    const [first] = path.relative(fs.realpathSync(root), real).split(path.sep);
    return first !== '..';
  } catch {
    return false;
  }
}

/** The file a value names, `''` for a database in memory; null for a value of another kind. */
function fileNamed(value: string): string | null {
  const bare = value.replace(/[?#](?!\{).*$/, '');
  const [, scheme = '', rest = ''] = /^((?:jdbc:)?sqlite3?(?:\+\w+)?:|file:)?(.*)$/i.exec(bare) ?? [];
  if (rest.includes(':memory:') || (scheme !== '' && /^\/*$/.test(rest))) return '';
  if (scheme === '') return !A_PLACE.test(rest) && (SQLITE_FILE.test(rest) || /^(?:\.{1,2}|~)?\//.test(rest)) ? rest : null;
  const file = rest.replace(/^\/\//, '');
  const [first = ''] = file.split('/').slice(1);
  // SQLAlchemy reads sqlite:///data.db as a relative path: https://docs.sqlalchemy.org/en/20/core/engines.html#sqlite
  const relative = !/^file:/i.test(scheme) && /^\/[^/]/.test(file) && (/^\.\.?$/.test(first) || !fs.existsSync(`/${first}`));
  return relative ? file.slice(1) : file;
}

/** Where a file is that `value` names, `whole` when nothing is put before that value. */
function reachOf(file: string, from: string, root: string, whole: boolean): Reach {
  if (file === '') return 'own';
  if (!whole || /[$%`{}]/.test(file)) return 'unclear';
  if (!isInside(root, from, file)) return 'shared';
  return path.isAbsolute(file) ? 'unclear' : 'own';
}

function look(value: string, from: string, root: string, whole: boolean): Look {
  if (DATA_ADDRESS.test(value)) return { data: true, place: true, setting: false, reach: 'shared' };
  const file = fileNamed(value);
  if (file === null) return { data: false, place: A_PLACE.test(value), setting: SETTING.test(value), reach: 'shared' };
  const sqlite = file === '' || /^(?:jdbc:)?sqlite/i.test(value) || SQLITE_FILE.test(file);
  return { data: sqlite, place: true, setting: false, reach: reachOf(file, from, root, whole) };
}

interface Setting {
  value: string;
  /** The env file from the top of its worktree, its folder, and that worktree. */
  file: string;
  dir: string;
  root: string;
}

const ENTRY = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)(?:[ \t]*=|:[ \t])[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\n]*))/gm;

/** What the env files set, by name; those of an example only where no real one sets it. */
function settingsIn(envFiles: readonly string[]): Map<string, Setting[]> {
  const real = new Map<string, Setting[]>();
  const examples = new Map<string, Setting[]>();
  for (const at of envFiles) {
    const dir = path.dirname(at);
    const root = foldersInRepository(dir).at(-1) ?? dir;
    const file = path.relative(root, at);
    const into = ENV_EXAMPLE.test(file) ? examples : real;
    for (const [, name = '', double, single, bare = ''] of readText(at).matchAll(ENTRY)) {
      const value = double ?? single ?? bare.replace(/(?:^|\s)#.*$/, '').trim();
      into.set(name, [...(into.get(name) ?? []), { value, file, dir, root }]);
    }
  }
  return new Map([...examples, ...real]);
}

const ENV_LOADER = /^(?:.*\/)?(?:(env-cmd)|dotenv(?:x|-\w+)?)(?:@.*)?$/;
const LOADS_FILE = /^(?:-e|-f|--file)$/;
/** env-cmd's own, whose `-e` names an environment in the file and not the file. */
const ENV_CMD_LOADS_FILE = /^(?:-f|--file|-r|--rc-file)$/;
const LOADER_VALUED = /^(?:-[efrcvp]|-fk|--(?:env|file|rc-file|environments|env-keys-file|convention|log-level|path))$/;
/** An env file as a loader's own code or data, whose variables aren't on lines of their own. */
const NOT_LINES = /\.(?:[cm]?[jt]s|json|ya?ml|toml)$/;
const ENV_FILE_SET =
  /(?:^|[\s"'])(?:--(?:env-file(?:-if-exists)?|dotenv)(?:=|\s+)|\w*(?:env_(?:file|path)|dotenv_config_path)=)["']?([^\s"']+)/gi;

/** The files that the env-file loaders among a command's words are told to load. */
function filesOfLoaders(words: readonly string[]): string[] {
  return words.flatMap((word, at) => {
    const loader = ENV_LOADER.exec(word);
    if (!loader) return [];
    const isFile = loader[1] === undefined ? LOADS_FILE : ENV_CMD_LOADS_FILE;
    const files: string[] = [];
    for (let i = words[at + 1] === 'run' ? at + 2 : at + 1; i < words.length; i++) {
      const [, name, joined] = /^(--?\w[\w-]*)(?:=(.*))?$/.exec(words[i] ?? '') ?? [];
      if (name === undefined) break;
      const next = words[i + 1] ?? '';
      const value = joined ?? (LOADER_VALUED.test(name) && next !== '' && !next.startsWith('-') ? words[++i] : undefined);
      if (isFile.test(name) && value !== undefined && !value.includes('=')) files.push(value);
    }
    return files;
  });
}

/** The env files that a command names for what it runs, also through the scripts of its package. */
function envFilesNamed(command: string, scripts: ReadonlyMap<string, string>): Set<string> {
  const named = new Set<string>();
  const commands = new Set([command]);
  for (const one of commands) {
    for (const part of one.split(/[;&|\n]+/)) {
      const words = part.split(/[\s"']+/);
      for (const file of [...filesOfLoaders(words), ...[...part.matchAll(ENV_FILE_SET)].map(m => m[1] ?? '')]) named.add(file);
      for (const [name, script] of scripts)
        if (words.some((word, i) => word === name && /^(?:run|run-script|npm|pnpm|yarn|bun)$/.test(words[i - 1] ?? '')))
          commands.add(script);
    }
  }
  return named;
}

/** The env files the app's commands name, less those any app reads: the ones to read, and the ones that can't be. */
function loadedFiles({ top, runs, packages }: DataSource, envDirs: readonly string[]): { read: string[]; not: string[] } {
  const read: string[] = [];
  const not: string[] = [];
  const roots = [top, ...otherWorktrees(top)];
  for (const { folder, start } of runs) {
    const manifest = packages.find(p => p.folder === folder)?.manifest ?? {};
    for (const file of envFilesNamed(start, scriptsOf(manifest))) {
      const at = path.resolve(top, folder, file);
      if (isUsualEnvFile(path.basename(at)) && envDirs.includes(path.dirname(at))) continue;
      const inApp = !path.relative(path.join(top, folder), at).startsWith('..');
      const found = inApp ? roots.map(root => path.join(root, path.relative(top, at))).filter(copy => fs.existsSync(copy)) : [];
      const inLines = (copy: string) => !NOT_LINES.test(copy) && !readText(copy).trimStart().startsWith('{');
      if (found.length > 0 && found.every(inLines)) read.push(...found);
      else not.push(/^~|\$/.test(file) ? file : path.relative(top, at));
    }
  }
  return { read, not };
}

const OTHER_CODE = ['py', 'rb', 'go', 'rs', 'php', 'ex', 'exs', 'java', 'kt', 'cs'].map(ext => `.${ext}`);
const TEST_CODE = /(?:[._-](?:test|spec|e2e)|\/test_[^/]*)\.\w+$/;
const NAME = '[A-Z][A-Z0-9_]*';
const FALLBACK = '(?:[!)\\s]*(?:\\?\\?|\\|\\|)\\s*["\'`]([^"\'`\\n]*)["\'`])?';
/** `process.env.NAME`, `import.meta.env.NAME` or `env.NAME`, with the text it falls back on. */
const BY_DOT = new RegExp(`\\benv[!?]?\\.(${NAME})\\b${FALLBACK}`, 'g');
/** `env("NAME")`, `env<Env>("NAME")`, `process.env['NAME']`, `os.environ.get('NAME', 'text')`, `os.Getenv("NAME")`, `env::var("NAME")`. */
const BY_QUOTE = new RegExp(
  `(?:[eE]nv|ENV|[eE]nviron|EnvironmentVariable)(?:(?:\\.|::)(?:get|fetch|str|string|url|db|require|required|var|var_os))?!?(?:<[^<>()]*>)?\\s*[([]\\s*["'\`](${NAME})["'\`](?:\\s*,\\s*["'\`]([^"'\`\\n]*)["'\`]|\\s*[)\\]]${FALLBACK})?`,
  'g',
);
/** `const { NAME } = process.env`, and SvelteKit's and Astro's imports of variables. */
const TAKEN_APART = /\{([^{}]*)\}\s*(?:=\s*[^;{}\n]*\benv\b|from\s*["'](?:\$env\/(?:static|dynamic)\/\w+|astro:env\/\w+)["'])/g;
/** `NAME: z.string()` and its like: a schema the environment is checked against. */
const IN_SCHEMA = new RegExp(
  `\\b(${NAME})["']?\\s*:\\s*(?:(?:z|zod|[jJ]oi|yup|v|t|s|S|Type|Schema)\\s*\\.|(?:str|url|host|port)\\()`,
  'g',
);
/** The environment handed on whole, to a schema or a copy, whose fields then hold the variables. */
const HANDED_ON =
  /\b(?:process|Bun|import\.meta)\.env\b(?!\s*[!?]?\s*[.[])|\bos\.environ\b(?!\s*[.[])|\b(?:createEnv|cleanEnv)\(/;
const FIELD = new RegExp(`\\.(${NAME})\\b|(?:^|[{,])\\s*["']?(${NAME})["']?\\s*:`, 'gm');
/** A helper that reads the variable it is given the name of. */
const BY_ANY_NAME = /\benv\[\s*[a-zA-Z_$][\w$.]*\s*\]/;
const QUOTED = new RegExp(`["'\`](${NAME})["'\`]`, 'g');
const IN_COMPOSE = new RegExp(`\\$\\{(${NAME})(?::?-([^}]*))?`, 'g');
/** Clients that find their data by variables the app's code never names; any one of each list does. */
const READ_BY_CLIENT: readonly [RegExp, readonly string[]][] = [
  [/\bfrom\s*["']@vercel\/postgres["']/, ['POSTGRES_URL']],
  [/\bfrom\s*["']@vercel\/kv["']/, ['KV_REST_API_URL']],
  [/\bRedis\.fromEnv\(/, ['UPSTASH_REDIS_REST_URL', 'KV_REST_API_URL']],
];
/** `NAME=value` before a command, less one whose value is another variable's. */
const GIVEN_AT_START = new RegExp(`(?:^|\\s)(${NAME})=(?:"([^"$]*)"|'([^'$]*)'|([^\\s"'$]+)(?=\\s))`, 'g');
const TAKEN_AT_START = new RegExp(`\\$\\{?(${NAME})`, 'g');
const DATASOURCE = /^\s*datasource\s+\w+\s*\{[^}]*\}/gm;
const ORM_CONFIG = /(?:^|\/)(?:(?:drizzle|prisma|mikro-orm)\.config|knexfile|ormconfig|data-source)\.[cm]?[jt]s$/;
const EXTENSION = '\\.(?:db|db3|sqlite|sqlite3)';
const SQLITE_NAMED = `["'\`]((?:\\$\\{[^}\`]*\\}|[^"'\`\\s*$]|\\$(?!\\{))+${EXTENSION})["'\`]`;
/** What a variable falls back on when that is a SQLite file whose path the code puts together. */
const BUILT_FALLBACK = `[!)\\]\\s]*(?:\\?\\?|\\|\\|)(?:(?!\\benv\\b)[^;:\\n])*?${SQLITE_NAMED}`;
const FALLS_BACK = new RegExp(`^${BUILT_FALLBACK}`);
const READ_TO_END = [BY_DOT, BY_QUOTE].map(pattern => new RegExp(`${pattern.source}(?:${BUILT_FALLBACK})?`, 'g'));
/** What stands before the first argument of a call that opens a SQLite file from the folder the app runs in. */
const SQLITE_CALL =
  /(?:(?:(?<![\w.])|\b[sS][qQ][lL]ite3?\.)(?:Database|DatabaseSync|openDatabaseSync|openDatabaseAsync)|\bSQLite\.openDatabase|\b(?:aio)?sqlite3?\.connect)\(\s*(?:(?:process|Bun|import\.meta|os)\.)?$/;
const ADDRESS_FIELD = /\b(?:url|filename|storage|database)["']?\s*:\s*$/;
const FILE_ADDRESS = /^(?:jdbc:)?(?:sqlite3?(?:\+\w+)?|file):/i;
const IMPORTED = /\b(?:from|import|require)\s*\(?\s*$/;
const BEFORE = 120;

const WRANGLER = /(?:^|\/)wrangler\.(?:toml|jsonc?)$/;
const BINDINGS =
  /\[\[(?:env\.[\w-]+\.)?(?:d1_databases|kv_namespaces)\]\]([^[]*)|\b(?:d1_databases|kv_namespaces)["']?\s*[:=]\s*\[([^\]]*)\]/g;
/** A Worker told to keep its data somewhere else than in the worktree. */
const KEPT_ELSEWHERE = /\bwrangler\s+(?:pages\s+)?dev\b[^&|;]*\s--(?:remote|persist-to)\b/;
/** `env.DB.prepare()` and its like, which no variable has, as its value is text. */
const BOUND = new RegExp(
  `\\benv[!?]?\\.(${NAME})[!?]?\\s*\\.(?:prepare|batch|exec|withSession|get|getWithMetadata|put|list|delete)\\(`,
  'g',
);
const MAY_READ = [
  '[eE]nv|ENV',
  '[A-Z]["\']?:[[:space:]]*(z|zod|[jJ]oi|yup|v|t|s|S|Type|Schema)[[:space:]]*[.]',
  '[.](db|db3|sqlite|sqlite3)["\'`]',
  '@vercel/(postgres|kv)',
];

/** Where the app's code reads a variable from the environment. */
interface Read {
  file: string;
  /** The text the code uses when the variable isn't set. */
  fallback?: string | undefined;
  /** Whether it is read where only a database's address or file goes. */
  opens?: boolean;
  /** The Prisma schema that reads it, whose folder a SQLite path starts from. */
  schema?: string | undefined;
}

/** Stands for a file whose path is put together in the code. */
const BUILT = '${}.db';

function readsIn(file: string, code: string): [string, Read][] {
  if (COMPOSE_FILE.test(file)) {
    return [...code.matchAll(IN_COMPOSE)].flatMap(([, name = '', fallback]) =>
      WHOLE.test(name) ? [[name, { file, fallback }] satisfies [string, Read]] : [],
    );
  }
  const reads: [string, Read][] = [BY_DOT, BY_QUOTE].flatMap(pattern =>
    [...code.matchAll(pattern)].map((match): [string, Read] => {
      const [text, name = '', ...rest] = match;
      const after = code.slice(match.index + text.length);
      const built = FALLS_BACK.test(after);
      const called = SQLITE_CALL.test(code.slice(Math.max(0, match.index - BEFORE), match.index)) && /^[!\]\s]*[,)]/.test(after);
      return [name, { file, fallback: rest.find(Boolean) ?? (built ? BUILT : undefined), opens: built || called }];
    }),
  );
  for (const [, taken = ''] of code.matchAll(TAKEN_APART))
    for (const [name] of taken.matchAll(new RegExp(`\\b${NAME}\\b`, 'g'))) reads.push([name, { file }]);
  const fields = [IN_SCHEMA, ...(HANDED_ON.test(code) ? [FIELD] : []), ...(BY_ANY_NAME.test(code) ? [QUOTED] : [])];
  for (const field of fields) for (const [, a, b] of code.matchAll(field)) reads.push([a ?? b ?? '', { file }]);
  if (file.endsWith('.prisma')) {
    const blocks = (code.match(DATASOURCE) ?? []).join('\n');
    const opened = new Set([...blocks.matchAll(BY_QUOTE)].map(m => m[1]));
    return reads.map(([name, read]) => [name, { ...read, opens: opened.has(name), schema: file }]);
  }
  if (!ORM_CONFIG.test(file)) return reads;
  return reads.map(([name, read]) => [name, { ...read, opens: read.opens === true || WHOLE.test(name) || PIECE.test(name) }]);
}

/** The SQLite files the code names itself, as `[name, lead]`. */
function filesNamedIn(file: string, code: string, { top, home }: DataSource): [string, DataLead][] {
  const text = READ_TO_END.reduce((left, read) => left.replace(read, ''), code);
  const schema = file.endsWith('.prisma');
  const from = path.join(top, schema ? path.dirname(file) : home);
  return [...text.matchAll(new RegExp(SQLITE_NAMED, 'g'))].flatMap(({ index, 0: quoted, 1: value = '' }) => {
    const before = text.slice(Math.max(0, index - BEFORE), index);
    if (IMPORTED.test(before)) return [];
    const opened = SQLITE_CALL.test(before) || (ORM_CONFIG.test(file) && ADDRESS_FIELD.test(before));
    const alone = (opened && /^\s*[,)}]/.test(text.slice(index + quoted.length))) || FILE_ADDRESS.test(value);
    const { data, reach } = look(value, from, top, alone && (schema || !value.includes('..')));
    return data ? [[path.basename(value.replace(FILE_ADDRESS, '')), { kind: 'file', file, reach }]] : [];
  });
}

/** The D1 databases and KV namespaces of the project's Workers, which `wrangler dev` keeps in the worktree unless told not to. */
function bindingsOf({ top, home, files, runs, packages }: DataSource): [string, DataLead][] {
  const scripts = packages.flatMap(({ manifest }) => Object.values((manifest.scripts as object | undefined) ?? {}).map(String));
  const elsewhere = [...runs.map(({ start }) => start), ...scripts].some(command => KEPT_ELSEWHERE.test(command));
  return files
    .filter(file => WRANGLER.test(file) && !isTestFile(file, home))
    .flatMap(file =>
      [...withoutConfigComments(readText(path.join(top, file))).matchAll(BINDINGS)]
        .flatMap(([, table, list = '']) => (table === undefined ? list.split('}') : [table]))
        .flatMap((binding): [string, DataLead][] => {
          const name = /\bbinding["']?\s*[:=]\s*["'](\w+)["']/.exec(binding)?.[1];
          const remote = /\b(?:experimental_)?remote["']?\s*[:=]\s*true\b/.test(binding);
          return name === undefined
            ? []
            : [[name, { kind: 'binding', file, reach: remote ? 'shared' : elsewhere ? 'unclear' : 'own' }]];
        }),
    );
}

const REACHES: readonly Reach[] = ['own', 'unclear', 'shared'];

/** Notes a lead, keeping the worse of two by one name. */
function add(leads: Leads, [name, lead]: readonly [string, DataLead]): void {
  const known = leads.get(name);
  if (known === undefined || REACHES.indexOf(lead.reach) > REACHES.indexOf(known.reach)) leads.set(name, lead);
}

function isSchema(file: string): boolean {
  return file.endsWith('.prisma') || ORM_CONFIG.test(file);
}

/** The code of an app's own: what its lanes run, less its tests and the scripts that make a lane's data. */
class AppCode {
  /** Whether git finished every search of it. */
  whole = true;
  private readonly source: DataSource;
  private readonly inGit: boolean;

  constructor(source: DataSource) {
    this.source = source;
    this.inGit = fs.existsSync(path.join(source.top, '.git'));
  }

  private has(file: string): boolean {
    const { home, scripts, without } = this.source;
    const shown = home !== '' && file.startsWith(`${home}/`) ? file.slice(home.length + 1) : file;
    if (isTestFile(file, home) || TEST_CODE.test(`/${shown}`) || /(?:^|\/)\.[^/]+\//.test(shown)) return false;
    return (isSchema(file) || !scripts.has(file)) && !without.some(dir => file.startsWith(`${dir}/`));
  }

  private grep(how: readonly string[], patterns: readonly string[]): string {
    const found = spawnSync(
      'git',
      [
        ...['-C', this.source.top, 'grep', '--untracked', '-I', ...how, ...patterns.flatMap(pattern => ['-e', pattern])],
        ...['--', ...[...CODE, ...OTHER_CODE].map(ext => `*${ext}`), ':(exclude)*node_modules/*'],
      ],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    if (found.status !== 0 && found.status !== 1) this.whole = false;
    return found.stdout;
  }

  /** The files that may read a variable or open a SQLite file, and the compose files. */
  files(): string[] {
    const { files } = this.source;
    const code = this.inGit
      ? lines(this.grep(['-l', '-z', '-E'], MAY_READ), '\0')
      : files.filter(file => [...CODE, ...OTHER_CODE].includes(path.extname(file)));
    return [...code, ...files.filter(file => COMPOSE_FILE.test(file))].filter(file => this.has(file));
  }

  text(file: string): string {
    return readText(path.join(this.source.top, file));
  }

  /** Those of `names` that stand in the code in any form, as what a config library looks up. */
  mentions(names: readonly string[]): string[] {
    if (names.length === 0) return [];
    if (!this.inGit) return names.filter(name => this.files().some(file => new RegExp(`\\b${name}\\b`).test(this.text(file))));
    const hits = lines(this.grep(['-o', '-w', '-F'], names)).map(line => line.split(/:(?=\w+$)/));
    return names.filter(name => hits.some(([file = '', hit]) => hit === name && this.has(file)));
  }

  /** The folders env files are read from: the app's, and each one from a database schema or its config up. */
  envDirs(): string[] {
    const { top, files, envDirs } = this.source;
    const beside = new Set<string>();
    for (const file of files.filter(file => isSchema(file) && this.has(file)))
      for (let dir = path.dirname(file); dir !== '.'; dir = path.dirname(dir)) beside.add(dir);
    if (beside.size === 0) return [...envDirs];
    const roots = [top, ...otherWorktrees(top)];
    return [...new Set([...envDirs, ...roots.flatMap(root => [...beside].map(dir => path.join(root, dir)))])];
  }
}

/** What leads the app to its data. */
export function appData(source: DataSource): AppData {
  const { top, home, files, packages, runs } = source;
  const code = new AppCode(source);
  const envDirs = code.envDirs();
  const loaded = loadedFiles(source, envDirs);
  const envFiles = [...envDirs.flatMap(dir => envFilesIn(dir).map(file => path.join(dir, file))), ...loaded.read];
  const set = settingsIn(envFiles);
  const read = new Map<string, Read>();
  for (const { start } of source.runs) {
    for (const [, name = ''] of start.matchAll(TAKEN_AT_START)) read.set(name, { file: CONFIG_FILE });
    for (const [, name = '', double, single, bare = ''] of start.matchAll(GIVEN_AT_START)) {
      const given = { value: double ?? single ?? bare, file: CONFIG_FILE, dir: path.join(top, home), root: top };
      set.set(name, [...(set.get(name) ?? []), given]);
    }
  }
  const leads: Leads = new Map();
  const bindings: Leads = new Map();
  for (const binding of bindingsOf(source)) add(bindings, binding);
  for (const file of code.files()) {
    const text = code.text(file);
    for (const [name, found] of readsIn(file, text)) {
      const known = read.get(name);
      read.set(name, {
        file: known?.file ?? file,
        fallback: known?.fallback ?? found.fallback,
        opens: known?.opens === true || found.opens === true,
        schema: known?.schema ?? found.schema,
      });
    }
    for (const [client, [name = '', ...others]] of READ_BY_CLIENT)
      if (client.test(text) && ![name, ...others].some(n => read.has(n) || set.has(n))) read.set(name, { file });
    for (const named of filesNamedIn(file, text, source)) add(leads, named);
    for (const [, name = ''] of text.matchAll(BOUND))
      if (saysWhich(name) && !bindings.has(name)) bindings.set(name, { kind: 'binding', file, reach: 'unclear' });
  }
  for (const [name, binding] of bindings) {
    if (set.has(name)) continue;
    add(leads, [name, binding]);
    read.delete(name);
  }

  const looksAt = (name: string): Look[] => {
    const { fallback, schema, opens = false } = read.get(name) ?? {};
    const seen = set.get(name);
    const whole = (value: string) => opens || /[:/]/.test(value);
    if (!seen) return fallback === undefined ? [] : [look(fallback, path.join(top, home), top, whole(fallback))];
    return seen.map(({ value, dir, root }) =>
      look(value, schema === undefined ? dir : path.join(root, path.dirname(schema)), root, whole(value)),
    );
  };
  const note = (name: string) => {
    const reaches = looksAt(name).map(({ reach }) => reach);
    const reach = REACHES.findLast(kind => reaches.includes(kind)) ?? 'shared';
    leads.set(name, { kind: 'variable', file: read.get(name)?.file ?? set.get(name)?.[0]?.file ?? '', reach });
  };

  const unsure: string[] = [];
  for (const name of new Set([...read.keys(), ...set.keys()])) {
    if (FOR_TESTS.test(name)) continue;
    const looks = looksAt(name);
    const setting = looks.length > 0 && looks.every(at => at.setting) && !PIECE.test(name);
    if (looks.some(at => at.data) || (read.get(name)?.opens === true && !setting)) note(name);
    else if (setting || !saysWhich(name.toUpperCase())) continue;
    else if (read.has(name) || WHOLE.test(name) || looks.some(at => at.place)) note(name);
    else unsure.push(name);
  }
  code.mentions(unsure).forEach(note);

  const valuesOf = (name: string) => (set.get(name) ?? []).map(({ value }) => value);
  const addresses = [...leads.keys()].filter(name => !PIECE.test(name)).flatMap(valuesOf);
  const pieces = unsure.filter(name => !leads.has(name) && PIECE.test(name) && !FOR_THE_IMAGE.test(name));
  for (const names of Map.groupBy(pieces, pieceOf).values()) {
    const said = names.filter(name => !name.endsWith('PORT')).flatMap(valuesOf);
    const restated = addresses.some(address => said.every(value => address.includes(value)));
    if (!restated) names.forEach(note);
  }
  for (const file of [...envFiles.filter(isUnreadable).map(at => path.relative(top, at)), ...loaded.not])
    add(leads, [path.basename(file), { kind: 'env file', file, reach: 'unclear' }]);
  const manifests = new Map(packages.map(p => [path.posix.join(p.folder, 'package.json'), p.manifest]));
  for (const [host, file] of proxiedServers({ top, home, files, manifests, runs }))
    add(leads, [host, { kind: 'server', file, reach: 'unclear' }]);
  return { leads, whole: code.whole };
}
