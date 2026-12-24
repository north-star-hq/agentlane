import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  declaredPlatforms,
  findProjectConfig,
  forApp,
  forPlatform,
  loadLaneConfig,
  loadProjectConfig,
  parseProjectConfig,
  ProjectConfigError,
} from '../../src/project/config.ts';
import { UsageError } from '../../src/registry/refusal.ts';
import { projectSchema, schemaText } from '../../src/project/schema.ts';
import { SchemaValidator } from '../../src/project/validate.ts';
import { tempDir } from '../support/fakes.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const EXAMPLE = path.join(ROOT, 'examples', 'expo-app', 'agentlane.json');

interface Service {
  type: string;
  start: string;
  ready: Record<string, unknown>;
  dial?: Record<string, unknown>;
  ports?: number[];
  timeoutSeconds?: number;
  needs?: string[];
}

const APP = { platform: 'ios', bundleId: 'com.example.app', launch: 'dev-client' };
const METRO: Service = { type: 'metro', start: 'serve', ready: { kind: 'http', path: '/status' } };
const API: Service = { type: 'api', start: 'api', ready: { kind: 'tcp' }, dial: { argument: '-apiBaseUrl' } };
const WEB: Service = { type: 'web', start: 'next dev', ready: { kind: 'http', path: '/' } };
const DB = { create: 'make-db', exports: ['DATABASE_URL'], teardown: 'drop-db' };

function config(
  over: { app?: Record<string, unknown>; services?: Record<string, Service>; extra?: Record<string, unknown> } = {},
): Record<string, unknown> {
  return { app: { ...APP, ...over.app }, services: over.services ?? { metro: METRO, api: API }, ...over.extra };
}

function problemsOf(raw: unknown): { path: string; schemaPath: string; message: string }[] {
  try {
    parseProjectConfig(raw, '/project/agentlane.json');
  } catch (error) {
    assert.ok(error instanceof ProjectConfigError, String(error));
    return [...error.problems];
  }
  assert.fail('the config was accepted');
}

test("the example app's config is valid and normalizes to the example's real commands", () => {
  const config = loadProjectConfig(EXAMPLE);
  assert.equal(config.dir, path.dirname(EXAMPLE));
  assert.deepEqual(config.app, {
    platform: 'ios',
    bundleId: 'com.example.expoapp',
    scheme: 'expoexample',
    launch: 'dev-client',
    bundler: 'metro',
    variant: 'Debug',
    output: null,
    device: {},
  });
  const [metro, api] = config.services;
  assert.deepEqual(metro?.ready, {
    kind: 'http',
    host: '127.0.0.1',
    path: '/status',
    status: 200,
    body: 'packager-status:running',
  });
  assert.equal(metro.timeoutMs, 120_000);
  assert.deepEqual(api?.dial, { argument: '-apiBaseUrl', value: 'http://localhost:{port}' });
  assert.equal(api.cwd, config.dir);
  assert.deepEqual(
    config.preconditions.map(p => [p.name, p.before]),
    [
      ['CocoaPods is installed', 'claim'],
      ['node_modules is installed', 'build'],
    ],
  );
  const inputs = config.buildCache?.inputs ?? [];
  assert.deepEqual(inputs[1], { kind: 'command', run: 'node scripts/native-deps.mjs' });
  assert.deepEqual(inputs[4], { kind: 'command', run: 'pod --version', platforms: ['ios'] });
  assert.deepEqual(config.driver, { flows: '.maestro' });
});

test('the committed schema file is the one the code validates with', () => {
  const committed = fs.readFileSync(path.join(ROOT, 'schema', 'agentlane.schema.json'), 'utf8');
  assert.equal(committed, schemaText(), 'schema/agentlane.schema.json is stale: run pnpm run schema');
  const example = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8')) as { $schema: string };
  assert.equal(path.resolve(path.dirname(EXAMPLE), example.$schema), path.join(ROOT, 'schema', 'agentlane.schema.json'));
});

test('an invalid config is refused with the path of the bad field and the schema rule it broke', () => {
  const cases: [string, unknown, string, string, RegExp][] = [
    [
      'no app and no web app',
      {},
      '',
      '(cross-field rule)',
      /declares no app: add app \(a mobile app\), web \(a web app\), or both/,
    ],
    [
      'a web app with two web services and none named',
      { web: {}, services: { site: WEB, admin: WEB } },
      '/web/service',
      '(cross-field rule)',
      /2 services have type web/,
    ],
    [
      'a web app naming no service',
      { web: { service: 'site' }, services: { web: WEB } },
      '/web/service',
      '(cross-field rule)',
      /names no service; the services are: web/,
    ],
    [
      'a web path without a slash',
      { web: { path: 'admin' }, services: { web: WEB } },
      '/web/path',
      '#/$defs/web/properties/path/pattern',
      /must match/,
    ],
    [
      'a resource without a teardown',
      config({ extra: { resources: { db: { create: 'make-db' } } } }),
      '/resources/db/teardown',
      '#/$defs/resource/required',
      /is required/,
    ],
    [
      'a resource exporting a toolkit variable',
      config({ extra: { resources: { db: { ...DB, exports: ['AGENTLANE_API_PORT'] } } } }),
      '/resources/db/exports/0',
      '(cross-field rule)',
      /AGENTLANE_API_PORT is set by agentlane itself/,
    ],
    [
      'two resources exporting one variable',
      config({ extra: { resources: { db: DB, replica: { ...DB, exports: ['DATABASE_URL'] } } } }),
      '/resources/replica/exports/0',
      '(cross-field rule)',
      /DATABASE_URL is exported by resource db too/,
    ],
    [
      'an export name that is not a variable name',
      config({ extra: { resources: { db: { ...DB, exports: ['database-url'] } } } }),
      '/resources/db/exports/0',
      '#/$defs/resource/properties/exports/items/pattern',
      /must match/,
    ],
    [
      'a launch hook without a mobile app',
      { web: {}, services: { web: WEB }, hooks: { launch: 'open' } },
      '/hooks/launch',
      '(cross-field rule)',
      /launches the mobile app, and there is no app/,
    ],
    [
      'unknown launch mode',
      config({ app: { launch: 'deeplink' } }),
      '/app/launch',
      '#/$defs/app/properties/launch/enum',
      /must be one of "dev-client", "bundler-pin", "hook"/,
    ],
    [
      'status as text',
      config({ services: { metro: { ...METRO, ready: { kind: 'http', path: '/status', status: '200' } }, api: API } }),
      '/services/metro/ready/status',
      '#/$defs/httpReady/properties/status/type',
      /must be an integer/,
    ],
    ['a misspelled top-level field', config({ extra: { hook: {} } }), '/hook', '#/additionalProperties', /is not a known field/],
    [
      'an upper-case service name',
      config({ services: { metro: METRO, API } }),
      '/services/API',
      '#/properties/services/propertyNames/pattern',
      /must match/,
    ],
    [
      'an unknown ready kind',
      config({ services: { metro: METRO, api: { ...API, ready: { kind: 'udp' } } } }),
      '/services/api/ready',
      '#/$defs/service/properties/ready/oneOf',
      /allowed shapes/,
    ],
    [
      'a dial argument without a dash',
      config({ services: { metro: METRO, api: { ...API, dial: { argument: 'apiBaseUrl' } } } }),
      '/services/api/dial/argument',
      '#/$defs/service/properties/dial/properties/argument/pattern',
      /must match/,
    ],
    [
      'a dial value without {port}',
      config({ services: { metro: METRO, api: { ...API, dial: { argument: '-apiBaseUrl', value: 'http://localhost:8080' } } } }),
      '/services/api/dial/value',
      '#/$defs/service/properties/dial/properties/value/pattern',
      /must match/,
    ],
    [
      'a mark for the database that isn’t one, nor a list of variables',
      config({ extra: { setup: { database: 'hosted' } } }),
      '/setup/database',
      '#/$defs/setup/properties/database/oneOf/0/enum',
      /must be one of "open", "none", "later", "shared", not "hosted"/,
    ],
    [
      'an unknown cache platform',
      config({ extra: { buildCache: { inputs: [{ kind: 'command', run: 'x', platforms: ['web'] }], cacheableVariants: [] } } }),
      '/buildCache/inputs/0/platforms/0',
      '#/properties/buildCache/properties/inputs/items/oneOf/1/properties/platforms/items/enum',
      /must be one of "ios", "android", not "web"/,
    ],
    [
      'an unknown simulator feature',
      config({ extra: { simulator: { keep: ['pus'] } } }),
      '/simulator/keep/0',
      '#/$defs/features/items/enum',
      /must be one of "push", .*, not "pus"/,
    ],
    [
      'an unknown cache input kind',
      config({ extra: { buildCache: { inputs: [{ kind: 'glob', paths: ['x'] }], cacheableVariants: [] } } }),
      '/buildCache/inputs/0',
      '#/properties/buildCache/properties/inputs/items/oneOf',
      /must match one of the 2 allowed shapes/,
    ],
    [
      'ports for a built-in type',
      config({ services: { metro: METRO, api: { ...API, ports: [41500, 41519] } } }),
      '/services/api/ports',
      '(cross-field rule)',
      /not allowed for type api/,
    ],
    [
      'a custom type without ports',
      config({ services: { metro: METRO, api: API, admin: { type: 'admin', start: 'x', ready: { kind: 'tcp' } } } }),
      '/services/admin/ports',
      '(cross-field rule)',
      /required for type admin/,
    ],
    [
      'a launch hook without launch "hook"',
      config({ extra: { hooks: { launch: 'open' } } }),
      '/hooks/launch',
      '(cross-field rule)',
      /not used when app.launch is "dev-client"/,
    ],
    [
      'launch "hook" without a launch hook',
      config({ app: { launch: 'hook' } }),
      '/hooks/launch',
      '(cross-field rule)',
      /is required/,
    ],
    [
      'a dev-client launch with no bundler service',
      config({ services: { api: API } }),
      '/app/bundler',
      '(cross-field rule)',
      /0 services have type metro/,
    ],
    [
      'a bundler that names no service',
      config({ app: { bundler: 'packager' } }),
      '/app/bundler',
      '(cross-field rule)',
      /names no service/,
    ],
    [
      'app beside apps',
      config({ extra: { apps: { shop: {} } }, services: { metro: METRO, web: WEB } }),
      '/apps',
      '(cross-field rule)',
      /can't stand beside app/,
    ],
    ['no app in apps', { apps: {} }, '/apps', '#/properties/apps/minProperties', /lists no app/],
    [
      'an app called by a name of --on',
      { apps: { all: {} }, services: { web: WEB } },
      '/apps/all',
      '(cross-field rule)',
      /no app can be called all/,
    ],
    [
      'a website with a bundle id',
      { apps: { shop: { service: 'web', bundleId: 'com.example.shop' } }, services: { web: WEB } },
      '/apps/shop/bundleId',
      '#/$defs/website/additionalProperties',
      /shop has no platform, so it is a website/,
    ],
    [
      'a phone app without its platform, said once and not for each field',
      { apps: { rider: { bundleId: 'com.example.rider', launch: 'dev-client' } }, services: { metro: METRO } },
      '/apps/rider/platform',
      '#/$defs/website/additionalProperties',
      /is missing, .* add "platform": "ios" or "android"/,
    ],
    [
      'a phone app without launch',
      { apps: { rider: { platform: 'ios', bundleId: 'com.example.rider' } }, services: { metro: METRO } },
      '/apps/rider/launch',
      '#/$defs/phoneApp/required',
      /is required/,
    ],
    [
      'a setup hook in an app',
      { apps: { shop: { hooks: { setup: 'pnpm install' } } }, services: { web: WEB } },
      '/apps/shop/hooks/setup',
      '#/$defs/websiteHooks/additionalProperties',
      /move it to the top-level hooks/,
    ],
    [
      'an app launched by a hook that is nowhere',
      { apps: { rider: { ...APP, launch: 'hook' } }, services: {} },
      '/apps/rider/hooks/launch',
      '(cross-field rule)',
      /is required when apps\.rider\.launch is "hook", here or in the top-level hooks/,
    ],
    [
      'an app that names none of two bundlers',
      { apps: { rider: APP }, services: { a: METRO, b: METRO } },
      '/apps/rider/bundler',
      '(cross-field rule)',
      /2 services have type metro; name one in apps\.rider\.bundler/,
    ],
    [
      'a website that names none of two web services',
      { apps: { shop: {} }, services: { shop: WEB, admin: WEB } },
      '/apps/shop/service',
      '(cross-field rule)',
      /name it in apps\.shop\.service/,
    ],
  ];
  for (const [name, raw, where, rule, message] of cases) {
    const problems = problemsOf(raw);
    const found = problems.find(p => p.path === where);
    assert.ok(found, `${name}: no problem at ${where}; got ${JSON.stringify(problems)}`);
    assert.equal(found.schemaPath, rule, `${name}: schema path`);
    assert.match(found.message, message, name);
  }
});

test('the refusal message names the file, the field and the schema rule', () => {
  assert.throws(
    () =>
      parseProjectConfig(config({ services: { metro: { ...METRO, timeoutSeconds: 0 }, api: API } }), '/project/agentlane.json'),
    (error: unknown) =>
      error instanceof ProjectConfigError &&
      error.message.startsWith('/project/agentlane.json is not a valid agentlane.json:\n') &&
      error.message.includes('/services/metro/timeoutSeconds must be more than 0') &&
      error.message.includes('(schema: #/$defs/service/properties/timeoutSeconds/exclusiveMinimum)'),
  );
});

test('a file that is not JSON is refused with the parser position', t => {
  const dir = tempDir('config-syntax');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'agentlane.json');
  fs.writeFileSync(file, '{ "app": { "platform": "ios", }\n');
  assert.throws(
    () => loadProjectConfig(file),
    (error: unknown) =>
      error instanceof ProjectConfigError &&
      error.problems[0]?.schemaPath === '(JSON syntax)' &&
      /position|line/.test(error.message),
  );
});

test('the config is found in this folder or above it, up to the top of the repository and no further', t => {
  const outer = tempDir('config-find');
  t.after(() => {
    fs.rmSync(outer, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(outer, 'agentlane.json'), '{}');
  const repo = path.join(outer, 'repo');
  const deep = path.join(repo, 'apps', 'mobile', 'src');
  fs.mkdirSync(deep, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  assert.equal(findProjectConfig(deep), null, 'a config outside the repository was used');
  fs.writeFileSync(path.join(repo, 'apps', 'mobile', 'agentlane.json'), '{}');
  assert.equal(findProjectConfig(deep), path.join(fs.realpathSync(repo), 'apps', 'mobile', 'agentlane.json'));
});

test('the validator refuses a schema keyword it does not implement, so the schema cannot outgrow it', () => {
  assert.deepEqual(new SchemaValidator(projectSchema).validate(config()), []);
  assert.throws(
    () => new SchemaValidator({ type: 'object', patternProperties: {} }).validate({}),
    /'patternProperties' .* is not supported/,
  );
});

test('forPlatform gives the app as up sees it on a platform: app.android or app.ios replace the fields they name', () => {
  const parsed = parseProjectConfig(
    config({
      app: {
        output: 'build/App.app',
        device: { type: 'iPhone 17' },
        android: { output: 'build/app.apk', device: { type: 'pixel_9', runtime: '36' } },
        ios: { bundleId: 'com.example.app.ios' },
      },
    }),
    '/project/agentlane.json',
  );
  assert.equal(parsed.app?.platform, 'ios');
  assert.equal(parsed.app.bundleId, 'com.example.app.ios');
  assert.equal(parsed.app.output, 'build/App.app');
  const android = forPlatform(parsed, 'android');
  assert.deepEqual(
    {
      platform: android.app?.platform,
      bundleId: android.app?.bundleId,
      output: android.app?.output,
      device: android.app?.device,
    },
    { platform: 'android', bundleId: 'com.example.app', output: 'build/app.apk', device: { type: 'pixel_9', runtime: '36' } },
  );
  assert.equal(forPlatform(android, 'ios').app?.bundleId, 'com.example.app.ios');
  assert.deepEqual(forPlatform(android, 'ios').app?.device, { type: 'iPhone 17' });

  const example = forPlatform(loadProjectConfig(EXAMPLE), 'android');
  assert.equal(example.app?.output, 'build/android/app-debug.apk');
  assert.deepEqual(
    example.preconditions.map(p => [p.name, p.platforms]),
    [
      ['CocoaPods is installed', ['ios']],
      ['node_modules is installed', null],
    ],
  );
});

test('app.android accepts only what differs per platform, and a precondition names real platforms', () => {
  assert.match(
    problemsOf(config({ app: { android: { launch: 'hook' } } }))
      .map(p => `${p.path} ${p.message}`)
      .join('\n'),
    /\/app\/android/,
  );
  assert.ok(
    problemsOf(config({ extra: { preconditions: [{ name: 'x', run: 'true', fix: 'y', platforms: ['windows'] }] } })).some(p =>
      p.path.startsWith('/preconditions/0/platforms'),
    ),
  );
});

test('a web-only config validates: no app, a web app served by its only web service, and the page to open', () => {
  const raw = {
    web: { path: '/admin' },
    services: { site: { ...WEB, cwd: 'apps/web' }, api: { type: 'api', start: 'api', ready: { kind: 'tcp' } } },
    hooks: { setup: 'pnpm install' },
    preconditions: [{ name: 'only for web', run: 'true', fix: 'none', platforms: ['web'] }],
  };
  assert.deepEqual(new SchemaValidator(projectSchema).validate(raw), []);
  const parsed = parseProjectConfig(raw, '/project/agentlane.json');
  assert.equal(parsed.platform, 'web');
  assert.equal(parsed.app, null);
  assert.deepEqual(parsed.web, { service: 'site', path: '/admin', browser: { driver: 'playwright', headed: false } });
  assert.deepEqual(declaredPlatforms(parsed), ['web']);
  assert.equal(forPlatform(parsed, 'web').platform, 'web');
  assert.throws(
    () => forPlatform(parsed, 'ios'),
    (error: unknown) => error instanceof UsageError && /declares no mobile app[\s\S]*up --platform web/.test(error.message),
  );
  assert.deepEqual(parseProjectConfig({ web: { service: 'api' }, services: raw.services }, '/p/agentlane.json').web, {
    service: 'api',
    path: '/',
    browser: { driver: 'playwright', headed: false },
  });
});

test('a config with both apps defaults to the mobile one, and forPlatform gives either', () => {
  const parsed = parseProjectConfig(
    config({ services: { metro: METRO, api: API, web: WEB }, extra: { web: {} } }),
    '/project/agentlane.json',
  );
  assert.equal(parsed.platform, 'ios');
  assert.deepEqual(declaredPlatforms(parsed), ['ios', 'android', 'web']);
  const web = forPlatform(parsed, 'web');
  assert.equal(web.platform, 'web');
  assert.equal(web.app, null);
  assert.equal(forPlatform(web, 'android').app?.platform, 'android');
  assert.throws(
    () => forPlatform(parseProjectConfig(config(), '/project/agentlane.json'), 'web'),
    (error: unknown) => error instanceof UsageError && error.message.includes('declares no web app'),
  );
});

test("the web app picks its browser driver, and a service's platforms limit the platforms it runs for", () => {
  const raw = config({
    services: {
      metro: { ...METRO, platforms: ['ios', 'android'] } as Service,
      api: API,
      web: { ...WEB, platforms: ['web'] } as Service,
    },
    extra: { web: { browser: { driver: 'agent-browser' } } },
  });
  assert.deepEqual(new SchemaValidator(projectSchema).validate(raw), []);
  const parsed = parseProjectConfig(raw, '/project/agentlane.json');
  assert.deepEqual(parsed.web?.browser, { driver: 'agent-browser', headed: false });
  const headed = config({ extra: { web: { browser: { headed: true } } }, services: { metro: METRO, web: WEB } });
  assert.deepEqual(parseProjectConfig(headed, '/project/agentlane.json').web?.browser, { driver: 'playwright', headed: true });
  assert.deepEqual(
    parsed.services.map(s => s.name),
    ['metro', 'api'],
  );
  assert.deepEqual(
    parsed.allServices.map(s => s.name),
    ['metro', 'api', 'web'],
  );
  assert.deepEqual(
    forPlatform(parsed, 'web').services.map(s => s.name),
    ['api', 'web'],
  );
  assert.deepEqual(
    forPlatform(parsed, 'android').services.map(s => s.name),
    ['metro', 'api'],
  );
  assert.deepEqual(parsed.services[0]?.platforms, ['ios', 'android']);
  assert.equal(parsed.services[1]?.platforms, null);

  assert.ok(
    problemsOf(config({ extra: { web: { browser: { driver: 'selenium' } } }, services: { metro: METRO, web: WEB } })).some(
      p => p.path === '/web/browser/driver',
    ),
  );
  assert.ok(
    problemsOf(
      config({ extra: { web: { browser: { driver: 'agent-browser', headed: true } } }, services: { metro: METRO, web: WEB } }),
    ).some(p => p.path === '/web/browser/headed' && p.message.includes('use driver playwright to watch the browser')),
  );
  assert.ok(
    problemsOf(config({ services: { metro: { ...METRO, platforms: ['android'] } as Service } })).some(
      p =>
        p.path === '/services/metro/platforms' &&
        p.message.includes('leaves out ios, and the app loads its JavaScript from metro there'),
    ),
  );
  assert.ok(
    problemsOf(config({ services: { metro: METRO, web: { ...WEB, platforms: ['ios'] } as Service }, extra: { web: {} } })).some(
      p => p.path === '/services/web/platforms' && p.message.includes('serves the web app'),
    ),
  );
  assert.ok(problemsOf(config({ services: { metro: METRO, browser: WEB } })).some(p => p.path === '/services/browser'));
  const iosOnly = parseProjectConfig(
    config({ services: { metro: { ...METRO, platforms: ['ios'] } as Service } }),
    '/project/agentlane.json',
  );
  assert.throws(
    () => forPlatform(iosOnly, 'android'),
    (error: unknown) => error instanceof UsageError && /metro's platforms in .* leave out android/.test(error.message),
  );
});

test('resources normalize in the order declared, with their folder, exports and teardown timeout', () => {
  const parsed = parseProjectConfig(
    config({
      extra: {
        resources: {
          pg: { create: 'start-pg', exports: ['PGPORT'], teardown: 'stop-pg', teardownTimeoutSeconds: 30 },
          db: { ...DB, cwd: 'apps/api' },
          cache: { create: 'mkdir cache', teardown: 'rm -rf cache' },
        },
      },
    }),
    '/project/agentlane.json',
  );
  assert.deepEqual(parsed.resources, [
    {
      name: 'pg',
      create: 'start-pg',
      exports: ['PGPORT'],
      teardown: 'stop-pg',
      cwd: '/project',
      teardownTimeoutMs: 30_000,
      needs: [],
    },
    {
      name: 'db',
      create: 'make-db',
      exports: ['DATABASE_URL'],
      teardown: 'drop-db',
      cwd: '/project/apps/api',
      teardownTimeoutMs: 120_000,
      needs: [],
    },
    {
      name: 'cache',
      create: 'mkdir cache',
      exports: [],
      teardown: 'rm -rf cache',
      cwd: '/project',
      teardownTimeoutMs: 120_000,
      needs: [],
    },
  ]);
  assert.deepEqual(parsed.shared, []);
  assert.deepEqual(
    parsed.allServices.map(s => s.needs),
    [[], []],
  );
});

const PG = { start: 'docker start pg', stop: 'docker stop pg', ready: 'pg_isready -h 127.0.0.1' };

test('shared services normalize with their folder and timeout, and resources and services name the ones they need', t => {
  const dir = fs.realpathSync(tempDir('config-shared'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'agentlane.json');
  const raw = {
    app: APP,
    web: {},
    services: { metro: { ...METRO, platforms: ['ios', 'android'] }, web: { ...WEB, needs: ['pg', 'redis'] } },
    resources: { db: { ...DB, needs: ['pg'] }, cache: { create: 'mkdir cache', teardown: 'rm -rf cache' } },
    shared: {
      pg: PG,
      redis: { start: 'redis-up', stop: 'redis-down', ready: 'redis-cli ping', cwd: 'infra', timeoutSeconds: 30 },
    },
  };
  fs.writeFileSync(file, JSON.stringify(raw));
  const loaded = loadProjectConfig(file);
  assert.deepEqual(loaded.shared, [
    { name: 'pg', ...PG, cwd: dir, timeoutMs: 180_000 },
    {
      name: 'redis',
      start: 'redis-up',
      stop: 'redis-down',
      ready: 'redis-cli ping',
      cwd: path.join(dir, 'infra'),
      timeoutMs: 30_000,
    },
  ]);
  assert.deepEqual(
    loaded.resources.map(r => [r.name, r.needs]),
    [
      ['db', ['pg']],
      ['cache', []],
    ],
  );
  assert.deepEqual(
    loaded.allServices.map(s => [s.name, s.needs]),
    [
      ['metro', []],
      ['web', ['pg', 'redis']],
    ],
  );
  for (const view of [forPlatform(loaded, 'web'), forPlatform(loaded, 'android'), loadLaneConfig(file, 'web', undefined)]) {
    assert.deepEqual(view.shared, loaded.shared);
    assert.deepEqual(view.resources, loaded.resources);
  }
  assert.deepEqual(
    loadLaneConfig(file, 'web', undefined).services.map(s => [s.name, s.needs]),
    [['web', ['pg', 'redis']]],
  );
});

test('a needs naming no shared service is refused with the name and where it is', () => {
  const problems = problemsOf(
    config({
      services: { metro: METRO, api: { ...API, needs: ['pg', 'cache'] } },
      extra: { resources: { db: { ...DB, needs: ['postgres'] } }, shared: { pg: PG } },
    }),
  );
  assert.deepEqual(
    problems.map(p => [p.path, p.schemaPath]),
    [
      ['/resources/db/needs/0', '(cross-field rule)'],
      ['/services/api/needs/1', '(cross-field rule)'],
    ],
  );
  assert.match(problems[0]?.message ?? '', /^postgres is not a shared service; .*: pg$/);
  assert.match(problems[1]?.message ?? '', /^cache is not a shared service/);
  assert.deepEqual(
    problemsOf(config({ extra: { resources: { db: { ...DB, needs: ['pg'] } } } })).map(p => [p.path, p.message]),
    [['/resources/db/needs/0', 'pg is not a shared service; declare it under shared, or name one of: none']],
  );
  assert.throws(
    () => parseProjectConfig(config({ extra: { resources: { db: { ...DB, needs: ['pg'] } } } }), '/project/agentlane.json'),
    (error: unknown) =>
      error instanceof ProjectConfigError && error.message.includes('/resources/db/needs/0 pg is not a shared service'),
  );
});

test('a shared service without start, stop or ready is refused naming the field', () => {
  for (const field of ['start', 'stop', 'ready'] as const) {
    const entry = Object.fromEntries(Object.entries(PG).filter(([key]) => key !== field));
    assert.deepEqual(
      problemsOf(config({ extra: { shared: { pg: entry } } })).map(p => [p.path, p.schemaPath, p.message]),
      [[`/shared/pg/${field}`, '#/$defs/shared/required', 'is required']],
      field,
    );
  }
  assert.deepEqual(
    problemsOf(config({ extra: { shared: { pg: { ...PG, timeoutSeconds: 0 }, Bad: PG } } })).map(p => p.path),
    ['/shared/pg/timeoutSeconds', '/shared/Bad'],
  );
});

const FLEET = {
  apps: {
    rider: { ...APP, bundleId: 'com.example.rider', bundler: 'rider-metro', hooks: { build: 'build-rider' } },
    driver: {
      ...APP,
      platform: 'android',
      bundleId: 'com.example.driver',
      bundler: 'driver-metro',
      hooks: { signin: 'driver-in' },
    },
    kiosk: { ...APP, bundleId: 'com.example.kiosk', launch: 'hook', hooks: { launch: 'open-kiosk' } },
    shop: { service: 'shop' },
  },
  services: {
    'rider-metro': METRO,
    'driver-metro': METRO,
    api: API,
    shop: { ...WEB, platforms: ['web'] },
  },
  hooks: { setup: 'install', build: 'build-any', signin: 'sign-in' },
};

test("each app of apps gets its own hooks in place of the project's, its own bundler, and no bundler only others use", () => {
  const parsed = parseProjectConfig(FLEET, '/project/agentlane.json');
  assert.equal(parsed.appName, 'rider', 'the first app listed is the one a plain up brings up');
  const seen = Object.fromEntries(
    parsed.apps.map(({ name }) => {
      const { platform, app, web, services, hooks } = forApp(parsed, name);
      return [name, [platform, app?.bundleId ?? web?.service, services.map(s => s.name), hooks]];
    }),
  );
  const project = { setup: 'install', build: 'build-any', signin: 'sign-in' };
  assert.deepEqual(seen, {
    rider: ['ios', 'com.example.rider', ['rider-metro', 'api'], { ...project, build: 'build-rider' }],
    driver: ['android', 'com.example.driver', ['driver-metro', 'api'], { ...project, signin: 'driver-in' }],
    kiosk: ['ios', 'com.example.kiosk', ['api'], { ...project, launch: 'open-kiosk' }],
    shop: ['web', 'shop', ['api', 'shop'], project],
  });
  const shared = { apps: { rider: APP, site: { service: 'metro' } }, services: { metro: METRO } };
  assert.deepEqual(
    forApp(parseProjectConfig(shared, '/project/agentlane.json'), 'site').services.map(s => s.name),
    ['metro'],
    'a website served by the bundler of a phone app lost its server',
  );
});

test('a native app of apps gets no bundler from beside it, whatever platforms that bundler is for', () => {
  const native = { ...APP, platform: 'android', launch: 'hook', hooks: { launch: 'open' } };
  const services = { api: API, metro: { ...METRO, platforms: ['ios'] } };
  const parsed = parseProjectConfig({ apps: { courier: native, rider: APP }, services }, '/project/agentlane.json');
  const seen = ['courier', 'rider'].map(name => {
    const view = forApp(parsed, name);
    return [view.app?.bundler, view.services.map(s => s.name)];
  });
  assert.deepEqual(seen, [
    [null, ['api']],
    ['metro', ['api', 'metro']],
  ]);
  const named = { ...native, platform: 'ios', bundler: 'metro' };
  const hooked = parseProjectConfig({ apps: { courier: named }, services }, '/project/agentlane.json');
  assert.equal(hooked.app?.bundler, 'metro');
});

test('a platform means the only app that can run there, and several are refused by name', () => {
  const parsed = parseProjectConfig(FLEET, '/project/agentlane.json');
  assert.equal(forPlatform(parsed, 'web').appName, 'shop');
  assert.throws(
    () => forPlatform(parsed, 'ios'),
    (error: unknown) => error instanceof UsageError && /several apps in .*, rider and kiosk/.test(error.message),
  );
  const { rider, driver } = FLEET.apps;
  const on = (apps: object, platform: 'ios' | 'android', services: object = FLEET.services) =>
    forPlatform(parseProjectConfig({ ...FLEET, apps, services }, '/project/agentlane.json'), platform).appName;
  assert.deepEqual([on({ rider, driver }, 'ios'), on({ rider, driver }, 'android')], ['rider', 'driver']);
  assert.throws(
    () => on({ rider }, 'android'),
    (error: unknown) =>
      error instanceof UsageError &&
      error.message.includes('rider is for ios only') &&
      error.fix.includes('add "android": {} to apps.rider in agentlane.json'),
  );
  const both = { ...rider, android: {} };
  assert.equal(on({ rider: both }, 'android'), 'rider', 'an empty block did not let the app run there');
  assert.throws(() => on({ rider: both, driver }, 'android'), /several apps in .*, rider and driver/);
  const iosMetro = { ...FLEET.services, 'rider-metro': { ...METRO, platforms: ['ios'] } };
  assert.equal(on({ rider: both, driver }, 'android', iosMetro), 'driver', "rider's bundler leaves android out");
});

test("a lane's config is for the app its record names, and has no app's values once that app is gone", t => {
  const dir = tempDir('config-apps');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'agentlane.json');
  const sites = { shop: { service: 'shop' }, admin: { service: 'admin' } };
  const services = { metro: METRO, shop: WEB, admin: WEB };
  fs.writeFileSync(file, JSON.stringify({ apps: { ...sites, rider: APP }, services }));
  assert.equal(loadLaneConfig(file, 'web', { web: 'admin' }).web?.service, 'admin');
  const phone = loadLaneConfig(file, 'ios', { web: 'admin', ios: 'rider' });
  assert.deepEqual([phone.app?.bundleId, phone.web?.service], ['com.example.app', 'admin']);
  fs.writeFileSync(file, JSON.stringify({ apps: { shop: sites.shop }, services }));
  const { web, services: left } = loadLaneConfig(file, 'web', { web: 'admin' });
  assert.deepEqual([web, left], [null, []]);
});
