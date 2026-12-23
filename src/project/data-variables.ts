import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE } from '../name.ts';
import { CODE, COMPOSE_FILE, ENV_EXAMPLE, envFilesIn, saysData, TEST_FILE } from './signs.ts';
import { foldersInRepository, GIT_TIMEOUT_MS, lines, readText } from './worktree.ts';

/** A variable that tells the app which data to use. */
export interface DataVariable {
  /** A file that reads or sets it. */
  file: string;
  /** Whether it points every worktree at a SQLite file inside that worktree. */
  own: boolean;
}

/** Where an app finds its data, by the names of its variables and files. No variable's value is in it. */
export interface AppData {
  variables: Map<string, DataVariable>;
  /** A file of the app's code that opens a SQLite file inside the worktree by its path; null when none does. */
  sqlite: string | null;
}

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
  /** The commands that start the app's services, from the project's config. */
  starts: readonly string[];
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
  /** It is a file inside the worktree, or a database in memory. */
  own: boolean;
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
  const bare = value.replace(/[?#].*$/, '');
  const [, scheme = '', rest = ''] = /^((?:jdbc:)?sqlite3?(?:\+\w+)?:|file:)?(.*)$/i.exec(bare) ?? [];
  if (rest.includes(':memory:') || (scheme !== '' && /^\/*$/.test(rest))) return '';
  if (scheme === '') return !A_PLACE.test(rest) && (SQLITE_FILE.test(rest) || /^(?:\.{1,2}|~)?\//.test(rest)) ? rest : null;
  const file = rest.replace(/^\/\//, '');
  const [first = ''] = file.split('/').slice(1);
  // SQLAlchemy reads sqlite:///data.db as a relative path: https://docs.sqlalchemy.org/en/20/core/engines.html#sqlite
  const relative = !/^file:/i.test(scheme) && /^\/[^/]/.test(file) && !fs.existsSync(`/${first}`);
  return relative ? file.slice(1) : file;
}

function look(value: string, from: string, root: string): Look {
  if (DATA_ADDRESS.test(value)) return { data: true, place: true, setting: false, own: false };
  const file = fileNamed(value);
  if (file === null) return { data: false, place: A_PLACE.test(value), setting: SETTING.test(value), own: false };
  const sqlite = file === '' || /^(?:jdbc:)?sqlite/i.test(value) || SQLITE_FILE.test(file);
  return { data: sqlite, place: true, setting: false, own: file === '' || isInside(root, from, file) };
}

interface Setting {
  value: string;
  /** The env file's name, its folder, and the worktree that is in. */
  file: string;
  dir: string;
  root: string;
}

const ENTRY = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\n]*))/gm;

/** What the env files set, by name; those of an example only where no real one sets it. */
function settingsIn(envDirs: readonly string[]): Map<string, Setting[]> {
  const real = new Map<string, Setting[]>();
  const examples = new Map<string, Setting[]>();
  for (const dir of envDirs) {
    const files = envFilesIn(dir);
    const root = files.length === 0 ? dir : (foldersInRepository(dir).at(-1) ?? dir);
    for (const file of files) {
      const into = ENV_EXAMPLE.test(file) ? examples : real;
      for (const [, name = '', double, single, bare = ''] of readText(path.join(dir, file)).matchAll(ENTRY)) {
        const value = double ?? single ?? bare.replace(/(?:^|\s)#.*$/, '').trim();
        into.set(name, [...(into.get(name) ?? []), { value, file, dir, root }]);
      }
    }
  }
  return new Map([...examples, ...real]);
}

const OTHER_CODE = ['py', 'rb', 'go', 'rs', 'php', 'ex', 'exs', 'java', 'kt', 'cs'].map(ext => `.${ext}`);
const TEST_CODE = /(?:[._-](?:test|spec|e2e)|\/test_[^/]*)\.\w+$/;
const NAME = '[A-Z][A-Z0-9_]*';
const FALLBACK = '(?:[!)\\s]*(?:\\?\\?|\\|\\|)\\s*["\'`]([^"\'`\\n]*)["\'`])?';
/** `process.env.NAME`, `import.meta.env.NAME` or `env.NAME`, with the text it falls back on. */
const BY_DOT = new RegExp(`\\benv[!?]?\\.(${NAME})\\b${FALLBACK}`, 'g');
/** `env("NAME")`, `process.env['NAME']`, `os.environ.get('NAME', 'text')`, `os.Getenv("NAME")`, `env::var("NAME")`. */
const BY_QUOTE = new RegExp(
  `(?:[eE]nv|ENV|[eE]nviron|EnvironmentVariable)(?:(?:\\.|::)(?:get|fetch|str|string|url|db|require|required|var|var_os))?!?\\s*[([]\\s*["'\`](${NAME})["'\`](?:\\s*,\\s*["'\`]([^"'\`\\n]*)["'\`]|\\s*[)\\]]${FALLBACK})?`,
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
const SQLITE_BY_PATH = /["'`]([^"'`\s*$]+\.(?:db|db3|sqlite|sqlite3))["'`]/g;
const LEADS_OUT = /homedir|\bHOME\b|tmpdir|userInfo|appData|["'`][~/]/i;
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
  /** Whether it is read where only a database's address goes. */
  opens?: boolean;
  /** The Prisma schema that reads it, whose folder a SQLite path starts from. */
  schema?: string | undefined;
}

function readsIn(file: string, code: string): [string, Read][] {
  if (COMPOSE_FILE.test(file)) {
    return [...code.matchAll(IN_COMPOSE)].flatMap(([, name = '', fallback]) =>
      WHOLE.test(name) ? [[name, { file, fallback }] satisfies [string, Read]] : [],
    );
  }
  const reads: [string, Read][] = [BY_DOT, BY_QUOTE].flatMap(pattern =>
    [...code.matchAll(pattern)].map(([, name = '', ...rest]): [string, Read] => [name, { file, fallback: rest.find(Boolean) }]),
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
  return reads.map(([name, read]) => [name, { ...read, opens: WHOLE.test(name) || PIECE.test(name) }]);
}

/** The code of an app's own: what its lanes run, less its tests and the scripts that make a lane's data. */
class AppCode {
  private readonly source: DataSource;
  private readonly inGit: boolean;

  constructor(source: DataSource) {
    this.source = source;
    this.inGit = fs.existsSync(path.join(source.top, '.git'));
  }

  private has(file: string): boolean {
    const { home, scripts, without } = this.source;
    const shown = home !== '' && file.startsWith(`${home}/`) ? file.slice(home.length + 1) : file;
    if (TEST_FILE.test(shown) || TEST_CODE.test(`/${shown}`) || /(?:^|\/)\.[^/]+\//.test(shown)) return false;
    return !scripts.has(file) && !without.some(dir => file.startsWith(`${dir}/`));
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

  /** The folder a path in the code starts from, as the text before it on its line says. */
  startOf(file: string, before: string): string {
    const beside = file.endsWith('.prisma') || /__dirname|import\.meta|__file__/.test(before);
    const up = before.match(/["'`]\.\.["'`]/g) ?? [];
    return path.resolve(this.source.top, beside ? path.dirname(file) : this.source.home, ...up.map(() => '..'));
  }
}

/** The variables that tell the app which data to use, and the SQLite file its code opens by path. */
export function appData(source: DataSource): AppData {
  const { top, home } = source;
  const code = new AppCode(source);
  const set = settingsIn(source.envDirs);
  const read = new Map<string, Read>();
  for (const start of source.starts) {
    for (const [, name = ''] of start.matchAll(TAKEN_AT_START)) read.set(name, { file: CONFIG_FILE });
    for (const [, name = '', double, single, bare = ''] of start.matchAll(GIVEN_AT_START)) {
      const given = { value: double ?? single ?? bare, file: CONFIG_FILE, dir: path.join(top, home), root: top };
      set.set(name, [...(set.get(name) ?? []), given]);
    }
  }
  const byPath: { file: string; own: boolean }[] = [];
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
    for (const { index, 1: value = '' } of text.matchAll(SQLITE_BY_PATH)) {
      const before = text.slice(text.lastIndexOf('\n', index) + 1, index);
      const at = look(value, code.startOf(file, before), top);
      if (at.data) byPath.push({ file, own: at.own && !LEADS_OUT.test(before) });
    }
  }

  const looksAt = (name: string): Look[] => {
    const { fallback, file = '', schema } = read.get(name) ?? {};
    const seen = set.get(name);
    if (!seen) return fallback === undefined ? [] : [look(fallback, code.startOf(file, ''), top)];
    return seen.map(({ value, dir, root }) =>
      look(value, schema === undefined ? dir : path.join(root, path.dirname(schema)), root),
    );
  };
  const variables = new Map<string, DataVariable>();
  const note = (name: string) => {
    const looks = looksAt(name);
    const file = read.get(name)?.file ?? set.get(name)?.[0]?.file ?? '';
    variables.set(name, { file, own: looks.length > 0 && looks.every(at => at.own) });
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
  const addresses = [...variables.keys()].filter(name => !PIECE.test(name)).flatMap(valuesOf);
  const pieces = unsure.filter(name => !variables.has(name) && PIECE.test(name) && !FOR_THE_IMAGE.test(name));
  for (const names of Map.groupBy(pieces, pieceOf).values()) {
    const said = names.filter(name => !name.endsWith('PORT')).flatMap(valuesOf);
    const restated = addresses.some(address => said.every(value => address.includes(value)));
    if (!restated) names.forEach(note);
  }
  const [first] = byPath;
  return { variables, sqlite: first !== undefined && byPath.every(({ own }) => own) ? first.file : null };
}
