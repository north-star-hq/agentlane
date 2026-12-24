import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { Platform } from '../../src/devices/backend.ts';
import { systemProcesses } from '../../src/processes.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { readRegistryStatus, readScreens, Registry } from '../../src/registry/registry.ts';
import { findScreen, type LaneScreen } from '../../src/registry/screens.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { BUNDLE, CONFIG, sleeper, type World } from './up-world.ts';

const SITE_SERVER = `import { createServer } from 'node:http';
createServer((req, res) => res.end('page ' + req.url)).listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`;

export const SITE = {
  type: 'web',
  start: 'exec node site.mjs',
  ready: { kind: 'http', path: '/' },
  timeoutSeconds: 10,
  platforms: ['web'],
};

/** A sign-in as the signin hook of a website leaves it. */
export const LOGIN = JSON.stringify({
  cookies: [
    { name: 'sid', value: 'x', domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
  ],
  origins: [],
});

/** What a hook writes to say whose it is: its step, its phone by name, platform, id and serial, and the lane's data. */
export const seen = (step: string) =>
  `echo "${step} $AGENTLANE_ON $AGENTLANE_PLATFORM $AGENTLANE_DEVICE \${ANDROID_SERIAL:-none} \${DATABASE_URL:-unset}" >> hooks.log`;

/** A project with an app for iPhone and Android, a website and data. A file such as no-android-build fails that hook there. */
export const PHONES = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  web: { path: '/shop' },
  services: { ...CONFIG.services, site: SITE },
  resources: {
    db: {
      create: 'echo "create $AGENTLANE_LANE" >> data.log && echo "DATABASE_URL=file:$AGENTLANE_LANE.db" >> "$AGENTLANE_EXPORTS"',
      exports: ['DATABASE_URL'],
      teardown: 'echo "teardown $AGENTLANE_LANE" >> data.log',
    },
  },
  hooks: {
    setup: `mkdir -p node_modules && ${seen('setup')}`,
    build: `${seen('build')}; test ! -e "no-$AGENTLANE_PLATFORM-build" && if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf ${BUNDLE} > build/app.apk; else mkdir -p build/Fake.app && printf ${BUNDLE} > build/Fake.app/bundle-id; fi`,
    signin: `${seen('signin')}; echo '${LOGIN}' > "\${AGENTLANE_STORAGE_STATE:-/dev/null}"; test ! -e "no-$AGENTLANE_PLATFORM-signin"`,
  },
};

export function phones(w: World, config: unknown = PHONES): void {
  fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
  fs.appendFileSync(path.join(w.project, '.gitignore'), 'no-*\n');
  w.write(config);
}

interface OwnParts {
  app?: object;
  hooks?: object;
  /** What the app calls its bundler, instead of the app's own name. */
  bundler?: string;
  preconditions?: object[];
}

/** An `agentlane.json` in a folder of its own for each of two apps, each with a bundler of its own and the api shared. */
export function twoApps(w: World, own: (name: string) => OwnParts = () => ({})): (name: string) => string {
  const at = (name: string) => path.join(w.project, name);
  for (const name of ['rider', 'driver']) {
    fs.mkdirSync(at(name));
    for (const file of ['app.json', 'metro.mjs', 'server.mjs']) fs.copyFileSync(at(file), path.join(at(name), file));
    const { app, hooks, bundler = name, preconditions } = own(name);
    const metro = {
      ...CONFIG.services.metro,
      start: `AGENTLANE_METRO_PORT="$AGENTLANE_${bundler.toUpperCase()}_PORT" exec node metro.mjs`,
    };
    const config = {
      app: { ...PHONES.app, bundler, ...app },
      ...(preconditions ? { preconditions } : {}),
      services: { [bundler]: metro, api: CONFIG.services.api },
      hooks: {
        setup: 'mkdir -p node_modules',
        build: `echo "$AGENTLANE_ON by ${name}" >> ../builds.log; ${PHONES.hooks.build}`,
        ...hooks,
      },
    };
    fs.writeFileSync(path.join(at(name), 'agentlane.json'), JSON.stringify(config));
  }
  return at;
}

export const lines = (w: World, file: string) => w.read(file).trim().split('\n');

/** The lane's servers by name and pid, in order. */
export const servers = (w: World) =>
  w
    .processes()
    .map(p => `${p.service} ${String(p.pid)}`)
    .sort();

export const laneIds = (w: World) => readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.map(l => l.id);

/** The lane's phones and browsers, each as its name and state. */
export const screenStates = (w: World, lane: string) => readScreens(w.state, lane).map(s => `${s.name} ${s.state}`);

export function screen(w: World, lane: string, name: string): LaneScreen {
  const found = findScreen(readScreens(w.state, lane), name);
  assert.equal(found.kind, 'found', `the lane has no ${name}`);
  return (found as { screen: LaneScreen }).screen;
}

/** Runs `up`, `doctor`, `exec` or another of their commands as the world's caller, with its code and what it said. */
export async function call(
  w: World,
  command: string,
  args: string[] = [],
  over: Partial<EnvDeps> = {},
): Promise<{ code: number; said: string }> {
  const out: string[] = [];
  const deps = { ...w.deps(over), log: (line: string) => out.push(`${line}\n`) };
  const code = await runUpCommand(command, args, deps, text => out.push(text));
  return { code, said: out.join('') };
}

/** Has another session claim a simulator or an emulator for a folder of its own, and gives its id. */
export async function claimedElsewhere(t: TestContext, w: World, platform: Platform = 'ios'): Promise<string> {
  const session = sleeper();
  t.after(() => session.kill('SIGKILL'));
  const folder = path.join(w.root, 'theirs');
  fs.mkdirSync(folder);
  const { env, processes, ports, devices, clock, selfPid } = w.deps({ owner: session.pid ?? 0 });
  const opened = Registry.open({ dir: w.state, processes, ports, devices, clock });
  try {
    const owner = resolveOwner(env, processes, selfPid);
    const place = { owner, worktree: folder, projectRoot: folder, services: [], waitMs: 0 };
    const { lane } = await opened.claim({ ...place, device: { platform } });
    return lane.device?.id ?? '';
  } finally {
    opened.close();
  }
}
