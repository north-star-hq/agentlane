import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserDriverName } from '../browser/kinds.ts';
import { BROWSER_SERVICES, DEFAULT_BROWSER_DRIVER } from '../browser/kinds.ts';
import { AGENT_BROWSER_RELEASE } from '../browser/release.ts';
import type { BuildCacheConfig } from '../cache/config.ts';
import { parseBuildCacheConfig } from '../cache/config.ts';
import type { Appearance, Coordinate } from '../devices/tools.ts';
import type { Platform } from '../devices/backend.ts';
import type { KeepAny } from '../devices/slim-android.ts';
import { CLI, CONFIG_FILE, ENV_PREFIX, FORMER, SCHEMA_FILE, TOOL } from '../name.ts';
import { ALL_ON_NAME, RESERVED_ON_NAMES } from '../on-names.ts';
import { listed } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import { explainApps } from './app-mistakes.ts';
import type { DATABASE_STATES, HOOK_NAMES, LAUNCH_MODES, PRECONDITION_STAGES, SETUP_PARTS, SETUP_STATES } from './schema.ts';
import {
  BUILT_IN_SERVICE_TYPES,
  DEFAULT_DIAL_VALUE,
  DEFAULT_READY_HOST,
  DEFAULT_READY_SECONDS,
  DEFAULT_SHARED_SECONDS,
  DEFAULT_TEARDOWN_SECONDS,
  DEFAULT_VARIANT,
  DEFAULT_WEB_PATH,
  PROJECT_PLATFORMS,
  projectSchema,
  WEB_PLATFORM,
} from './schema.ts';
import type { SchemaProblem } from './validate.ts';
import { SchemaValidator } from './validate.ts';

export type LaunchMode = (typeof LAUNCH_MODES)[number];
export type HookName = (typeof HOOK_NAMES)[number];
export type PreconditionStage = (typeof PRECONDITION_STAGES)[number];
export type ProjectPlatform = (typeof PROJECT_PLATFORMS)[number];
export type SetupPart = (typeof SETUP_PARTS)[number];
/** What a config says of each part of its setup that isn't finished. */
export type SetupMarks = Partial<Record<Exclude<SetupPart, 'database'>, (typeof SETUP_STATES)[number]>> & {
  /** The names are those of the variables, and of the SQLite files, whose data the lanes share on purpose. */
  database?: (typeof DATABASE_STATES)[number] | string[];
};

export interface DeviceConfig {
  type?: string;
  runtime?: string;
  strict?: boolean;
}

export interface AppConfig {
  platform: Platform;
  bundleId: string;
  scheme: string | null;
  launch: LaunchMode;
  bundler: string | null;
  variant: string;
  output: string | null;
  device: DeviceConfig;
}

/** What `app.ios` or `app.android` replaces when `up` runs for that platform. */
export interface PlatformAppConfig {
  bundleId?: string;
  output?: string;
  device?: DeviceConfig;
}

export type ReadyCheck =
  { kind: 'http'; host: string; path: string; status: number; body: string | null } | { kind: 'tcp'; host: string };

export interface ServiceConfig {
  name: string;
  type: string;
  ports: [number, number] | null;
  start: string;
  cwd: string;
  ready: ReadyCheck;
  timeoutMs: number;
  dial: { argument: string; value: string } | null;
  /** The platforms that need the service; null for every platform. */
  platforms: ProjectPlatform[] | null;
  /** The shared services it uses, by name. */
  needs: string[];
}

export interface Precondition {
  name: string;
  run: string;
  fix: string;
  before: PreconditionStage;
  platforms: ProjectPlatform[] | null;
}

export interface BrowserConfig {
  driver: BrowserDriverName;
  headed: boolean;
}

export interface WebAppConfig {
  service: string;
  path: string;
  browser: BrowserConfig;
}

export interface ResourceConfig {
  name: string;
  create: string;
  exports: string[];
  teardown: string;
  cwd: string;
  teardownTimeoutMs: number;
  /** The shared services it uses, by name. */
  needs: string[];
}

/** A server the lanes of one repository use together, declared under `shared`. */
export interface SharedServiceConfig {
  name: string;
  start: string;
  stop: string;
  ready: string;
  cwd: string;
  /** Bounds start, and then the wait for ready to pass. */
  timeoutMs: number;
}

/** One app of a config's `apps`: what a view for it has where a config with `app` and `web` has the project's. */
export interface ProjectApp extends Pick<ProjectConfig, 'baseApp' | 'platformApps' | 'web' | 'hooks' | 'buildCache'> {
  name: string;
}

export interface ProjectConfig {
  file: string;
  dir: string;
  /** Every app of the config's `apps`, in its order; empty for a config with `app` and `web`. */
  apps: ProjectApp[];
  /** The app of `apps` this view of the config is for; null for a config with `app` and `web`, and for the data alone. */
  appName: string | null;
  /**
   * The platform this view of the config is for: `up --platform`, else the app's platform, else web. Null for the view
   * of the project's data alone, which `up --no-app` brings up.
   */
  platform: ProjectPlatform | null;
  /** The mobile app, as `up` sees it on `platform` when that is a mobile platform. */
  app: AppConfig | null;
  platformApps: Partial<Record<Platform, PlatformAppConfig>>;
  baseApp: AppConfig | null;
  web: WebAppConfig | null;
  /** The services this view's app needs on `platform`: all but those for other platforms and the bundlers only other apps use. */
  services: ServiceConfig[];
  /** Every service, whatever platform needs it. */
  allServices: ServiceConfig[];
  resources: ResourceConfig[];
  shared: SharedServiceConfig[];
  /** The project's hooks; in a view for an app of `apps`, the app's own in place of those it has. */
  hooks: Partial<Record<HookName, string>>;
  preconditions: Precondition[];
  hygiene: { location?: Coordinate; appearance?: Appearance };
  /** The features the lanes' simulators and emulators keep on besides the ones the app is seen to use. */
  simulator: { keep: KeepAny };
  buildCache: BuildCacheConfig | null;
  driver: { flows: string | null } | null;
  /** What is left to set up; null for a config that keeps no such list. */
  setup: SetupMarks | null;
}

/** The config as `up` sees it for a platform: the one it was loaded with, or the one `forPlatform` chose. */
export type PlatformConfig = ProjectConfig & { platform: ProjectPlatform };

/** The config as `up` sees it for a mobile platform. */
export type MobileConfig = ProjectConfig & { platform: Platform; app: AppConfig };

export function asMobile(config: ProjectConfig): MobileConfig | null {
  const { app, platform } = config;
  return app !== null && platform !== null && platform !== WEB_PLATFORM ? { ...config, app, platform } : null;
}

export class ProjectConfigError extends Error {
  readonly file: string;
  readonly problems: readonly SchemaProblem[];

  constructor(file: string, problems: readonly SchemaProblem[]) {
    const shown = problems.slice(0, 6).map(p => `  ${p.path || '/'} ${p.message}\n    (schema: ${p.schemaPath})`);
    const more = problems.length > shown.length ? [`  ... and ${String(problems.length - shown.length)} more`] : [];
    super(`${file} is not a valid ${CONFIG_FILE}:\n${[...shown, ...more].join('\n')}`);
    this.name = 'ProjectConfigError';
    this.file = file;
    this.problems = problems;
  }
}

const validator = new SchemaValidator(projectSchema);

interface RawService {
  type: string;
  ports?: [number, number];
  start: string;
  cwd?: string;
  ready: { kind: 'http'; path: string; status?: number; body?: string; host?: string } | { kind: 'tcp'; host?: string };
  timeoutSeconds?: number;
  dial?: { argument: string; value?: string };
  platforms?: ProjectPlatform[];
  needs?: string[];
}

interface RawResource {
  create: string;
  exports?: string[];
  teardown: string;
  cwd?: string;
  teardownTimeoutSeconds?: number;
  needs?: string[];
}

interface RawShared {
  start: string;
  stop: string;
  ready: string;
  cwd?: string;
  timeoutSeconds?: number;
}

interface RawWeb {
  service?: string;
  path?: string;
  browser?: { driver?: BrowserDriverName; headed?: boolean };
}

interface RawApp {
  platform: Platform;
  bundleId: string;
  scheme?: string;
  launch: LaunchMode;
  bundler?: string;
  variant?: string;
  output?: string;
  device?: DeviceConfig;
  ios?: PlatformAppConfig;
  android?: PlatformAppConfig;
}

type OwnHooks = Partial<Record<HookName, string>>;
type RawPhoneApp = RawApp & { hooks?: OwnHooks; buildCache?: unknown };
type RawWebsite = RawWeb & { hooks?: OwnHooks };

interface RawConfig {
  web?: RawWeb;
  apps?: Record<string, RawPhoneApp | RawWebsite>;
  resources?: Record<string, RawResource>;
  shared?: Record<string, RawShared>;
  app?: RawApp;
  services?: Record<string, RawService>;
  hooks?: Partial<Record<HookName, string>>;
  preconditions?: { name: string; run: string; fix: string; before?: PreconditionStage; platforms?: ProjectPlatform[] }[];
  hygiene?: { location?: Coordinate; appearance?: Appearance };
  simulator?: { keep?: KeepAny };
  buildCache?: unknown;
  driver?: { flows?: string };
  setup?: SetupMarks;
}

function problem(pathText: string, message: string): SchemaProblem {
  return { path: pathText, schemaPath: '(cross-field rule)', message };
}

const RESERVED_EXPORTS = new Set(['LANG', 'LC_ALL']);

function isPhoneApp(app: RawPhoneApp | RawWebsite): app is RawPhoneApp {
  return 'platform' in app;
}

type NamedService = [string, RawService];

const metrosOf = (services: readonly NamedService[]) => services.filter(([, s]) => s.type === 'metro');

/** What is wrong with a phone app at `at` in the config, such as `app` or `apps.driver`, whose launch hook is `hook`. */
function phoneAppProblems(
  { platform, launch, bundler }: RawApp,
  at: string,
  hook: { at: string; own: string | undefined; other?: string | undefined },
  services: NamedService[],
): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const bundlerAt = `/${at.replace('.', '/')}/bundler`;
  if (launch === 'hook' && (hook.own ?? hook.other) === undefined) {
    const either = 'other' in hook ? ', here or in the top-level hooks' : '';
    problems.push(problem(hook.at, `is required when ${at}.launch is "hook"${either}`));
  }
  if (launch !== 'hook' && hook.own !== undefined) {
    problems.push(problem(hook.at, `is not used when ${at}.launch is "${launch}"; remove it, or set ${at}.launch to "hook"`));
  }
  const metro = metrosOf(services);
  const usual = 'other' in hook && (launch === 'hook' || metro.length > 1) ? undefined : metro[0];
  const bundlerService = bundler === undefined ? usual : services.find(([name]) => name === bundler);
  const missing = bundlerService?.[1].platforms?.filter(p => p === 'ios' || p === 'android') ?? null;
  if (bundlerService && missing !== null && !missing.includes(platform)) {
    problems.push(
      problem(
        `/services/${bundlerService[0]}/platforms`,
        `leaves out ${platform}, and the app loads its JavaScript from ${bundlerService[0]} there; add "${platform}"`,
      ),
    );
  }
  if (bundler !== undefined && !services.some(([name]) => name === bundler)) {
    problems.push(problem(bundlerAt, `names no service; the services are: ${services.map(([n]) => n).join(', ') || 'none'}`));
  }
  if (launch !== 'hook' && bundler === undefined) {
    if (metro.length !== 1) {
      problems.push(
        problem(
          bundlerAt,
          `is required: ${at}.launch "${launch}" loads the app from a bundler, and ${String(metro.length)} services have type metro; name one in ${at}.bundler`,
        ),
      );
    }
  }
  return problems;
}

/** What is wrong with a website at `at` in the config: `web`, or an app such as `apps.shop`. */
function websiteProblems(web: RawWeb, at: string, services: NamedService[]): SchemaProblem[] {
  const named = web.service;
  const serviceAt = `/${at.replace('.', '/')}/service`;
  const serving = services.find(([name, s]) => (named === undefined ? s.type === 'web' : name === named));
  if (serving?.[1].platforms && !serving[1].platforms.includes(WEB_PLATFORM)) {
    return [problem(`/services/${serving[0]}/platforms`, `leaves out web, and ${serving[0]} serves the web app; add "web"`)];
  }
  if (named !== undefined) {
    return services.some(([name]) => name === named)
      ? []
      : [problem(serviceAt, `names no service; the services are: ${services.map(([n]) => n).join(', ') || 'none'}`)];
  }
  const serves = services.filter(([, s]) => s.type === 'web');
  return serves.length === 1
    ? []
    : [
        problem(
          serviceAt,
          `is required: ${String(serves.length)} services have type web, and the web app is served by one; name it in ${at}.service`,
        ),
      ];
}

function appProblems(raw: RawConfig, services: NamedService[]): SchemaProblem[] {
  const launchHook = raw.hooks?.launch;
  if (raw.app) return phoneAppProblems(raw.app, 'app', { at: '/hooks/launch', own: launchHook }, services);
  if (raw.apps || launchHook === undefined) return [];
  return [problem('/hooks/launch', 'launches the mobile app, and there is no app')];
}

function webProblems(raw: RawConfig, services: NamedService[]): SchemaProblem[] {
  return raw.web ? [...websiteProblems(raw.web, 'web', services), ...browserProblems(raw.web, 'web')] : [];
}

function appsProblems({ app, web, apps, hooks }: RawConfig, services: NamedService[]): SchemaProblem[] {
  if (!apps) return [];
  const beside = [...(app ? ['app'] : []), ...(web ? ['web'] : [])];
  if (beside.length > 0) {
    const both = listed(beside);
    return [
      problem('/apps', `can't stand beside ${both}: a project uses app and web, or apps; move ${both} into apps, under a name`),
    ];
  }
  const entries = Object.entries(apps);
  const problems = entries.flatMap(([name, own]) => {
    const at = `apps.${name}`;
    if (RESERVED_ON_NAMES.includes(name)) {
      const means = name === ALL_ON_NAME ? 'means every phone and browser' : 'is the name of a platform';
      return [
        problem(`/apps/${name}`, `${means}, so no app can be called ${name}; name it for what it is, such as shop or driver`),
      ];
    }
    return isPhoneApp(own)
      ? phoneAppProblems(own, at, { at: `/apps/${name}/hooks/launch`, own: own.hooks?.launch, other: hooks?.launch }, services)
      : [...websiteProblems(own, at, services), ...browserProblems(own, at)];
  });
  const launchedByProject = entries.some(([, own]) => isPhoneApp(own) && own.launch === 'hook' && !own.hooks?.launch);
  if (hooks?.launch !== undefined && !launchedByProject) {
    problems.push(
      problem('/hooks/launch', 'runs for no app: none under apps has launch "hook" without a launch hook of its own'),
    );
  }
  return problems;
}

function browserProblems({ browser }: RawWeb, at: string): SchemaProblem[] {
  if (browser?.driver !== 'agent-browser' || browser.headed !== true) return [];
  return [
    problem(
      `/${at.replace('.', '/')}/browser/headed`,
      `can't be true with driver agent-browser: agent-browser ${AGENT_BROWSER_RELEASE.version} runs a window only on full Chrome, which it can't start on the lane's own debugging port; use driver playwright to watch the browser`,
    ),
  ];
}

function resourceProblems(raw: RawConfig): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const exporter = new Map<string, string>();
  for (const [name, resource] of Object.entries(raw.resources ?? {})) {
    (resource.exports ?? []).forEach((variable, i) => {
      const at = `/resources/${name}/exports/${String(i)}`;
      if (variable.startsWith(`${ENV_PREFIX}_`) || RESERVED_EXPORTS.has(variable)) {
        problems.push(problem(at, `${variable} is set by ${TOOL} itself; export it under another name`));
      }
      const first = exporter.get(variable);
      if (first !== undefined) problems.push(problem(at, `${variable} is exported by resource ${first} too; export it from one`));
      else exporter.set(variable, name);
    });
  }
  return problems;
}

function needsProblems(raw: RawConfig): SchemaProblem[] {
  const declared = Object.keys(raw.shared ?? {});
  const users: [string, { needs?: string[] }][] = [
    ...Object.entries(raw.resources ?? {}).map(([name, r]): [string, RawResource] => [`/resources/${name}`, r]),
    ...Object.entries(raw.services ?? {}).map(([name, s]): [string, RawService] => [`/services/${name}`, s]),
  ];
  const problems: SchemaProblem[] = [];
  for (const [at, user] of users) {
    (user.needs ?? []).forEach((name, i) => {
      if (declared.includes(name)) return;
      problems.push(
        problem(
          `${at}/needs/${String(i)}`,
          `${name} is not a shared service; declare it under shared, or name one of: ${declared.join(', ') || 'none'}`,
        ),
      );
    });
  }
  return problems;
}

function crossFieldProblems(raw: RawConfig): SchemaProblem[] {
  const services = Object.entries(raw.services ?? {});
  const problems: SchemaProblem[] = [];
  if (!raw.app && !raw.web && !raw.apps) {
    problems.push(problem('', 'declares no app: add app (a mobile app), web (a web app), or both, or apps (several, by name)'));
  }
  problems.push(
    ...appProblems(raw, services),
    ...webProblems(raw, services),
    ...appsProblems(raw, services),
    ...resourceProblems(raw),
    ...needsProblems(raw),
  );
  for (const [name, service] of services) {
    if (BROWSER_SERVICES.includes(name)) {
      problems.push(problem(`/services/${name}`, `${name} is the name of the lane's browser ports; name the service otherwise`));
    }
    const builtIn = (BUILT_IN_SERVICE_TYPES as readonly string[]).includes(service.type);
    if (builtIn && service.ports !== undefined) {
      problems.push(
        problem(`/services/${name}/ports`, `is not allowed for type ${service.type}, which uses the Mac's ${service.type} block`),
      );
    }
    if (!builtIn && service.ports === undefined) {
      problems.push(problem(`/services/${name}/ports`, `is required for type ${service.type}, which has no built-in port block`));
    }
    if (service.ports && service.ports[0] > service.ports[1]) {
      problems.push(problem(`/services/${name}/ports`, 'must be [first, last] with first <= last'));
    }
  }
  return problems;
}

function normalize(raw: RawConfig, file: string): PlatformConfig {
  const dir = path.dirname(file);
  const services = Object.entries(raw.services ?? {}).map(([name, s]): ServiceConfig => {
    const host = s.ready.host ?? DEFAULT_READY_HOST;
    return {
      name,
      type: s.type,
      ports: s.ports ?? null,
      start: s.start,
      cwd: path.resolve(dir, s.cwd ?? '.'),
      ready:
        s.ready.kind === 'http'
          ? { kind: 'http', host, path: s.ready.path, status: s.ready.status ?? 200, body: s.ready.body ?? null }
          : { kind: 'tcp', host },
      timeoutMs: (s.timeoutSeconds ?? DEFAULT_READY_SECONDS) * 1000,
      dial: s.dial ? { argument: s.dial.argument, value: s.dial.value ?? DEFAULT_DIAL_VALUE } : null,
      platforms: s.platforms ?? null,
      needs: s.needs ?? [],
    };
  });
  const { app } = raw;
  const baseApp = app ? appConfig(app, metros(services)[0] ?? null) : null;
  const platformApps = app ? platformAppsOf(app) : {};
  const web = raw.web ? webConfig(raw.web, services) : null;
  const platform = baseApp?.platform ?? WEB_PLATFORM;
  const config: PlatformConfig = {
    file,
    dir,
    apps: Object.entries(raw.apps ?? {}).map(([name, own]) => projectApp(name, own, raw, services)),
    appName: null,
    platform,
    app: baseApp && resolveApp(baseApp, platformApps, baseApp.platform),
    platformApps,
    baseApp,
    web,
    services: [],
    allServices: services,
    resources: Object.entries(raw.resources ?? {}).map(([name, r]) => ({
      name,
      create: r.create,
      exports: r.exports ?? [],
      teardown: r.teardown,
      cwd: path.resolve(dir, r.cwd ?? '.'),
      teardownTimeoutMs: (r.teardownTimeoutSeconds ?? DEFAULT_TEARDOWN_SECONDS) * 1000,
      needs: r.needs ?? [],
    })),
    shared: Object.entries(raw.shared ?? {}).map(([name, s]) => ({
      name,
      start: s.start,
      stop: s.stop,
      ready: s.ready,
      cwd: path.resolve(dir, s.cwd ?? '.'),
      timeoutMs: (s.timeoutSeconds ?? DEFAULT_SHARED_SECONDS) * 1000,
    })),
    hooks: { ...raw.hooks },
    preconditions: (raw.preconditions ?? []).map(p => ({
      name: p.name,
      run: p.run,
      fix: p.fix,
      before: p.before ?? 'claim',
      platforms: p.platforms ?? null,
    })),
    hygiene: { ...raw.hygiene },
    simulator: { keep: raw.simulator?.keep ?? [] },
    buildCache: raw.buildCache === undefined ? null : parseBuildCacheConfig(raw.buildCache),
    driver: raw.driver ? { flows: raw.driver.flows ?? null } : null,
    setup: raw.setup ? { ...raw.setup } : null,
  };
  const [first] = config.apps;
  return first ? viewOfApp(config, first) : { ...config, services: servicesFor(config, [platform]) };
}

const metros = (services: readonly ServiceConfig[]) => services.filter(s => s.type === 'metro').map(s => s.name);

function appConfig(app: RawApp, metro: string | null): AppConfig {
  return {
    platform: app.platform,
    bundleId: app.bundleId,
    scheme: app.scheme ?? null,
    launch: app.launch,
    bundler: app.bundler ?? metro,
    variant: app.variant ?? DEFAULT_VARIANT,
    output: app.output ?? null,
    device: deviceOf(app.device),
  };
}

function platformAppsOf({ ios, android }: RawApp): Partial<Record<Platform, PlatformAppConfig>> {
  return { ...(ios ? { ios } : {}), ...(android ? { android } : {}) };
}

function webConfig(web: RawWeb, services: readonly ServiceConfig[]): WebAppConfig {
  return {
    service: web.service ?? services.find(s => s.type === 'web')?.name ?? '',
    path: web.path ?? DEFAULT_WEB_PATH,
    browser: {
      driver: web.browser?.driver ?? DEFAULT_BROWSER_DRIVER,
      headed: web.browser?.headed ?? false,
    },
  };
}

function projectApp(name: string, own: RawPhoneApp | RawWebsite, raw: RawConfig, services: readonly ServiceConfig[]): ProjectApp {
  const hooks = { ...raw.hooks, ...own.hooks };
  const cache = (value: unknown, where: string) => (value === undefined ? null : parseBuildCacheConfig(value, where));
  if (!isPhoneApp(own)) {
    return { name, baseApp: null, platformApps: {}, web: webConfig(own, services), hooks, buildCache: null };
  }
  return {
    name,
    baseApp: appConfig(own, own.launch === 'hook' ? null : (metros(services)[0] ?? null)),
    platformApps: platformAppsOf(own),
    web: null,
    hooks,
    buildCache: cache(own.buildCache, `apps.${name}.buildCache`) ?? cache(raw.buildCache, 'buildCache'),
  };
}

function deviceOf(raw: DeviceConfig | undefined): DeviceConfig {
  const device: DeviceConfig = {};
  if (raw?.type !== undefined) device.type = raw.type;
  if (raw?.runtime !== undefined) device.runtime = raw.runtime;
  if (raw?.strict !== undefined) device.strict = raw.strict;
  return device;
}

function resolveApp(base: AppConfig, platformApps: Partial<Record<Platform, PlatformAppConfig>>, platform: Platform): AppConfig {
  const own = platformApps[platform];
  return {
    ...base,
    platform,
    bundleId: own?.bundleId ?? base.bundleId,
    output: own?.output ?? base.output,
    device: own?.device ? deviceOf(own.device) : base.device,
  };
}

/** Whether a service is a bundler that only other apps of `apps` than this view's load from. */
export function isOthersBundler({ apps, baseApp, web }: ProjectConfig, service: string): boolean {
  return service !== baseApp?.bundler && service !== web?.service && apps.some(app => app.baseApp?.bundler === service);
}

/**
 * The services this view's apps need on `platforms`: every one that isn't for other platforms only, and isn't a bundler
 * that only other apps of `apps` use.
 */
export function servicesFor(config: ProjectConfig, platforms: readonly ProjectPlatform[]): ServiceConfig[] {
  return config.allServices.filter(
    s => !isOthersBundler(config, s.name) && (s.platforms === null || s.platforms.some(p => platforms.includes(p))),
  );
}

/** Whether the project has a phone app, whichever app this view of its config is for. */
export function hasPhoneApp(config: ProjectConfig): boolean {
  return config.baseApp !== null || config.apps.some(app => app.baseApp !== null);
}

export function declaredPlatforms(config: ProjectConfig): ProjectPlatform[] {
  if (config.apps.length > 0) return PROJECT_PLATFORMS.filter(platform => config.apps.some(app => runsOn(app, platform)));
  const mobile: Platform[] = config.baseApp ? ['ios', 'android'] : [];
  return config.web ? [...mobile, WEB_PLATFORM] : mobile;
}

/** A call that leaves open which app of the config it means, or means one that isn't there or can't run where asked. */
export class NoSuchApp extends UsageError {
  /** The apps the call could mean, on a platform that several can run on; empty for any other mistake. */
  readonly fit: readonly ProjectApp[];

  /** What is wrong with the config or the call; the message says on top of it what the call left undone. */
  readonly problem: string;

  constructor(problem: string, fix: string, undone = '', fit: readonly ProjectApp[] = []) {
    super(`${problem}${undone}`, fix);
    this.name = 'NoSuchApp';
    this.problem = problem;
    this.fit = fit;
  }
}

const NOTHING_STARTED = ', so nothing was started';

const names = (apps: readonly ProjectApp[]) => listed(apps.map(app => app.name));

/** What a refusal over the config's apps says to run: a plain `up`, and what that brings up. */
function plainUp({ apps }: ProjectConfig): string {
  return `run ${CLI} up with no --platform, which brings up ${apps[0]?.name ?? ''}, the first app listed`;
}

/** The `up` for an app on a platform, whatever phones and browsers of others the lane has, by whatever names. */
function upOn(platform: ProjectPlatform, { name }: Pick<ProjectApp, 'name'>): string {
  return `${CLI} up --platform ${platform} --app ${name}`;
}

/**
 * The `up` for each of `apps`, for a call that has to say which it means: on `platform`, and under the name `on` when the
 * call gave its phone or browser one. Without either it goes by the app's name, for a lane with nothing by that name.
 */
export function upEach(apps: readonly ProjectApp[], platform?: ProjectPlatform, on?: string): string {
  const ups = apps.map(app => {
    if (platform !== undefined && on === undefined) return upOn(platform, app);
    const elsewhere = platform !== undefined && platform !== ownPlatform(app) ? ` --platform ${platform}` : '';
    return `${CLI} up${elsewhere} --on ${on ?? app.name}${on === undefined ? '' : ` --app ${app.name}`}`;
  });
  return ups.join(', or ');
}

/** What a refusal over an app that isn't there says to run: an `up` for those that run on `platform`, else a plain one. */
function upInstead(config: ProjectConfig, platform: ProjectPlatform | undefined): string {
  const fit = platform === undefined ? [] : config.apps.filter(app => canRun(config, app, platform));
  const [only, ...others] = fit;
  if (platform === undefined || !only) return plainUp(config);
  return others.length === 0
    ? `run ${CLI} up --platform ${platform}, which brings up ${only.name}`
    : `run ${upEach(fit, platform)}`;
}

/** What a refusal says when phone apps are for the other platform only: the line that says one runs on `platform` too. */
function addPlatform(config: ProjectConfig, apps: readonly ProjectApp[], platform: ProjectPlatform): string {
  const [only, ...others] = apps;
  const which = only && others.length === 0 ? only.name : `one of ${names(apps)}`;
  const at = only && others.length === 0 ? `apps.${only.name}` : 'that app under apps';
  return `if ${which} runs on ${platform} too, add "${platform}": {} to ${at} in ${CONFIG_FILE}, then run ${CLI} up --platform ${platform}; otherwise run ${CLI} up, which brings up ${config.apps[0]?.name ?? ''}`;
}

/** The same for one app that a call named: what opens that app on `platform`, and what opens it where it is for. */
function addOrMove(app: ProjectApp, platform: ProjectPlatform): string {
  return `if ${app.name} runs on ${platform} too, add "${platform}": {} to apps.${app.name} in ${CONFIG_FILE}, then run ${upOn(platform, app)}; otherwise run ${upOn(ownPlatform(app), app)}`;
}

/** Whether an app of `apps` runs on `platform`: a phone app on its own, and on the other when it has a block for it. */
export function runsOn({ web, baseApp, platformApps }: ProjectApp, platform: ProjectPlatform): boolean {
  if (platform === WEB_PLATFORM) return web !== null;
  return baseApp?.platform === platform || platformApps[platform] !== undefined;
}

/** Whether `app` can run on `platform`: a phone app that runs there can't where its bundler's platforms leave it out. */
function canRun({ allServices }: ProjectConfig, app: ProjectApp, platform: ProjectPlatform): boolean {
  const bundler = allServices.find(s => s.name === app.baseApp?.bundler);
  return runsOn(app, platform) && (!bundler?.platforms || bundler.platforms.includes(platform));
}

/** The apps of `apps` that can run on `platform`, or without any the first that is for it, whose refusal says what is wrong. */
function appsOn(config: ProjectConfig, platform: ProjectPlatform): ProjectApp[] {
  const able = config.apps.filter(app => canRun(config, app, platform));
  return able.length > 0 ? able : config.apps.filter(app => runsOn(app, platform)).slice(0, 1);
}

/** The platform an app of `apps` is opened on when none is named. */
function ownPlatform({ baseApp }: Pick<ProjectApp, 'baseApp'>): ProjectPlatform {
  return baseApp?.platform ?? WEB_PLATFORM;
}

function viewOfApp(config: ProjectConfig, { name, ...own }: ProjectApp, platform = ownPlatform(own)): PlatformConfig {
  return onPlatform({ ...config, ...own, appName: name }, platform);
}

/** The config as `up` sees it for one app of its `apps`, on `platform` or on the app's own. */
export function forApp(config: ProjectConfig, name: string, platform?: ProjectPlatform): PlatformConfig {
  const app = config.apps.find(a => a.name === name);
  if (!app) {
    const has = config.apps.length > 0 ? `its apps are ${names(config.apps)}` : 'it has no apps';
    const usual = platform === undefined || platform === config.platform;
    const fix = config.apps.length > 0 ? upInstead(config, platform) : `run ${CLI} up${usual ? '' : ` --platform ${platform}`}`;
    throw new NoSuchApp(`${config.file} lists no app ${name}; ${has}`, fix);
  }
  if (platform !== undefined && !runsOn(app, platform)) {
    if (app.baseApp && platform !== WEB_PLATFORM) {
      throw new NoSuchApp(
        `${name} in ${config.file} is for ${app.baseApp.platform} only, not for ${platform}`,
        addOrMove(app, platform),
      );
    }
    const kind = app.web ? 'a website, so it runs in a browser and' : 'a phone app, so it runs on ios or android and';
    throw new NoSuchApp(`${name} in ${config.file} is ${kind} not on ${platform}`, `run ${upOn(ownPlatform(app), app)}`);
  }
  return viewOfApp(config, app, platform);
}

/**
 * The config as `up` sees it for one platform: app.ios or app.android replace the app's fields they name. A platform
 * the config declares no app for is refused, and so is one that several apps of its `apps` can run on. `on` is the name
 * the call gave its phone or browser, for the refusal to repeat.
 */
export function forPlatform(config: ProjectConfig, platform: ProjectPlatform, on?: string): PlatformConfig {
  if (config.apps.length === 0) return onPlatform(config, platform);
  const [app, ...others] = appsOn(config, platform);
  if (app && others.length === 0) return viewOfApp(config, app, platform);
  if (app) {
    throw new NoSuchApp(
      `${platform} fits several apps in ${config.file}, ${names([app, ...others])}`,
      `run ${upEach([app, ...others], platform, on)}`,
      NOTHING_STARTED,
      [app, ...others],
    );
  }
  const phones = platform === WEB_PLATFORM ? [] : config.apps.filter(a => a.baseApp !== null);
  if (phones.length > 0) {
    throw new NoSuchApp(
      `${config.file} lists no app for ${platform}: ${names(phones)} ${phones.length === 1 ? 'is' : 'are'} for ${platform === 'ios' ? 'android' : 'ios'} only`,
      addPlatform(config, phones, platform),
      NOTHING_STARTED,
    );
  }
  throw new NoSuchApp(
    `${config.file} lists no ${platform === WEB_PLATFORM ? 'website' : 'phone app'}, only ${names(config.apps)}`,
    plainUp(config),
    NOTHING_STARTED,
  );
}

/**
 * The config for what a lane was brought up for: a platform, and the name its record has for the app there. A config with
 * `app` and `web` has one app for each platform, whatever the record says; with `apps` and no name, it is the only one
 * that fits.
 */
export function viewFor(
  config: ProjectConfig,
  { platform, app }: { platform: ProjectPlatform; app: string | null },
): PlatformConfig {
  return config.apps.length === 0 || app === null ? forPlatform(config, platform) : forApp(config, app, platform);
}

/** The same, or null for no config and for one that has no such app any more. */
export function viewOrNull(
  config: ProjectConfig | null,
  up: { platform: ProjectPlatform; app: string | null },
): PlatformConfig | null {
  try {
    return config && viewFor(config, up);
  } catch (error) {
    if (error instanceof NoSuchApp) return null;
    throw error;
  }
}

function onPlatform(config: ProjectConfig, platform: ProjectPlatform): PlatformConfig {
  const services = servicesFor(config, [platform]);
  if (platform === WEB_PLATFORM) {
    if (!config.web) {
      throw new NoSuchApp(
        `${config.file} declares no web app`,
        `add a web block naming the service that serves it, or run ${CLI} up --platform ${config.baseApp?.platform ?? 'ios'}`,
      );
    }
    return { ...config, platform, app: null, services };
  }
  if (!config.baseApp) {
    throw new NoSuchApp(
      `${config.file} declares no mobile app, only a web app`,
      `run ${CLI} up --platform ${WEB_PLATFORM}, or add an app block for ${platform}`,
    );
  }
  const { bundler } = config.baseApp;
  if (bundler !== null && !services.some(s => s.name === bundler)) {
    throw new NoSuchApp(
      `the app loads its JavaScript from ${bundler}, and ${bundler}'s platforms in ${config.file} leave out ${platform}`,
      `add "${platform}" to services.${bundler}.platforms, or run ${CLI} up --platform ${config.baseApp.platform}`,
    );
  }
  return { ...config, platform, app: resolveApp(config.baseApp, config.platformApps, platform), services };
}

/**
 * The config as `up --no-app` sees it: the project's data alone, for no platform, with no app, web app or service to
 * run. Its resources, shared services, hooks and preconditions stay.
 */
export function withoutApp(config: ProjectConfig): ProjectConfig {
  const ofFirst = config.apps.length > 0 ? { baseApp: null, platformApps: {} } : {};
  return { ...config, ...ofFirst, appName: null, platform: null, app: null, web: null, services: [] };
}

/**
 * The config a lane's phone or browser was brought up with: for its platform, while the config still declares that
 * platform, and the project's data alone for a lane `up --no-app` made (`platform` null). With `apps`, it is for the app
 * its record names, and the project's data alone once the config lists that app no more: another app's values would be
 * wrong.
 */
export function loadLaneConfig(
  file: string,
  platform: ProjectPlatform | null | undefined,
  app: string | null = null,
): ProjectConfig {
  const loaded = loadProjectConfig(file);
  if (platform === null) return withoutApp(loaded);
  if (platform === undefined) return loaded;
  if (loaded.apps.length === 0) return declaredPlatforms(loaded).includes(platform) ? forPlatform(loaded, platform) : loaded;
  try {
    return viewFor(loaded, { platform, app });
  } catch (error) {
    if (error instanceof NoSuchApp) return withoutApp(loaded);
    throw error;
  }
}

export function parseProjectConfig(raw: unknown, file: string): PlatformConfig {
  const problems = validator.validate(raw);
  if (problems.length > 0) throw new ProjectConfigError(file, explainApps(problems));
  const typed = raw as RawConfig;
  const crossField = crossFieldProblems(typed);
  if (crossField.length > 0) throw new ProjectConfigError(file, crossField);
  return normalize(typed, file);
}

export function loadProjectConfig(file: string): PlatformConfig {
  if (path.basename(file) === FORMER.configFile) throw formerConfigError(file);
  const text = fs.readFileSync(file, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ProjectConfigError(file, [{ path: '', schemaPath: '(JSON syntax)', message: (error as Error).message }]);
  }
  return parseProjectConfig(raw, file);
}

function gitTop(dir: string): string | null {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return result.status === 0 ? fs.realpathSync(result.stdout.trim()) : null;
}

/** The nearest config at or above `start`, under this version's name or 0.2.x's, within the git worktree. */
export function findConfigFile(start: string): string | null {
  let dir = fs.realpathSync(start);
  const stop = gitTop(dir);
  for (;;) {
    for (const name of [CONFIG_FILE, FORMER.configFile]) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (dir === stop || parent === dir) return null;
    dir = parent;
  }
}

export function formerConfigError(file: string): UsageError {
  return new UsageError(
    `${file} is a 0.2.x config; ${TOOL} reads ${CONFIG_FILE}`,
    `rename it to ${CONFIG_FILE}, point its "$schema" at ${SCHEMA_FILE}, and rename the ${FORMER.envPrefix}_ variables in it and in the scripts it runs to ${ENV_PREFIX}_ (${FORMER.envPrefix}_CLAIM is ${ENV_PREFIX}_LANE now); the CHANGELOG's 0.3.0 section lists every rename`,
  );
}

/** The nearest config at or above `start`; 0.2.x's config there is refused with the renames it needs. */
export function findProjectConfig(start: string): string | null {
  const found = findConfigFile(start);
  if (found !== null && path.basename(found) === FORMER.configFile) throw formerConfigError(found);
  return found;
}
