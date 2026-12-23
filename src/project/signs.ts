import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { scriptsOf, type Manifest } from './commands.ts';
import { GIT_TIMEOUT_MS, lines, readText, withoutComments } from './worktree.ts';

/** Where a project shows that it uses a database, or that people sign in to it, each as a clause naming the file. */
export interface Signs {
  database: string[];
  signin: string[];
}

/** A service's start command, and the folder it runs in, relative to the top of the repository. */
export interface Running {
  folder: string;
  start: string;
}

export interface SignSource {
  top: string;
  /** The app's folder, relative to `top`. */
  home: string;
  files: readonly string[];
  /** Every package.json of the project by its path from the top. */
  manifests: ReadonlyMap<string, Manifest>;
  runs: readonly Running[];
  /** The folders whose env files the app reads, in this worktree and in the others. */
  envDirs: readonly string[];
  /** Whether to read the project's code for variable names too, which takes seconds of CPU in a large repository. */
  code: boolean;
}

const DATA_WORDS =
  'DATABASE|DATABASES|DB|SQL|POSTGRES|POSTGRESQL|TIMESCALE|COCKROACH|COCKROACHDB|MYSQL|MARIADB|MSSQL|SQLSERVER|ORACLE|ORACLEDB|JDBC|SQLITE|DUCKDB|MONGO|MONGODB|REDIS|VALKEY|KV|MEMCACHED|SUPABASE|TURSO|LIBSQL|NEON|PLANETSCALE|UPSTASH|XATA|FAUNA|FAUNADB|CONVEX|FIREBASE|FIRESTORE|DATASTORE|SPANNER|BIGQUERY|SNOWFLAKE|DYNAMODB|DYNAMO|COSMOS|COSMOSDB|CLICKHOUSE|INFLUX|INFLUXDB|ELASTIC|ELASTICSEARCH|OPENSEARCH|MEILI|MEILISEARCH|TYPESENSE|ALGOLIA|PINECONE|QDRANT|WEAVIATE|CASSANDRA|SCYLLA|COUCHDB|COUCHBASE|NEO4J|SURREAL|SURREALDB|RABBITMQ|AMQP|KAFKA|NATS|S3|BUCKET|MINIO|APPWRITE|POCKETBASE';
const API_NAME =
  '(NEXT_PUBLIC_|VITE_|PUBLIC_|NUXT_PUBLIC_|NUXT_|REACT_APP_|GATSBY_|VUE_APP_|EXPO_PUBLIC_)?(API|BACKEND|GRAPHQL)_(BASE_)?(URL|URI|HOST|ORIGIN|ENDPOINT)';
const SIGNIN_WORDS = 'AUTH|AUTH0|NEXTAUTH|CLERK|SESSION|JWT|OAUTH|COGNITO|KEYCLOAK|OKTA|WORKOS|KINDE|LOGTO';
const DATA_NAME = `([A-Z0-9]+_)*(${DATA_WORDS})(_[A-Z0-9]+)*|([A-Z0-9]+_)*CONN(ECTION)?(_)?(STRING|STR|URL|URI)|DSN|PG(HOST|DATABASE|USER|PORT)|${API_NAME}`;
const SIGNIN_NAME = `([A-Z0-9]+_)*(${SIGNIN_WORDS})(_[A-Z0-9]+)+`;
const READS_DATA = new RegExp(`^(?:${DATA_NAME})$`);
const READS_SIGNIN = new RegExp(`^(?:${SIGNIN_NAME})$`);

const DATA_PACKAGES =
  /^(?:@prisma\/.+|level|slonik|tedious|kysely|sequelize|typeorm|objection|bookshelf|waterline|mongoose|monk|iovalkey|convex|firebase(?:-admin)?|@firebase\/.+|@supabase\/.+|@neondatabase\/.+|@planetscale\/.+|@upstash\/.+|@xata\.io\/.+|@electric-sql\/.+|@vercel\/(?:kv|blob|edge-config)|@payloadcms\/.+|payload|@strapi\/.+|@directus\/.+|@keystone-6\/.+|@medusajs\/.+|@adonisjs\/lucid|@databases\/.+|@google-cloud\/(?:firestore|datastore|bigquery|bigtable|spanner|storage|pubsub)|@azure\/(?:cosmos|data-tables|storage-.+|service-bus)|@aws-sdk\/(?:client|lib)-(?:dynamodb|s3|sqs|rds.*)|@algolia\/.+|algoliasearch|meilisearch|typesense|@pinecone-database\/.+|@qdrant\/.+|weaviate.*|chromadb|appwrite|node-appwrite|pocketbase|bull(?:mq)?|bee-queue|agenda|pg-boss|graphile-worker|kafkajs|amqplib|amqp-connection-manager|nats|memjs|nano|@?gel|edgedb|instantdb|@instantdb\/.+|@triplit\/.+|@zenstackhq\/.+|snowflake-sdk)$/;
/** A package named after a database, whoever makes it, such as `pg-promise`, `@acme/db` or `connect-redis`. */
const NAMED_AFTER_DATA =
  /(?:^|[-/@._])(?:prisma|drizzle|knex|mikro-orm|orm|db|database|databases|sql|nosql|pg|pgvector|postgres|postgresql|mysql2?|mariadb|mssql|oracledb|sqlite3?|libsql|duckdb|mongo|mongodb|i?o?redis|valkey|memcached|dynamo|dynamodb|dynamoose|firestore|cassandra|scylla|couchdb|couchbase|pouchdb|lowdb|nedb|leveldb|lmdb|rocksdb|neo4j|arangojs|arangodb|surrealdb|rethinkdb|faunadb|influxdb|influx|clickhouse|elasticsearch|opensearch)(?:$|[-/._])/;
/** Packages those names also fit that hold no data the lanes could share. */
const HOLDS_NONE =
  /^(?:mime-db|caniuse-db|@types\/.+|(?:@[^/]+\/)?(?:eslint|prettier|babel|vite|rollup|postcss)[-/].+|node-sql-parser|sql-formatter|sql-template-strings|expo-sqlite|@op-engineering\/op-sqlite|react-native-.*sqlite.*)$/;
const DATA_COMMAND =
  /(?:^|[\s"'/])(?:prisma|drizzle-kit|knex|typeorm|sequelize(?:-cli)?|mikro-orm|supabase|convex|firebase|turso|psql|mysql|mongosh?|redis-(?:server|cli)|migrate|db-migrate|node-pg-migrate)(?=$|[\s"':])/;
/** How code or a script names a database it opens. */
const DATA_ADDRESS =
  '(postgres(ql)?|mysql2?|mariadb|mongodb([+]srv)?|rediss?|mssql|sqlserver|libsql|neo4j([+]s+c?)?|bolt|amqps?|clickhouse|cockroachdb|couchdb):/|jdbc:[a-z]+|(node|bun):sqlite|DatabaseSync';
const SIGNIN_PACKAGES =
  /^(?:next-auth|@auth\/.+|@clerk\/.+|passport|passport-.+|lucia|better-auth|iron-session|@supabase\/(?:ssr|auth-.+)|@auth0\/.+|@kinde-oss\/.+|@workos-inc\/.+|express-session|jsonwebtoken|bcrypt(?:js)?|argon2|@logto\/.+|keycloak-js|oidc-client-ts|react-oidc-context|@nestjs\/(?:passport|jwt)|nuxt-auth-utils)$/;
const DATA_FILE =
  /(?:^|\/)(?:[^/]+\.prisma|drizzle\.config\.[cm]?[jt]s|knexfile\.[cm]?[jt]s|ormconfig\.\w+|supabase\/config\.toml|convex\/[^/]+\.[jt]s|firebase\.json|firestore\.rules|[^/]+\.(?:sql|sqlite3?|db|duckdb))$/;
const SIGNIN_FILE = /(?:^|\/)\(?(?:log-?in|sign-?in|auth)\)?(?:[./].*)?\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const IS_ADDRESS = new RegExp(`^(?:${DATA_ADDRESS})$`);
const FOUND_IN_CODE = new RegExp(`^(.*?):([A-Z0-9_]+|${DATA_ADDRESS})$`);
const APP_IMAGE =
  /^(?:[\w.-]+\/)*(?:node|bun|deno|nginx|caddy|traefik|httpd|alpine|busybox|mailhog|mailpit|maildev|storybook)(?::|$)/;
const COMPOSE_FILE = /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/;
/** The files that say where a dev server sends the requests it doesn't answer itself. */
const PROXY_CONFIG =
  /(?:^|\/)(?:(?:vite|next|nuxt|astro|svelte|react-router|webpack|rspack|rsbuild|vue)\.config\.[cm]?[jt]s|proxy\.conf\.\w+|setupProxy\.[cm]?[jt]s)$/;
/** What follows a proxy's target, or a path that a shorter form gives one. */
const PROXIED = /\b(?:target|destination|proxy)["']?\s*[:=]\s*([^,\n]*)|["'`]\^?\/[^"'`\n]*["'`]\s*:\s*(["'`]https?:[^,\n]*)/g;
const SERVER = /https?:\/\/([^\s"'`/,;)}]+)/;
const THIS_MACHINE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::|$)/;
const TESTS = /(?:^|\/)(?:tests?|__tests__|e2e|fixtures|examples?|docs)\//;

/** Whether a file is a test, an example or a page of the docs, and no part of the app, which may be in such a folder itself. */
export function isTestFile(file: string, home: string): boolean {
  return TESTS.test(home !== '' && file.startsWith(`${home}/`) ? file.slice(home.length + 1) : file);
}

/** The servers that `file`, with this text, has the dev server of one of `runs` send requests to, by host. */
function serversIn(file: string, text: string, runs: readonly Running[]): string[] {
  const code = withoutComments(text);
  const rewrites = /\brewrites\b[\s\S]*?(?=\b(?:redirects|headers|webpack)\b|$)/.exec(code)?.[0] ?? '';
  const targets = [...(/(?:^|\/)next\.config\./.test(file) ? rewrites : code).matchAll(PROXIED)].map(m => m[1] ?? m[2] ?? '');
  const setTo = (name: string) => new RegExp(`\\b${name.replaceAll('$', '\\$')}\\s*=\\s*([^;\\n]*)`).exec(code)?.[1] ?? '';
  const hosts = targets.flatMap(target => {
    const value = [target, ...[...target.matchAll(/[A-Za-z_$][\w$]*/g)].map(([name]) => setTo(name))].find(one =>
      SERVER.test(one),
    );
    const host = SERVER.exec(value ?? '')?.[1]?.replace(/^.*@/, '') ?? '';
    const variable = /\benv(?:\.|\[["'])(\w+)/.exec(value ?? '')?.[1];
    const isGiven = variable !== undefined && (runs.length > 1 || runs.some(({ start }) => start.includes(variable)));
    const isLanes = THIS_MACHINE.test(host) && isGiven;
    return host === '' || host.includes('$') || isLanes ? [] : [host];
  });
  return [...new Set(hosts)];
}

/** The servers the app's dev server sends requests to, each as `[host, file]`: every lane's app sends them to the same ones. */
export function proxiedServers({ top, home, files, manifests, runs }: Omit<SignSource, 'envDirs' | 'code'>): [string, string][] {
  const inConfigs = files
    .filter(file => PROXY_CONFIG.test(file) && !isTestFile(file, home))
    .flatMap(file => serversIn(file, readText(path.join(top, file)), runs).map((host): [string, string] => [host, file]));
  const inManifests = [...manifests].flatMap(([file, { proxy }]) =>
    typeof proxy === 'string' ? serversIn(file, `proxy: ${proxy}`, runs).map((host): [string, string] => [host, file]) : [],
  );
  return [...inConfigs, ...inManifests];
}
const CODE = ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'astro', 'prisma'].map(ext => `.${ext}`);

const ENV_FILE = /^\.(?:env(?:\..+)?|dev\.vars)$/;
const ENV_EXAMPLE = /\.(?:example|sample|template|dist|defaults)$/;
const NOT_FOR_DEV = /\.(?:prod(?:uction)?|test|staging|preview|ci|vault|keys)(?:\.|$)/;

function allEnvFilesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter(name => ENV_FILE.test(name));
  } catch {
    return [];
  }
}

/** Whether a file of this name is one that an app reads its variables from by itself. */
export function isUsualEnvFile(name: string): boolean {
  return ENV_FILE.test(name) && !NOT_FOR_DEV.test(name);
}

function envFilesIn(dir: string): string[] {
  return allEnvFilesIn(dir).filter(isUsualEnvFile);
}

/** The variables an env file sets. Its values are never kept. */
function envNames(file: string): string[] {
  return [...readText(file).matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)(?:[ \t]*=|:[ \t])/gm)].flatMap(m =>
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

/**
 * Every variable name in the project's code that says it is about data or sign-in, and each kind of database address,
 * with a file that has it; and whether all the code was read.
 */
function namesInCode({ top, home, files }: CodeSource): { names: Map<string, string>; whole: boolean } {
  const names = new Map<string, string>();
  const note = (file: string, name: string) => {
    if (!names.has(name) && !isTestFile(file, home)) names.set(name, file);
  };
  if (!fs.existsSync(path.join(top, '.git'))) {
    const word = new RegExp(`\\b(?:${NAMES})\\b|\\b(?:${DATA_ADDRESS})`, 'g');
    for (const file of files.filter(f => CODE.some(ext => f.endsWith(ext)))) {
      for (const [name] of readText(path.join(top, file)).matchAll(word)) note(file, name);
    }
    return { names, whole: true };
  }
  const found = spawnSync(
    'git',
    [
      ...['-C', top, 'grep', '--untracked', '-I', '-w', '-o', '-E', '-e', NAMES, '-e', DATA_ADDRESS],
      ...['--', ...CODE.map(ext => `*${ext}`), ':(exclude)*node_modules/*', ':(exclude)*.yarn/*'],
    ],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  for (const line of lines(found.stdout)) {
    const [, file, name] = FOUND_IN_CODE.exec(line) ?? [];
    if (file !== undefined && name !== undefined) note(file, name);
  }
  return { names, whole: found.status === 0 || found.status === 1 };
}

type CodeSource = Pick<SignSource, 'top' | 'home' | 'files'>;

/** The kinds of address of a database that its code has, but for a file's, each with where it is. */
export function addressesInCode(source: CodeSource): string[] {
  const { names } = namesInCode(source);
  const others = [...names].filter(([name]) => IS_ADDRESS.test(name) && !/sqlite|DatabaseSync/i.test(name));
  return others.map(([name, file]) => `${asAddress(name)} in ${file}`);
}

const asAddress = (sign: string) => sign.replace(/:\/$/, '://');

export function projectSigns(source: SignSource): Signs {
  const { top, home, files, manifests } = source;
  const signs: Signs = { database: [], signin: [] };
  for (const [file, manifest] of manifests) {
    for (const name of dependencies(manifest)) {
      if (DATA_PACKAGES.test(name) || (NAMED_AFTER_DATA.test(name) && !HOLDS_NONE.test(name)))
        signs.database.push(`${name} in ${file}`);
      if (SIGNIN_PACKAGES.test(name)) signs.signin.push(`${name} in ${file}`);
    }
    for (const [script, command] of scriptsOf(manifest)) {
      const sign = new RegExp(`\\b(?:${DATA_NAME})(?==)|${DATA_ADDRESS}`).exec(command)?.[0] ?? DATA_COMMAND.exec(command)?.[0];
      if (sign !== undefined)
        signs.database.push(`${asAddress(sign.replace(/^[\s"'/]+/, ''))} in the ${script} script of ${file}`);
    }
  }
  for (const file of files) {
    if (isTestFile(file, home)) continue;
    if (DATA_FILE.test(file)) signs.database.push(file);
    if (SIGNIN_FILE.test(file)) signs.signin.push(file);
    if (COMPOSE_FILE.test(file)) {
      const images = [...readText(path.join(top, file)).matchAll(/^\s*(?:-\s*)?image:\s*["']?([^\s"'@]+)/gm)].flatMap(
        m => m[1] ?? [],
      );
      const image = images.find(name => !APP_IMAGE.test(name));
      if (image !== undefined) signs.database.push(`${image} in ${file}`);
    }
  }
  for (const [host, file] of proxiedServers(source)) signs.database.push(`requests to ${host} in ${file}`);
  const named = new Map<string, string>();
  for (const dir of source.envDirs) {
    for (const file of allEnvFilesIn(dir))
      for (const name of envNames(path.join(dir, file))) if (!named.has(name)) named.set(name, file);
  }
  const code = source.code ? namesInCode(source) : { names: new Map<string, string>(), whole: true };
  for (const [name, file] of code.names)
    if (!named.has(name) && (name.includes('_') || IS_ADDRESS.test(name))) named.set(name, file);
  for (const [name, file] of named) {
    if (READS_DATA.test(name) || IS_ADDRESS.test(name)) signs.database.push(`${asAddress(name)} in ${file}`);
    if (READS_SIGNIN.test(name) && !name.endsWith('_AUTH_TOKEN')) signs.signin.push(`${name} in ${file}`);
  }
  if (!code.whole) signs.database.push("up couldn't read all the code to tell");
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

const NAMES_API = new RegExp(`^(?:${API_NAME})$`);

/** Whether a variable's name says it is about data: a database, a cache, a queue or a service that keeps some. */
export function saysData(name: string): boolean {
  return READS_DATA.test(name) && !NAMES_API.test(name);
}

export { CODE, COMPOSE_FILE, ENV_EXAMPLE, envFilesIn };
