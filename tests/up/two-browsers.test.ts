import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { BrowserDriverName } from '../../src/browser/kinds.ts';
import { pathsOf } from '../../src/browser/lane-browser.ts';
import type { BrowserPaths } from '../../src/browser/paths.ts';
import { runDriverCommand } from '../../src/driver-cli.ts';
import { createToolHandler } from '../../src/mcp/tools.ts';
import { systemProcesses } from '../../src/processes.ts';
import { readRegistryStatus, readScreens } from '../../src/registry/registry.ts';
import type { ClaimedBrowser } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { up } from '../../src/up/up.ts';
import type { FakeSession } from '../support/fake-browser.ts';
import { failures, OPTIONS, parkIdle, registry, world, type World } from '../support/up-world.ts';

const FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'signin-site');

/** The fixture site, whose signin hook signs in a user named after the browser it runs for, and notes that it ran. */
function shop(w: World, driver: BrowserDriverName, { hooks = true, start = 'exec node site.ts' } = {}): void {
  for (const file of ['site.ts', 'signin.ts']) fs.copyFileSync(path.join(FIXTURE, file), path.join(w.project, file));
  w.write({
    web: { service: 'site', browser: { driver } },
    services: { site: { type: 'web', start, ready: { kind: 'http', path: '/health' }, timeoutSeconds: 10 } },
    hooks: hooks
      ? {
          signin:
            'echo "$AGENTLANE_ON $AGENTLANE_BROWSER_SESSION" >> "$AGENTLANE_LOGS/signins"; SIGNIN_USER=$AGENTLANE_ON exec node signin.ts',
        }
      : {},
  });
}

async function call(w: World, command: string, args: string[]): Promise<{ code: number; said: string }> {
  const out: string[] = [];
  const deps = { ...w.deps(), log: (line: string) => out.push(`${line}\n`) };
  return { code: await runUpCommand(command, args, deps, () => undefined), said: out.join('') };
}

/** The lane's browser called `name`: its session in the fake browser, or none, and its files. */
function browser(w: World, lane: string, name: string): { session: FakeSession | undefined; paths: BrowserPaths; id: string } {
  const row = readScreens(w.state, lane).find(s => s.name === name)?.row;
  assert.ok(row?.browser, `the lane has no browser called ${name}`);
  const held = row as { id: string; browser: ClaimedBrowser };
  return { session: w.browser.sessions.get(held.browser.session), paths: pathsOf(w.state, held), id: held.browser.session };
}

function open(w: World, lane: string, name: string): FakeSession {
  const { session } = browser(w, lane, name);
  assert.ok(session, `${name} is not open`);
  return session;
}

/** Signs `name` in through the site's own form, as an agent does by hand, and returns the cookie it got. */
async function signIn(w: World, lane: string, name: string, user: string): Promise<string> {
  const session = open(w, lane, name);
  const body = new URLSearchParams({ user });
  const response = await fetch(new URL('/login', session.url), { method: 'POST', body, redirect: 'manual' });
  const value = /sid=([0-9a-f]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1] ?? '';
  session.cookies = [
    { name: 'sid', value, domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
  ];
  return value;
}

const cookie = (session: FakeSession) => session.cookies.map(c => c.value).join();
const signins = (w: World, lane: string) =>
  fs
    .readFileSync(path.join(w.state, 'lanes', lane, 'signins'), 'utf8')
    .trim()
    .split('\n')
    .map(line => line.split(' ')[0]);

async function command(w: World, name: string, args: string[]): Promise<{ code: number; said: string }> {
  const { env, cwd } = w.deps();
  const out: string[] = [];
  const say = (text: string) => out.push(text);
  const code = await runDriverCommand(name, args, {
    env,
    cwd,
    stdout: say,
    stderr: say,
    stdin: new PassThrough(),
    output: new PassThrough(),
    processes: systemProcesses,
    browser: w.browser,
  });
  return { code, said: out.join('') };
}

for (const driver of ['playwright', 'agent-browser'] as const) {
  test(`a second ${driver} browser for the same website starts signed out beside the first, and a command, a tool call and the signin hook by its name reach it alone`, async t => {
    const w = world(t);
    shop(w, driver);
    const { lane } = await up(w.deps(), OPTIONS);
    const first = open(w, lane.id, 'web');
    const before = { cookie: cookie(first), url: first.url, pid: first.browserPid, port: first.port };

    const added = await call(w, 'up', ['--platform', 'web', '--on', 'seller']);
    assert.equal(added.code, 0, added.said);
    assert.match(added.said, /seller is signed out/);
    assert.match(added.said, /exec --on seller -- (playwright-cli|agent-browser) snapshot/);
    assert.match(added.said, /up --on seller --signin/);
    const seller = open(w, lane.id, 'seller');
    assert.deepEqual(seller.cookies, []);
    assert.notEqual(seller.profile, first.profile);
    assert.notEqual(seller.port, first.port);
    assert.deepEqual(signins(w, lane.id), ['web']);
    assert.deepEqual(JSON.parse(fs.readFileSync(browser(w, lane.id, 'seller').paths.storageState, 'utf8')), {
      cookies: [],
      origins: [],
    });

    await signIn(w, lane.id, 'seller', 'tom');
    const context = { env: w.deps().env, cwd: w.project, processes: systemProcesses, browser: w.browser };
    const tool = createToolHandler(context);
    for (const [name, user] of [
      ['seller', 'tom'],
      ['web', 'web'],
    ] as const) {
      const looked = await command(w, 'look', ['--on', name]);
      assert.equal(looked.code, 0, looked.said);
      assert.match(looked.said, new RegExp(`^${name}:\n[^]*"Signed in as ${user}"`));
      const asked = await tool('look', { on: name });
      assert.match(asked.content.map(c => (c.type === 'text' ? c.text : '')).join('\n'), new RegExp(`Signed in as ${user}"`));
    }
    const unnamed = await command(w, 'look', []);
    assert.equal(unnamed.code, 2, unnamed.said);

    const again = await call(w, 'up', ['--on', 'seller']);
    assert.equal(again.code, 0, again.said);
    assert.doesNotMatch(again.said, /signed out/);
    assert.match((await command(w, 'look', ['--on', 'seller'])).said, /Signed in as tom"/);

    const asked = await call(w, 'up', ['--on', 'seller', '--signin']);
    assert.equal(asked.code, 0, asked.said);
    assert.match((await command(w, 'look', ['--on', 'seller'])).said, /Signed in as seller"/);
    assert.deepEqual(signins(w, lane.id), ['web', 'seller']);
    assert.deepEqual({ cookie: cookie(first), url: first.url, pid: first.browserPid, port: first.port }, before);
    assert.equal(open(w, lane.id, 'web'), first);

    const gone = await registry(w, 'release', ['--on', 'web']);
    assert.equal(gone.code, 0, gone.said);
    const leo = await signIn(w, lane.id, 'seller', 'leo');
    for (let i = 0; i < 2; i++) assert.equal((await call(w, 'up', ['--on', 'seller'])).code, 0);
    assert.equal(cookie(open(w, lane.id, 'seller')), leo, 'once the first browser was given back, the hook ran on the second');
  });

  test(`a parked lane's ${driver} browsers come back signed in as each was, and one given back takes only its own with it`, async t => {
    const w = world(t);
    shop(w, driver);
    const { lane } = await up(w.deps(), OPTIONS);
    const added = await up(w.deps(), { ...OPTIONS, platform: 'web', on: 'seller' });
    assert.equal(added.doctor.ok, true, failures(added));
    const tom = await signIn(w, lane.id, 'seller', 'tom');

    await parkIdle(w, lane.id);
    assert.equal(w.browser.sessions.size, 0);
    const { profile, keptLogin, hookLogin } = browser(w, lane.id, 'seller').paths;
    assert.equal(fs.statSync(keptLogin).mode & 0o777, 0o600);
    assert.deepEqual(
      [path.dirname(keptLogin), path.dirname(hookLogin)],
      [profile, profile],
      'a sign-in outside the profile outlives a lane that agentlane 0.8.0 ends',
    );
    w.browser.calls.length = 0;
    const woken = await call(w, 'exec', ['--', 'true']);
    assert.equal(woken.code, 0, woken.said);
    assert.equal(cookie(open(w, lane.id, 'seller')), tom);
    assert.deepEqual(
      w.browser.calls
        .flatMap(c => (c.startsWith(`${added.lane.browser?.session ?? ''} `) ? [c.split(' ')[2] ?? ''] : []))
        .slice(0, 3),
      ['about:blank', 'signin-kept.json.new', open(w, lane.id, 'seller').url],
      "loading a sign-in once the site is open empties the site's IndexedDB, where some apps keep theirs",
    );
    assert.deepEqual(signins(w, lane.id), ['web', 'web'], 'the hook signs its own user in again, and nobody else');
    assert.equal(fs.existsSync(browser(w, lane.id, 'seller').paths.keptLogin), false);

    const leo = await signIn(w, lane.id, 'web', 'leo');
    await parkIdle(w, lane.id);
    assert.equal((await call(w, 'exec', ['--', 'true'])).code, 0);
    assert.equal(cookie(open(w, lane.id, 'web')), leo, 'a first browser signed in by hand came back as the hook’s user');
    assert.equal(cookie(open(w, lane.id, 'seller')), tom);

    const kept = open(w, lane.id, 'web');
    const { paths, id } = browser(w, lane.id, 'seller');
    const own = open(w, lane.id, 'seller');
    const env = { ...own.env, PLAYWRIGHT_CLI_SESSION: 'other', AGENT_BROWSER_SESSION: 'other' };
    w.browser.start(driver, {
      ...env,
      PLAYWRIGHT_MCP_USER_DATA_DIR: path.join(w.root, 'other'),
      AGENT_BROWSER_PROFILE: path.join(w.root, 'other'),
      AGENT_BROWSER_ARGS: '--remote-debugging-port=1',
      PWTEST_CLI_GLOBAL_CONFIG: otherConfig(w),
    });
    w.browser.installKind[driver] = 'missing';
    fs.writeFileSync(paths.keptLogin, '{}');
    const first = browser(w, lane.id, 'web').paths;
    assert.equal(fs.existsSync(first.hookLogin), true);
    const back = await registry(w, 'release', ['--on', 'seller']);
    assert.equal(back.code, 0, back.said);
    assert.deepEqual([...w.browser.sessions.keys()], [kept.session], `${id} or a session opened beside it still runs`);
    assert.equal(cookie(kept), leo);
    for (const file of [paths.profile, paths.storageState, paths.keptLogin, paths.hookLogin]) {
      assert.equal(fs.existsSync(file), false, `${file} outlived the browser`);
    }
    const ended = await registry(w, 'release');
    assert.equal(ended.code, 0, ended.said);
    assert.deepEqual(w.browser.table, []);
    for (const file of [first.profile, first.storageState, first.hookLogin]) {
      assert.equal(fs.existsSync(file), false, `${file} outlived the lane`);
    }
  });
}

/** A playwright-cli config that gives a browser a debugging port of its own. */
function otherConfig(w: World): string {
  const dir = path.join(w.root, 'other-config');
  fs.mkdirSync(path.join(dir, '.playwright'), { recursive: true });
  const launchOptions = { args: ['--remote-debugging-port=1'] };
  fs.writeFileSync(path.join(dir, '.playwright', 'cli.config.json'), JSON.stringify({ browser: { launchOptions } }));
  return dir;
}

test('a second browser stays one for a second user when its first up failed and the first browser was given back since', async t => {
  const w = world(t);
  shop(w, 'playwright', { start: '[ ! -e broken ] && exec node site.ts' });
  const { lane } = await up(w.deps(), OPTIONS);
  fs.writeFileSync(path.join(w.project, 'broken'), '');
  process.kill(-(w.processes()[0]?.pid ?? 0), 'SIGKILL');
  assert.notEqual((await call(w, 'up', ['--platform', 'web', '--on', 'seller'])).code, 0);
  fs.rmSync(path.join(w.project, 'broken'));
  assert.equal((await registry(w, 'release', ['--on', 'web'])).code, 0);
  const seller = await call(w, 'up', ['--on', 'seller']);
  assert.equal(seller.code, 0, seller.said);
  assert.match(seller.said, /seller was started again and may be signed out/);
  assert.deepEqual([signins(w, lane.id), open(w, lane.id, 'seller').cookies], [['web'], []]);
});

test("up opens the lane's browser when it is closed and another Playwright session is open, and leaves that one as it is", async t => {
  const w = world(t);
  shop(w, 'playwright');
  w.browser.playwrightCli = true;
  const { lane } = await up(w.deps(), OPTIONS);
  const own = open(w, lane.id, 'web');
  const other = w.browser.start('playwright', {
    ...own.env,
    PLAYWRIGHT_CLI_SESSION: 'other',
    PLAYWRIGHT_MCP_USER_DATA_DIR: path.join(w.root, 'other'),
    PWTEST_CLI_GLOBAL_CONFIG: otherConfig(w),
  });
  for (const pid of [own.helperPid, own.browserPid, own.daemonPid]) w.browser.remove(pid);

  const again = await call(w, 'up', []);
  assert.equal(again.code, 0, again.said);
  assert.equal(new URL(open(w, lane.id, 'web').url).pathname, '/');
  assert.equal(w.browser.sessions.get('other'), other);
  assert.equal(other.url, 'about:blank');

  const released = await registry(w, 'release');
  assert.equal(released.code, 0, released.said);
  assert.deepEqual(w.browser.table, []);
});

test("with two websites the first browser of each is signed in by the hook, and a second one for either isn't", async t => {
  const w = world(t);
  for (const file of ['site.ts', 'signin.ts']) fs.copyFileSync(path.join(FIXTURE, file), path.join(w.project, file));
  const hooks = { signin: 'SIGNIN_USER=$AGENTLANE_ON exec node signin.ts' };
  w.write({
    apps: { shop: { service: 'site', hooks }, admin: { service: 'site', path: '/admin', hooks } },
    services: { site: { type: 'web', start: 'exec node site.ts', ready: { kind: 'http', path: '/health' }, timeoutSeconds: 10 } },
  });
  const { lane } = await up(w.deps(), OPTIONS);
  const added = [
    await up(w.deps(), { ...OPTIONS, on: 'admin' }),
    await up(w.deps(), { ...OPTIONS, app: 'admin', on: 'auditor', platform: 'web' }),
  ];
  assert.deepEqual(
    added.map(r => [r.on, r.signedOut === undefined]),
    [
      ['admin', true],
      ['auditor', false],
    ],
  );
  assert.deepEqual(
    ['shop', 'admin', 'auditor'].map(name => [
      new URL(open(w, lane.id, name).url).pathname,
      open(w, lane.id, name).cookies.length,
    ]),
    [
      ['/', 1],
      ['/admin', 1],
      ['/admin', 0],
    ],
  );
});

test('--signin is refused, and nothing is claimed, in a project without a signin hook', async t => {
  const w = world(t);
  shop(w, 'playwright', { hooks: false });
  const refused = await call(w, 'up', ['--platform', 'web', '--on', 'seller', '--signin']);
  assert.equal(refused.code, 2, refused.said);
  assert.match(refused.said, /has no signin hook for seller to run; nothing was changed/);
  assert.deepEqual(readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes, []);
});
