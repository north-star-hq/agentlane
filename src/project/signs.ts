import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import type { Manifest } from './scripts.ts';
import { GIT_TIMEOUT_MS, lines, readText } from './worktree.ts';

/** Where a project shows that it uses a database, or that people sign in to it, each as a clause naming the file. */
export interface Signs {
  database: string[];
  signin: string[];
}

export interface SignSource {
  top: string;
  files: readonly string[];
  /** Every package.json of the project by its path from the top. */
  manifests: ReadonlyMap<string, Manifest>;
  /** The folders whose env files the app reads, in this worktree and in the others. */
  envDirs: readonly string[];
  /** Whether to read the project's code for variable names too, which takes seconds of CPU in a large repository. */
  code: boolean;
}

const DATA_WORDS =
  'DATABASE|DB|POSTGRES|POSTGRESQL|MYSQL|MARIADB|MONGO|MONGODB|REDIS|VALKEY|SUPABASE|TURSO|LIBSQL|NEON|UPSTASH|CONVEX|FIREBASE|FIRESTORE|DYNAMODB|CLICKHOUSE|ELASTICSEARCH|NEO4J|SQLITE|APPWRITE|POCKETBASE';
const API_NAME =
  '(NEXT_PUBLIC_|VITE_|PUBLIC_|NUXT_PUBLIC_|NUXT_|REACT_APP_|GATSBY_|VUE_APP_)?(API|BACKEND|GRAPHQL)_(BASE_)?(URL|URI|HOST|ORIGIN|ENDPOINT)';
const SIGNIN_WORDS = 'AUTH|AUTH0|NEXTAUTH|CLERK|SESSION|JWT|OAUTH|COGNITO|KEYCLOAK|OKTA|WORKOS|KINDE|LOGTO';
const DATA_NAME = `([A-Z0-9]+_)*(${DATA_WORDS})(_[A-Z0-9]+)*|PG(HOST|DATABASE|USER|PORT)|${API_NAME}`;
const SIGNIN_NAME = `([A-Z0-9]+_)*(${SIGNIN_WORDS})(_[A-Z0-9]+)+`;
const READS_DATA = new RegExp(`^(?:${DATA_NAME})$`);
const READS_SIGNIN = new RegExp(`^(?:${SIGNIN_NAME})$`);

const DATA_PACKAGES =
  /^(?:prisma|@prisma\/.+|drizzle-orm|pg|postgres|mysql2?|mongoose|mongodb|i?o?redis|knex|sequelize|typeorm|kysely|better-sqlite3|sqlite3|sqlite|@libsql\/.+|@supabase\/.+|@neondatabase\/.+|@planetscale\/.+|@upstash\/.+|firebase|firebase-admin|convex|@electric-sql\/.+|@vercel\/(?:postgres|kv)|@mikro-orm\/.+|objection|@payloadcms\/db-.+|@aws-sdk\/(?:client|lib)-dynamodb|appwrite|pocketbase|@nestjs\/(?:typeorm|mongoose|sequelize))$/;
const SIGNIN_PACKAGES =
  /^(?:next-auth|@auth\/.+|@clerk\/.+|passport|passport-.+|lucia|better-auth|iron-session|@supabase\/(?:ssr|auth-.+)|@auth0\/.+|@kinde-oss\/.+|@workos-inc\/.+|express-session|jsonwebtoken|bcrypt(?:js)?|argon2|@logto\/.+|keycloak-js|oidc-client-ts|react-oidc-context|@nestjs\/(?:passport|jwt)|nuxt-auth-utils)$/;
const DATA_FILE =
  /(?:^|\/)(?:schema\.prisma|drizzle\.config\.[cm]?[jt]s|knexfile\.[cm]?[jt]s|ormconfig\.\w+|supabase\/config\.toml|convex\/schema\.[jt]s|firebase\.json|firestore\.rules)$/;
const SIGNIN_FILE = /(?:^|\/)\(?(?:log-?in|sign-?in|auth)\)?(?:[./].*)?\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const COMPOSE_FILE = /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/;
const DATA_IMAGE =
  /postg|timescale|pgvector|mysql|mariadb|mongo|redis|valkey|mssql|clickhouse|cockroach|elasticsearch|cassandra|couchdb|neo4j|dynamodb|minio/;
const APP_CONFIG =
  /(?:^|\/)(?:(?:vite|next|nuxt|astro|svelte|react-router|webpack|rsbuild|vue)\.config\.[cm]?[jt]s|proxy\.conf\.\w+)$/;
const LOCAL_SERVER = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+/;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|e2e|fixtures|examples?|docs)\//;
const CODE = ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'astro', 'prisma'].map(ext => `.${ext}`);

const ENV_FILE = /^\.(?:env(?:\..+)?|dev\.vars)$/;
const ENV_EXAMPLE = /\.(?:example|sample|template|dist|defaults)$/;
const NOT_FOR_DEV = /\.(?:prod(?:uction)?|test|staging|preview|ci|vault|keys)(?:\.|$)/;

function envFilesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter(name => ENV_FILE.test(name) && !NOT_FOR_DEV.test(name));
  } catch {
    return [];
  }
}

/** The variables an env file sets. Its values are never kept. */
function envNames(file: string): string[] {
  return [...readText(file).matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=/gm)].flatMap(m =>
    m[1] === undefined ? [] : [m[1]],
  );
}

function dependencies(manifest: Manifest): string[] {
  return ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap(field => {
    const listed = manifest[field];
    return typeof listed === 'object' && listed !== null ? Object.keys(listed) : [];
  });
}

const NAMES = `${DATA_NAME}|${SIGNIN_NAME}`;

/** Every variable name in the project's code that says it is about data or sign-in, with a file that has it. */
function namesInCode(top: string, files: readonly string[]): Map<string, string> {
  const names = new Map<string, string>();
  const note = (file: string, name: string) => {
    if (!names.has(name) && !TEST_FILE.test(file)) names.set(name, file);
  };
  if (!fs.existsSync(path.join(top, '.git'))) {
    const word = new RegExp(`\\b(?:${NAMES})\\b`, 'g');
    for (const file of files.filter(f => CODE.some(ext => f.endsWith(ext)))) {
      for (const [name] of readText(path.join(top, file)).matchAll(word)) note(file, name);
    }
    return names;
  }
  const found = spawnSync(
    'git',
    [
      ...['-C', top, 'grep', '--untracked', '-I', '-w', '-o', '-E', '-e', NAMES],
      ...['--', ...CODE.map(ext => `*${ext}`), ':(exclude)*node_modules/*'],
    ],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  for (const line of lines(found.stdout)) {
    const [, file, name] = /^(.*):([A-Z0-9_]+)$/.exec(line) ?? [];
    if (file !== undefined && name !== undefined) note(file, name);
  }
  return names;
}

export function projectSigns(source: SignSource): Signs {
  const { top, files, manifests } = source;
  const signs: Signs = { database: [], signin: [] };
  for (const [file, manifest] of manifests) {
    for (const name of dependencies(manifest)) {
      if (DATA_PACKAGES.test(name)) signs.database.push(`${name} in ${file}`);
      if (SIGNIN_PACKAGES.test(name)) signs.signin.push(`${name} in ${file}`);
    }
  }
  for (const file of files) {
    if (TEST_FILE.test(file)) continue;
    if (DATA_FILE.test(file)) signs.database.push(file);
    if (SIGNIN_FILE.test(file)) signs.signin.push(file);
    if (COMPOSE_FILE.test(file)) {
      const image = [...readText(path.join(top, file)).matchAll(/^\s*image:\s*["']?([^\s"'@]+)/gm)].find(m =>
        DATA_IMAGE.test(m[1] ?? ''),
      );
      if (image) signs.database.push(`${image[1] ?? ''} in ${file}`);
    }
    if (APP_CONFIG.test(file)) {
      const server = LOCAL_SERVER.exec(readText(path.join(top, file)))?.[0];
      if (server !== undefined) signs.database.push(`requests to ${server} in ${file}`);
    }
  }
  const named = new Map<string, string>();
  for (const dir of source.envDirs) {
    for (const file of envFilesIn(dir))
      for (const name of envNames(path.join(dir, file))) if (!named.has(name)) named.set(name, file);
  }
  if (source.code) for (const [name, file] of namesInCode(top, files)) if (!named.has(name)) named.set(name, file);
  for (const [name, file] of named) {
    if (READS_DATA.test(name)) signs.database.push(`${name} in ${file}`);
    if (READS_SIGNIN.test(name) && !name.endsWith('_AUTH_TOKEN')) signs.signin.push(`${name} in ${file}`);
  }
  return signs;
}

export interface MissingEnvFile {
  /** Where the worktree lacks it. */
  file: string;
  /** The copy another worktree of the repository has, or the example this one has. */
  from: string;
  example: boolean;
}

/**
 * The env files the app's folders lack here: those another worktree has, the main checkout's first, and a `.env` no
 * worktree has while the project ships an example of it.
 */
export function missingEnvFiles(top: string, dirs: readonly string[], others: readonly string[]): MissingEnvFile[] {
  const missing: MissingEnvFile[] = [];
  for (const dir of new Set(dirs)) {
    const here = envFilesIn(path.join(top, dir));
    const elsewhere = new Map<string, string>();
    for (const other of others) {
      for (const name of envFilesIn(path.join(other, dir))) {
        if (!ENV_EXAMPLE.test(name) && !here.includes(name) && !elsewhere.has(name))
          elsewhere.set(name, path.join(other, dir, name));
      }
    }
    for (const [name, from] of elsewhere) missing.push({ file: path.join(top, dir, name), from, example: false });
    const example = here.find(name => ENV_EXAMPLE.test(name));
    if (example !== undefined && elsewhere.size === 0 && here.every(name => ENV_EXAMPLE.test(name))) {
      missing.push({
        file: path.join(top, dir, example.replace(ENV_EXAMPLE, '')),
        from: path.join(top, dir, example),
        example: true,
      });
    }
  }
  return missing;
}

/** What marks a variable that a test or a CI job reads in place of the app's own. */
const FOR_TESTS = /(?:^|_)(?:TESTS?|TESTING|E2E|CI)(?:_|$)/;
/** What a variable about data ends in when it says how to use a database and not which one it is. */
const NOT_WHICH =
  /(?:^PG|_)(?:USER|USERNAME|PASS|PASSWORD|PWD|KEY|TOKEN|SECRET|CERT|CA|SSL|SSLMODE|TLS|DRIVER|DIALECT|TYPE|PROVIDER|ADAPTER|VERSION|REGION|ENABLED|DEBUG|LOG|LOGS|LOGGING|POOL|SIZE|MAX|MIN|LIMIT|COUNT|RETRIES|TTL|MS|SECONDS|TIMEOUT|EMAIL|DOMAIN|APP_ID|SENDER_ID|MEASUREMENT_ID)$/;
/** What a database's container image creates its first database from, which the app itself may never read. */
const FOR_THE_IMAGE = /^(?:POSTGRES_DB|MYSQL_DATABASE|MARIADB_DATABASE|MONGO_INITDB_DATABASE)$/;
const NAMES_API = new RegExp(`^(?:${API_NAME})$`);

export function saysWhichDatabase(name: string): boolean {
  return READS_DATA.test(name) && ![NAMES_API, FOR_TESTS, NOT_WHICH].some(other => other.test(name));
}

const OTHER_CODE = ['py', 'rb', 'go', 'rs', 'php', 'ex', 'exs', 'java', 'kt', 'cs'].map(ext => `.${ext}`);
const TEST_CODE = /(?:[._-](?:test|spec|e2e)|\/test_[^/]*)\.\w+$/;
/** `env.NAME`, or the name in quotes as what a call or an index is given: `env("NAME")`, `ENV['NAME']`, `config.get('NAME')`. */
const READ = /\benv[!?]?\.([A-Z][A-Z0-9_]*)\b|[([]\s*["'`]([A-Z][A-Z0-9_]*)["'`]/g;
const TAKEN_APART = /\{([^{}]*)\}\s*=\s*[\w.]*\benv\b/g;
const MAY_READ = ['env[!?]*[.][A-Z]', '[[(][[:space:]]*["\'`][A-Z]', '[}][[:space:]]*=[[:space:]]*[A-Za-z._]*env'];

function namesRead(code: string): string[] {
  const named = [...code.matchAll(READ)].map(m => m[1] ?? m[2] ?? '');
  const taken = [...code.matchAll(TAKEN_APART)].flatMap(m => (m[1] ?? '').match(/\b[A-Z][A-Z0-9_]*\b/g) ?? []);
  return [...named, ...taken].filter(name => name.includes('_') || name.startsWith('PG'));
}

function codeThatMayRead(top: string, files: readonly string[]): string[] {
  const exts = [...CODE, ...OTHER_CODE];
  if (!fs.existsSync(path.join(top, '.git'))) return files.filter(file => exts.includes(path.extname(file)));
  const found = spawnSync(
    'git',
    [
      ...['-C', top, 'grep', '--untracked', '-I', '-l', '-z', '-E', ...MAY_READ.flatMap(pattern => ['-e', pattern])],
      ...['--', ...exts.map(ext => `*${ext}`), ':(exclude)*node_modules/*'],
    ],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return lines(found.stdout, '\0');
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
}

/** The variables that tell the app which database to use, each with a file that reads or sets it. */
export function dataVariables({ top, files, home, envDirs, without, scripts }: DataSource): Map<string, string> {
  const found = new Map<string, string>();
  const note = (name: string, file: string) => {
    if (saysWhichDatabase(name) && !found.has(name)) found.set(name, file);
  };
  const isApp = (file: string) => {
    const shown = home !== '' && file.startsWith(`${home}/`) ? file.slice(home.length + 1) : file;
    if (TEST_FILE.test(shown) || TEST_CODE.test(`/${shown}`) || /(?:^|\/)\.[^/]+\//.test(shown)) return false;
    return !scripts.has(file) && !without.some(dir => file.startsWith(`${dir}/`));
  };
  for (const file of codeThatMayRead(top, files).filter(isApp))
    for (const name of namesRead(readText(path.join(top, file)))) note(name, file);
  for (const dir of envDirs)
    for (const file of envFilesIn(dir))
      for (const name of envNames(path.join(dir, file))) if (!FOR_THE_IMAGE.test(name)) note(name, file);
  return found;
}
