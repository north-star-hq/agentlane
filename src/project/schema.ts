import { BROWSER_DRIVERS, DEFAULT_BROWSER_DRIVER } from '../browser/kinds.ts';
import { buildCacheSchema } from '../cache/config.ts';
import { FEATURES } from '../devices/slim.ts';
import { ANDROID_FEATURES } from '../devices/slim-android.ts';
import { CONFIG_FILE, ENV_PREFIX, envName, TOOL } from '../name.ts';
import { ON_NAME_PATTERN } from '../on-names.ts';

export const SERVICE_NAME_PATTERN = '^[a-z][a-z0-9-]*$';
export const BUILT_IN_SERVICE_TYPES = ['metro', 'api', 'web'] as const;
export const LAUNCH_MODES = ['dev-client', 'bundler-pin', 'hook'] as const;
export const HOOK_NAMES = ['setup', 'build', 'launch', 'signin', 'teardown'] as const;
export const PRECONDITION_STAGES = ['claim', 'build'] as const;
export const SETUP_PARTS = ['database', 'signin', 'guide'] as const;
export const SETUP_STATES = ['open', 'none', 'later'] as const;
export const DATABASE_STATES = [...SETUP_STATES, 'shared'] as const;
export const PLATFORMS = ['ios', 'android'] as const;
export const WEB_PLATFORM = 'web';
export const PROJECT_PLATFORMS = [...PLATFORMS, WEB_PLATFORM] as const;
export const EXPORT_NAME_PATTERN = '^[A-Za-z_][A-Za-z0-9_]*$';
/** A variable, or a file by its name. */
const DATA_NAME_PATTERN = '^[^\\s/]+$';
export const EXPORTS_FILE_ENV = envName('EXPORTS');
export const STORAGE_STATE_ENV = envName('STORAGE_STATE');
export const DEFAULT_WEB_PATH = '/';
export const DEFAULT_TEARDOWN_SECONDS = 120;
export const DEFAULT_VARIANT = 'Debug';
export const DEFAULT_READY_HOST = '127.0.0.1';
export const DEFAULT_READY_SECONDS = 60;
export const DEFAULT_DIAL_VALUE = 'http://localhost:{port}';
export const DEFAULT_SHARED_SECONDS = 180;

const port = { type: 'integer', minimum: 1024, maximum: 65535 } as const;
const bundleId = {
  type: 'string',
  pattern: '^[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$',
  description: 'The bundle id or package name.',
} as const;
const output = {
  type: 'string',
  minLength: 1,
  description:
    'The app the build hook produces (an .app or .apk), relative to this file. The toolkit installs it. Leave it out when the build hook installs the app itself; the installed app is then read back for the cache.',
} as const;
const device = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: {
      type: 'string',
      minLength: 1,
      description:
        'A simulator device type, or an Android device profile such as pixel_8. Default: the newest iPhone the runtime supports, or pixel_8.',
    },
    runtime: {
      type: 'string',
      minLength: 1,
      description:
        'A simulator runtime, or an Android system image (a package id or an API level). Default: the newest installed iOS runtime, or the newest Google APIs image.',
    },
    strict: {
      type: 'boolean',
      default: false,
      description:
        'Take only a device of exactly this type and runtime. Without it, when the shared pool is full, a lane takes the free device nearest to this one, which can be another model altogether, such as a tablet for a phone. With it, a full pool deletes one free device of another type and creates this one, and the lane waits when no device is free.',
    },
  },
} as const;
const platformApp = (platform: string, replaced: string, also = '') =>
  ({
    type: 'object',
    additionalProperties: false,
    description: `What differs on ${platform}: these replace ${replaced} when \`up\` runs for ${platform}.${also}`,
    properties: { bundleId, output, device },
  }) as const;
const host = {
  type: 'string',
  minLength: 1,
  default: DEFAULT_READY_HOST,
  description: 'The host the readiness check connects to.',
} as const;
const needs = {
  type: 'array',
  items: { type: 'string', pattern: SERVICE_NAME_PATTERN },
  uniqueItems: true,
  description: 'The shared services this uses, by their names under `shared`.',
} as const;
const aboutPart = (what: string) =>
  `${what} later: the person was asked and said not now. none: this project needs none. Remove it once this part is finished; \`doctor\` then checks the work.`;
const setupPart = (what: string) => ({ enum: SETUP_STATES, description: aboutPart(what) }) as const;
const hook = (when: string) =>
  ({ type: 'string', minLength: 1, description: `A shell command run with \`sh -c\` ${when}.` }) as const;

const ownHook = (name: string, when: string) => hook(`${when}. Without it, the project's \`hooks.${name}\` runs for this app`);

const appRequired = ['platform', 'bundleId', 'launch'] as const;
const appFields = (replaced: string) =>
  ({
    platform: {
      enum: PLATFORMS,
      description: 'The platform `up` claims a device for, unless `up --platform` names another.',
    },
    bundleId,
    scheme: {
      type: 'string',
      pattern: '^[A-Za-z][A-Za-z0-9+.-]*$',
      description:
        'A URL scheme the app handles. It is approved on the simulator before it boots, so opening a link never stops at "Open in ...?".',
    },
    launch: {
      enum: LAUNCH_MODES,
      description:
        "How the app is launched. dev-client: an Expo dev client opened on the bundler with --initialUrl. bundler-pin: a React Native app whose bundler location is written to its defaults and read back, then launched. hook: the project's launch hook.",
    },
    bundler: {
      type: 'string',
      pattern: SERVICE_NAME_PATTERN,
      description: 'The service the app loads its JavaScript from. Default: the only service of type metro.',
    },
    variant: {
      type: 'string',
      minLength: 1,
      default: DEFAULT_VARIANT,
      description: `The build variant, given to hooks as ${ENV_PREFIX}_VARIANT and used by the build cache.`,
    },
    output,
    device,
    ios: platformApp('iOS', replaced),
    android: platformApp('Android', replaced),
  }) as const;
const OWN_PLATFORM_FIELDS = "the app's bundleId, output and device";
const blockMeans = (platform: string) =>
  ` An app for the other platform runs on ${platform} only with this block, which is empty (\`{}\`) when nothing differs.`;
const webFields = {
  service: {
    type: 'string',
    pattern: SERVICE_NAME_PATTERN,
    description: 'The service that serves the web app. Default: the only service of type web.',
  },
  path: {
    type: 'string',
    pattern: '^/',
    default: DEFAULT_WEB_PATH,
    description: "The page to open, on the service's port.",
  },
  browser: { $ref: '#/$defs/browser' },
} as const;

export const projectSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: CONFIG_FILE,
  description: `How ${TOOL} runs this project: its mobile app, its web app, or both, or several apps by name; the long-running services they need; what each lane gets of its own; and the hooks that set it up, build, launch and sign in. Commands run in the directory holding this file, with ${ENV_PREFIX}_* variables for the lane (device, ports, worktree), the values of the lane's resources, and LANG and LC_ALL set to a UTF-8 locale: en_US.UTF-8 on macOS, C.UTF-8 on Linux.`,
  type: 'object',
  additionalProperties: false,
  properties: {
    $schema: { type: 'string', description: 'The path or URL of this schema, for editors.' },
    app: { $ref: '#/$defs/app' },
    web: { $ref: '#/$defs/web' },
    apps: {
      type: 'object',
      description: `The project's apps by name, for a project with several on one backend, such as a shop and its admin site. It takes the place of \`app\` and \`web\`. An app with a \`platform\` is a phone app and takes the fields of \`app\`; one without is a website and takes the fields of \`web\`. \`up\` brings up the first app listed, and \`up --on <name>\` the one named. \`up --platform\` brings up the only app that can run there, and refuses when several can. A hook gets the name of the app it runs for in $${ENV_PREFIX}_APP_NAME. A name is lowercase letters, digits and dashes, starts with a letter, and is not ios, android, web or all.`,
      minProperties: 1,
      propertyNames: { pattern: ON_NAME_PATTERN },
      additionalProperties: {
        if: { properties: { platform: { const: WEB_PLATFORM } } },
        then: { $ref: '#/$defs/website' },
        else: { $ref: '#/$defs/phoneApp' },
      },
    },
    services: {
      type: 'object',
      description: `The long-running servers the app needs, by name. Each gets a claimed port in ${ENV_PREFIX}_<NAME>_PORT (the name upper-cased, dashes as underscores).`,
      propertyNames: { pattern: SERVICE_NAME_PATTERN },
      additionalProperties: { $ref: '#/$defs/service' },
    },
    resources: {
      type: 'object',
      description: `What each lane gets of its own besides ports, such as a database, by name. \`up\` runs each create once per lane, in this order, after the setup hook and the build preconditions (also under --no-setup). The values a create exports then reach the lane's services, the hooks after setup, and \`${TOOL} exec\`, as ${ENV_PREFIX}_<NAME>_PORT does; a command never takes an exported variable from the caller's environment. When the lane ends (release, the session-end release, or a reap of a lane whose owner died or was taken over), each teardown runs, last created first.`,
      propertyNames: { pattern: SERVICE_NAME_PATTERN },
      additionalProperties: { $ref: '#/$defs/resource' },
    },
    shared: {
      type: 'object',
      description: `The servers the lanes of this repository use together, such as the database server each lane's database lives in, by name. There is one of each per repository, used by the lanes of all its worktrees. A lane needs a shared service when one of its resources or services names it in \`needs\`. ${TOOL} starts a shared service when a lane needs it, and stops it 5 minutes after the last lane that needs it parks or ends; it never removes one. A shared service whose start failed may be partly up, so it counts as running and stops under the same rule. A stop runs the commands, with the PATH and the variables that choose a container tool's daemon and project, as they were at the shared service's last start, so a change to them counts from its next start.`,
      propertyNames: { pattern: SERVICE_NAME_PATTERN },
      additionalProperties: { $ref: '#/$defs/shared' },
    },
    hooks: { $ref: '#/$defs/hooks' },
    preconditions: {
      type: 'array',
      description: 'Checks `up` runs before any slow step. A failing check refuses with its fix.',
      items: { $ref: '#/$defs/precondition' },
    },
    hygiene: { $ref: '#/$defs/hygiene' },
    simulator: { $ref: '#/$defs/simulator' },
    buildCache: buildCacheSchema,
    driver: { $ref: '#/$defs/driver' },
    setup: { $ref: '#/$defs/setup' },
  },
  $defs: {
    app: {
      type: 'object',
      additionalProperties: false,
      description: 'The mobile app: what `up` builds, installs and launches on the claimed simulator or emulator.',
      required: appRequired,
      properties: appFields('app.bundleId, app.output and app.device'),
    },
    web: {
      type: 'object',
      additionalProperties: false,
      description: `The web app: the service that serves it and the page to open. \`up --platform web\` (the default when there is no app) claims ports and no device, starts the services, and ends on doctor with the app's URL, also given to commands as ${ENV_PREFIX}_WEB_URL.`,
      properties: webFields,
    },
    phoneApp: {
      type: 'object',
      additionalProperties: false,
      description: 'A phone app of `apps`: the fields of `app`, with hooks and a build cache of its own.',
      required: appRequired,
      properties: {
        ...appFields(OWN_PLATFORM_FIELDS),
        platform: {
          enum: PLATFORMS,
          description:
            'The platform the app is for. It runs on the other one too when it has an `ios` or `android` block for it.',
        },
        bundler: {
          type: 'string',
          pattern: SERVICE_NAME_PATTERN,
          description:
            'The service the app loads its JavaScript from. Default: the only service of type metro, and none when `launch` is hook.',
        },
        ios: platformApp('iOS', OWN_PLATFORM_FIELDS, blockMeans('iOS')),
        android: platformApp('Android', OWN_PLATFORM_FIELDS, blockMeans('Android')),
        hooks: { $ref: '#/$defs/phoneAppHooks' },
        buildCache: {
          $ref: '#/properties/buildCache',
          description:
            "This app's build cache, with the fields of the top-level `buildCache`, which is used for an app without its own. Either way, an app never gets another app's build.",
        },
      },
    },
    website: {
      type: 'object',
      additionalProperties: false,
      description: 'A website of `apps`: the fields of `web`, with a sign-in of its own.',
      properties: { ...webFields, hooks: { $ref: '#/$defs/websiteHooks' } },
    },
    phoneAppHooks: {
      type: 'object',
      additionalProperties: false,
      description: 'The hooks that build, launch and sign in to this app.',
      properties: {
        build: ownHook('build', 'to build this app for the claimed device'),
        launch: ownHook(
          'launch',
          `to launch this app when its launch is "hook"; ${ENV_PREFIX}_LAUNCH_ARGS holds the dial arguments`,
        ),
        signin: ownHook('signin', 'after launch, to sign in to this app'),
      },
    },
    websiteHooks: {
      type: 'object',
      additionalProperties: false,
      description: 'The hook that signs in to this website.',
      properties: {
        signin: ownHook(
          'signin',
          `to sign in to this website; it writes the lane's saved login, in Playwright's storage-state format, to $${STORAGE_STATE_ENV}`,
        ),
      },
    },
    browser: {
      type: 'object',
      additionalProperties: false,
      description: `The lane's own browser, which \`up\` opens on the web app. Each lane gets its own profile folder, debugging port and driver session, released with the lane. The toolkit installs the driver and its browser at pinned versions in its own data folder (\`${TOOL} browser install\`). Drive it with the driver's own CLI under \`${TOOL} exec\`, which sets the driver's session, the web app's URL and the lane's saved login. The signin hook writes that saved login, in Playwright's storage-state format, to the file named by $${STORAGE_STATE_ENV}, and the browser starts with it.`,
      properties: {
        driver: {
          enum: BROWSER_DRIVERS,
          default: DEFAULT_BROWSER_DRIVER,
          description:
            "playwright: Playwright's own CLI, playwright-cli, and Playwright tests run with `exec -- npx playwright test`. agent-browser: Vercel's agent-browser CLI, headless. Both drive the toolkit's pinned Chrome for Testing.",
        },
        headed: {
          type: 'boolean',
          default: false,
          description:
            'Show the browser window, so a person can watch it. Default: headless. Playwright only: agent-browser runs headless, on the headless shell of Chrome for Testing.',
        },
      },
    },
    resource: {
      type: 'object',
      additionalProperties: false,
      required: ['create', 'teardown'],
      properties: {
        create: {
          type: 'string',
          minLength: 1,
          description: `A shell command that makes the resource for this lane. It writes each value it exports as a NAME=value line (quotes around the value are removed) to the file named by $${EXPORTS_FILE_ENV}. Its output goes to its log, and a failing create stops \`up\` with it. It runs again at the next \`up\` when it failed or never finished, so it must cope with what a partial run left.`,
        },
        exports: {
          type: 'array',
          items: { type: 'string', pattern: EXPORT_NAME_PATTERN },
          uniqueItems: true,
          description: `The variables create writes, such as DATABASE_URL. Create must write each of them and no other. Names starting with ${ENV_PREFIX}_, and LANG and LC_ALL, are the toolkit's.`,
        },
        teardown: {
          type: 'string',
          minLength: 1,
          description: `A shell command that removes the resource when the lane ends. What it runs is recorded when create starts: this command, its folder and its variables (the lane's, plus the values create exported), so it runs even after this file changes and after the session that made the lane died. When the folder is gone (the worktree was deleted), it runs in the lane's log folder. A failed teardown is kept and tried again at the next release or reap, so it must cope with a resource that is already gone.`,
        },
        cwd: { type: 'string', minLength: 1, description: 'The directory create and teardown run in, relative to this file.' },
        teardownTimeoutSeconds: {
          type: 'number',
          exclusiveMinimum: 0,
          default: DEFAULT_TEARDOWN_SECONDS,
          description: 'How long teardown may run before it is stopped and counted as failed.',
        },
        needs,
      },
    },
    shared: {
      type: 'object',
      additionalProperties: false,
      required: ['start', 'stop', 'ready'],
      properties: {
        start: {
          type: 'string',
          minLength: 1,
          description:
            'A shell command that starts the server and exits, leaving it running. It must cope with running twice and with finding the server already running.',
        },
        stop: {
          type: 'string',
          minLength: 1,
          description:
            'A shell command that stops the server and keeps its data. It must cope with running twice and with finding the server already stopped, or only partly started.',
        },
        ready: {
          type: 'string',
          minLength: 1,
          description: `A shell command that exits 0 when the server answers. ${TOOL} also runs it to tell whether the shared service is running.`,
        },
        cwd: { type: 'string', minLength: 1, description: 'The directory start, stop and ready run in, relative to this file.' },
        timeoutSeconds: {
          type: 'number',
          exclusiveMinimum: 0,
          default: DEFAULT_SHARED_SECONDS,
          description:
            'How long start may run, and then how long ready may take to pass, before the start counts as failed; and how long stop may run before it counts as failed.',
        },
      },
    },
    service: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'start', 'ready'],
      properties: {
        type: {
          type: 'string',
          pattern: SERVICE_NAME_PATTERN,
          description: `The port block the service's port comes from: ${BUILT_IN_SERVICE_TYPES.join(', ')}, or a name of your own with \`ports\`.`,
        },
        ports: {
          type: 'array',
          prefixItems: [port, port],
          items: false,
          minItems: 2,
          description:
            "[first, last]: the port block for a type of your own. The Mac's own blocks (metro, api, web, and any in its registry config) take precedence.",
        },
        start: {
          type: 'string',
          minLength: 1,
          description: `The command that runs the server in the foreground on $${ENV_PREFIX}_<NAME>_PORT. It is started in its own process group and logged to a file per lane.`,
        },
        cwd: { type: 'string', minLength: 1, description: 'The directory to start it in, relative to this file.' },
        platforms: {
          type: 'array',
          items: { enum: PROJECT_PLATFORMS },
          minItems: 1,
          uniqueItems: true,
          description:
            'The platforms that need it, such as ["ios", "android"] for a bundler the web app does not use. `up`, `doctor` and `restart` for another platform leave it out. Leave it out to run it for every platform.',
        },
        ready: { oneOf: [{ $ref: '#/$defs/httpReady' }, { $ref: '#/$defs/tcpReady' }] },
        timeoutSeconds: {
          type: 'number',
          exclusiveMinimum: 0,
          default: DEFAULT_READY_SECONDS,
          description: 'How long to wait for the readiness check.',
        },
        dial: {
          type: 'object',
          additionalProperties: false,
          required: ['argument'],
          description: "The app dials this service: launch it with this argument, so it talks to this lane's server.",
          properties: {
            argument: { type: 'string', pattern: '^-[A-Za-z0-9_.-]+$', description: 'The launch argument, such as -apiBaseUrl.' },
            value: {
              type: 'string',
              pattern: '\\{port\\}',
              default: DEFAULT_DIAL_VALUE,
              description: "The argument's value; {port} is the service's port.",
            },
          },
        },
        needs,
      },
    },
    httpReady: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'path'],
      properties: {
        kind: { const: 'http' },
        path: { type: 'string', pattern: '^/', description: 'The path to GET.' },
        status: { type: 'integer', minimum: 100, maximum: 599, default: 200, description: 'The status that means ready.' },
        body: { type: 'string', minLength: 1, description: 'Text the response body must contain.' },
        host,
      },
    },
    tcpReady: {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: { kind: { const: 'tcp' }, host },
    },
    hooks: {
      type: 'object',
      additionalProperties: false,
      properties: {
        setup: hook('first, to install dependencies'),
        build: hook('to build the app for the claimed device'),
        launch: hook(`to launch the app when app.launch is "hook"; ${ENV_PREFIX}_LAUNCH_ARGS holds the dial arguments`),
        signin: hook(
          `after launch, to sign in; for the web app it writes the lane's saved login, in Playwright's storage-state format, to $${STORAGE_STATE_ENV}`,
        ),
        teardown: hook(`by \`${TOOL} release\`, after the services stop and before the resources' teardowns`),
      },
    },
    precondition: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'run', 'fix'],
      properties: {
        name: { type: 'string', minLength: 1, description: 'What is checked, as a short phrase.' },
        run: { type: 'string', minLength: 1, description: 'A shell command that exits 0 when the precondition holds.' },
        fix: { type: 'string', minLength: 1, description: 'What to do when it fails.' },
        before: {
          enum: PRECONDITION_STAGES,
          default: 'claim',
          description: 'claim: checked before anything is claimed. build: checked after the setup hook, before the build.',
        },
        platforms: {
          type: 'array',
          items: { enum: PROJECT_PLATFORMS },
          minItems: 1,
          uniqueItems: true,
          description: 'The platforms it applies to. Leave it out to check it for every platform.',
        },
      },
    },
    hygiene: {
      type: 'object',
      additionalProperties: false,
      properties: {
        location: {
          type: 'object',
          additionalProperties: false,
          required: ['latitude', 'longitude'],
          properties: {
            latitude: { type: 'number', minimum: -90, maximum: 90 },
            longitude: { type: 'number', minimum: -180, maximum: 180 },
          },
        },
        appearance: { enum: ['light', 'dark'] },
      },
    },
    setup: {
      type: 'object',
      additionalProperties: false,
      description:
        "What is left to set up. `up` writes it when it works out a project's config by itself, and `doctor` lists where each part stands. Keep it, empty, once nothing is left. Without it, `doctor` lists no parts.",
      properties: {
        database: {
          oneOf: [
            { type: 'string', enum: DATABASE_STATES },
            { type: 'array', items: { type: 'string', pattern: DATA_NAME_PATTERN }, minItems: 1, uniqueItems: true },
          ],
          description: aboutPart(
            'open: the lanes may share one development database, and `up` and `doctor` warn about it until each variable the app finds its data by is a lane\'s own. A list of variables, such as `["KV_REST_API_URL"]`: the lanes share that data on purpose, or it isn\'t the app\'s data, and the rest is each lane\'s own. A file goes by its name and a server by its host, such as `["app.db", "api.example.com"]`. shared: the lanes share all of it on purpose. `up` and `doctor` say what is shared every time. Set none too when each lane has its own already and `doctor` can\'t tell.',
          ),
        },
        signin: setupPart('open: the app has a sign-in, and no `signin` hook signs a lane in yet.'),
        guide: setupPart("open: no agent has written the project's run skill, which says how to check the app."),
      },
    },
    features: { type: 'array', items: { enum: [...new Set([...FEATURES, ...ANDROID_FEATURES])] }, uniqueItems: true },
    simulator: {
      type: 'object',
      additionalProperties: false,
      description: `How the lanes' simulators and emulators run. ${TOOL} turns off the iOS background services and the preinstalled Android apps that an app being tested doesn't need, and gives Android less memory, so more of them fit on one Mac. It keeps on what the built app shows it uses; \`up\` and \`doctor\` list what is off.`,
      properties: {
        keep: {
          oneOf: [{ const: 'all' }, { $ref: '#/$defs/features' }],
          default: [],
          description: `The features to keep on as well, such as ["push"], or "all" to run a simulator with every service, as Apple ships it, and an emulator with its own memory and every app. A name of the other platform does nothing. A change takes effect at the next \`up\`, which restarts the device when it needs to.`,
        },
      },
    },
    driver: {
      type: 'object',
      additionalProperties: false,
      description: 'The project drives its app with the toolkit (Maestro flows); `up` and `doctor` then check for Java 17.',
      properties: {
        flows: { type: 'string', minLength: 1, description: 'The folder of committed flows, relative to this file.' },
      },
    },
  },
} as const;

export function schemaText(): string {
  return `${JSON.stringify(projectSchema, null, 2)}\n`;
}
