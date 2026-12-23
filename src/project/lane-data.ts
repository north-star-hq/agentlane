import path from 'node:path';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { ENV_PREFIX, TOOL } from '../name.ts';
import { listed, some } from '../registry/format.ts';
import type { ProjectConfig, SetupMarks } from './config.ts';
import { appData, pieceOf, type AppData, type DataLead } from './data-variables.ts';
import type { PlacedPackage } from './install.ts';
import { addressesInCode, projectSigns, type Running, type Signs } from './signs.ts';

/** The files that make up the app some services run, in the repository their config is in. */
export interface AppFiles {
  top: string;
  /** The config's folder, relative to `top`. */
  home: string;
  files: readonly string[];
  /** Whether `files` are all of them. */
  whole: boolean;
  packages: readonly PlacedPackage[];
  runs: readonly Running[];
  /** The repository's other apps, relative to `top`, which no lane of this config starts. */
  without: readonly string[];
  /** The folders whose env files the app reads, in this worktree and in the others. */
  envDirs: readonly string[];
}

/** The signs of data and of a sign-in an app shows, also in its code where `code` says so, which takes seconds in a large one. */
export function signsOf({ top, home, files, packages, runs, envDirs }: AppFiles, code = false): Signs {
  const manifests = new Map(packages.map(p => [path.posix.join(p.folder, 'package.json'), p.manifest]));
  return projectSigns({ top, home, files, manifests, runs, envDirs, code });
}

/** The folders of apps no lane runs, less those whose package goes into an app the lanes do run. */
function notRun({ top, packages, without }: AppFiles): string[] {
  const names = new Map(without.map(folder => [folder, jsonObjectAt(path.join(top, folder, 'package.json'))]));
  const uses = (manifest: Record<string, unknown> | null, name: unknown) =>
    typeof name === 'string' && Object.keys((manifest?.dependencies as object | undefined) ?? {}).includes(name);
  const run = packages.map(({ manifest }) => manifest as Record<string, unknown>);
  for (const manifest of run) {
    for (const [folder, other] of names) {
      if (other === null || !uses(manifest, other.name)) continue;
      run.push(other);
      names.delete(folder);
    }
  }
  return [...names.keys()];
}

/** What leads an app to data. `scripts` are the files that make and reset a lane's data, which are no part of the app. */
export function dataOf(app: AppFiles, scripts: ReadonlySet<string>): AppData {
  const { leads, whole } = appData({ ...app, without: notRun(app), scripts });
  return { leads: new Map([...leads].filter(([name]) => !name.startsWith(`${ENV_PREFIX}_`))), whole: whole && app.whole };
}

/** A project as far as its data goes: what its config says of it, and its app, read when it is first asked for. */
export interface DataProject {
  config: Pick<ProjectConfig, 'resources'> & { setup: SetupMarks | null };
  app: () => AppFiles;
  data: () => AppData;
  /** The signs of its app, those in its code too where `code` says so. */
  signs: (code: boolean) => Signs;
}

/** What leads each lane to data of its own, by where it gets it, and what doesn't, or can't be seen to. */
interface Split {
  /** Clauses such as `each lane gets its own DATABASE_URL (resource db)`. */
  own: string[];
  ownNames: ReadonlySet<string>;
  left: [string, DataLead][];
}

/** What a lead leads to, as the end of `the lanes share`. */
export function place([name, { kind, file }]: readonly [string, DataLead]): string {
  switch (kind) {
    case 'server':
      return `what ${name} keeps (${file} sends requests there)`;
    case 'env file':
      return `what ${file} sets (${TOOL} hasn't read it)`;
    case 'binding':
      return `${name} (a Cloudflare binding in ${file})`;
    default:
      return `${name} (in ${file})`;
  }
}

export function split({ config, data }: DataProject): Split {
  const { leads: all } = data();
  const leads = [...all];
  const isVariable = (name: string) => all.get(name)?.kind === 'variable';
  const given = config.resources.flatMap(({ name, exports }) => exports.filter(isVariable).map(e => [e, name] as const));
  const names = new Set<string>(given.map(([name]) => name));
  const pieces = new Set([...names].map(pieceOf));
  const here = leads.filter(([name, { reach }]) => reach === 'own' && !names.has(name));
  const byResource = given.map(([name, resource]) => `${name} (resource ${resource})`);
  const inWorktree = here.map(lead => `${lead[1].kind === 'variable' ? 'SQLite file for ' : ''}${place(lead)}`);
  return {
    own: [
      ...(byResource.length === 0 ? [] : [`each lane gets its own ${listed(byResource)}`]),
      ...(inWorktree.length === 0 ? [] : [`each worktree has its own ${listed(inWorktree)}`]),
    ],
    ownNames: new Set([...names, ...here.map(([name]) => name)]),
    left: leads.filter(([name, { kind, reach }]) => {
      const piece = kind === 'variable' ? pieceOf(name) : null;
      return reach !== 'own' && !names.has(name) && (piece === null || !pieces.has(piece));
    }),
  };
}

/** Whether a sign of a database can be one of SQLite, by its first word. */
const MAY_BE_SQLITE =
  /^(?!\S*(?:pg|postgres|mysql|maria|mongo|redis|neon|planetscale|mssql))\S*(?:sqlite|libsql|prisma|drizzle|knex|typeorm|sequelize|kysely|mikro-orm|objection|migrat|\.sql|\.db)/i;

/** What gives each lane its own of what `open` leads to; undefined where only the project can say. */
function separate(open: readonly (readonly [string, DataLead])[]): string | undefined {
  const of = (kind: DataLead['kind']) => listed(open.flatMap(([name, lead]) => (lead.kind === kind ? [name] : [])));
  const [variables, files, bindings] = [of('variable'), of('file'), of('binding')];
  const ways = [
    ...(variables === '' ? [] : [`give each lane its own with a resource that exports ${variables}`]),
    ...(files === '' ? [] : [`have the app open ${files} by a variable such as DATABASE_PATH, which a resource exports`]),
    ...(bindings === '' ? [] : [`run ${bindings} in the worktree, as wrangler dev does without "remote" and --persist-to`]),
  ];
  return ways.length === 0 ? undefined : ways.join(', and ');
}

/** What the project's files show: that `agentlane` found nothing more to do, or what is missing and, where it's known, the fix. */
export type Evidence = { finished: string } | { missing: string; finish?: string | undefined; otherwise?: string };

const SIGNS_SHOWN = 3;
const SETTLES = `set setup.database to "none" if the lanes share no data, as when each has its own already, or to the variables whose data they share on purpose, as in ["DATABASE_URL"]`;

/** Whether each lane has its own of the data the app uses, as far as the project's files tell. */
export function ownData(project: DataProject): Evidence {
  const { setup, resources } = project.config;
  const agreed = Array.isArray(setup?.database) ? setup.database : [];
  const { own, left } = split(project);
  const though = own.length === 0 ? '' : `, though ${own.join(', and ')}`;
  const open = left.filter(([name]) => !agreed.includes(name));
  if (open.length > 0) {
    const [shared, unclear] = [true, false].map(known =>
      open.filter(([, { reach }]) => (reach === 'shared') === known).map(place),
    );
    const list = JSON.stringify([...agreed, ...open.map(([name]) => name)]);
    return {
      missing: `${[
        ...(shared?.length ? [`the lanes still share ${listed(shared)}`] : []),
        ...(unclear?.length ? [`${TOOL} can't tell whether the lanes share ${listed(unclear)}`] : []),
      ].join(', and ')}${though}`,
      finish: separate(open),
      otherwise: `list what the lanes share on purpose, and what isn't the app's data, as setup.database: ${list}, which up and doctor then say every time${shared?.length ? '' : `; or set it to "none" if the lanes share no data`}`,
    };
  }
  const { leads, whole } = project.data();
  if (!whole) return { missing: `${TOOL} couldn't read all of the project's files to tell${though}`, otherwise: SETTLES };
  const byWorktree = resources.length === 0;
  const seen = [...leads.values()].some(({ kind }) => kind === 'variable');
  if (seen || (own.length > 0 && project.signs(false).database.every(sign => MAY_BE_SQLITE.test(sign)))) {
    const others = byWorktree ? addressesInCode(project.app()) : [];
    if (others.length === 0) return { finished: `${own.join(', and ')}; ${TOOL} found no other data the lanes share` };
    return { missing: `${behind(others)}${though}`, otherwise: SETTLES };
  }
  if (byWorktree && own.length === 0 && setup?.database === undefined) {
    const signs = project.signs(true).database;
    if (signs.length === 0) return { finished: `${TOOL} found no data the lanes share` };
    return { missing: behind(signs), otherwise: SETTLES };
  }
  const exporting = resources.filter(resource => resource.exports.length > 0);
  const named = listed(exporting.map(({ name, exports }) => `${name} (${exports.join(', ')})`));
  const unsure = exporting.length === 0 ? '' : `, so not whether ${named} is it`;
  return {
    missing: `${TOOL} can't tell which variable the app reads for its data${unsure}: no env file or code of the app names one it knows${though}`,
    otherwise: SETTLES,
  };
}

const behind = (signs: readonly string[]) =>
  `${TOOL} can't tell whether the lanes share the data behind ${some(signs, SIGNS_SHOWN)}`;

/** What `up` puts in a new config about the app's data, and says of it. */
export interface DataGuess {
  /** Undefined where nothing says that the lanes share any. */
  mark: 'open' | undefined;
  value: string;
  from: string;
}

const LOOKED_IN = 'the dependencies, scripts, env files, compose files and code';

/** What `up` says of the data of an app it works out a config for, from the reading `doctor` gives of it from then on. */
export function guessData(app: AppFiles, signs: Signs): DataGuess {
  const data = dataOf(app, new Set());
  const project: DataProject = {
    config: { resources: [], setup: {} },
    app: () => app,
    data: () => data,
    signs: code => (code ? signs : signsOf(app)),
  };
  const found = ownData(project);
  if ('finished' in found) return { mark: undefined, value: found.finished, from: `looked in ${LOOKED_IN}` };
  const leads = split(project).left.map(([name, { kind, file }]) =>
    kind === 'server'
      ? `requests to ${name} in ${file}`
      : kind === 'env file'
        ? `${file}, which up hasn't read`
        : `${name} in ${file}`,
  );
  const why = signs.database.length > 0 ? signs.database : leads;
  return { mark: 'open', value: 'lanes may share one', from: some(why, SIGNS_SHOWN) };
}
