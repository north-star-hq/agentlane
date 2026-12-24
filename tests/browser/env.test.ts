import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { agentBrowserShim, playwrightConfig, playwrightShim, type Shim } from '../../src/browser/env.ts';
import { browserPaths } from '../../src/browser/paths.ts';
import { SUN_PATH_LIMIT } from '../../src/driver/paths.ts';
import { tempDir } from '../support/fakes.ts';

function forLane(cli: string[]): Shim {
  const session = 'agentlane-abcd1234';
  return { cli, lane: 'abcd1234', session, paths: browserPaths('/s', 'abcd1234', session), keepsLogin: false };
}

function shim(content: string): string {
  const dir = tempDir('browser-shim');
  const file = path.join(dir, 'shim');
  fs.writeFileSync(file, content, { mode: 0o755 });
  return file;
}

function run(file: string, ...args: string[]) {
  const result = spawnSync(file, args, { encoding: 'utf8' });
  return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
}

test("the lane's playwright-cli runs the pinned CLI with every argument, and refuses kill-all and install-browser", () => {
  const file = shim(playwrightShim(forLane(['/bin/echo', 'pinned cli'])));
  assert.deepEqual(run(file, '-s=x', 'click', 'e3'), { code: 0, out: 'pinned cli -s=x click e3', err: '' });
  const killed = run(file, '--browser', 'chrome', 'kill-all');
  assert.equal(killed.code, 2);
  assert.match(
    killed.err,
    /kill-all stops every Playwright browser on this Mac, other lanes' too\. Run playwright-cli close-all/,
  );
  const install = run(file, 'install-browser', 'chromium');
  assert.equal(install.code, 2);
  assert.match(install.err, /To install them: npx -y agentlane browser install$/m);
});

test("the lane's agent-browser refuses install and upgrade, and finds the pinned ffmpeg first on PATH", () => {
  const ffmpeg = tempDir('ffmpeg');
  fs.writeFileSync(path.join(ffmpeg, 'ffmpeg'), '#!/bin/sh\necho pinned ffmpeg\n', { mode: 0o755 });
  const file = shim(agentBrowserShim(forLane(['/bin/sh', '-c', 'ffmpeg; echo "$@"', 'agent-browser']), ffmpeg, null));
  assert.deepEqual(run(file, 'open', 'http://localhost:1/'), {
    code: 0,
    out: 'pinned ffmpeg\nopen http://localhost:1/',
    err: '',
  });
  for (const verb of ['install', 'upgrade']) {
    const refused = run(file, verb);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /pinned and installed by agentlane, .*To install them: npx -y agentlane browser install$/m);
  }
});

test("a session a command names gets neither the profile nor the ports of the lane's browser, and closing that browser keeps its sign-in", () => {
  const dir = tempDir('browser-keep');
  const session = 'agentlane-abcd1234';
  const paths = { ...browserPaths('/s', 'abcd1234', session), dir, keptLogin: path.join(dir, 'kept.json') };
  const kept = () => (fs.existsSync(paths.keptLogin) ? fs.readFileSync(paths.keptLogin, 'utf8').trim() : null);
  const cli = (file: string, body: string) => {
    fs.writeFileSync(path.join(dir, file), `#!/bin/sh\n${body}`, { mode: 0o755 });
    return [path.join(dir, file)];
  };
  const drivers = [
    {
      file: shim(
        playwrightShim({
          cli: cli(
            'pw',
            'case "$2" in state-save) echo "$1" > "$3" ;; esac\necho "$*|${PLAYWRIGHT_MCP_USER_DATA_DIR:-none}|$PWTEST_CLI_GLOBAL_CONFIG"\n',
          ),
          lane: 'abcd1234',
          session,
          paths,
          keepsLogin: true,
        }),
      ),
      env: { PLAYWRIGHT_CLI_SESSION: session, PLAYWRIGHT_MCP_USER_DATA_DIR: '/lane', PWTEST_CLI_GLOBAL_CONFIG: '/port' },
      other: '-s=other',
      own: '|/lane|/port',
      apart: `|none|${dir}`,
      saved: `-s=${session}`,
    },
    {
      file: shim(
        agentBrowserShim(
          {
            cli: cli(
              'ab',
              `case "$*" in "--json session list") echo '{"sessions":["${session}"]}' ;; *"state save"*) echo "$1 $2" > "$5" ;; *) echo "$*|\${AGENT_BROWSER_PROFILE:-none}|\${AGENT_BROWSER_ARGS:-none}" ;; esac\n`,
            ),
            lane: 'abcd1234',
            session,
            paths,
            keepsLogin: true,
          },
          null,
          null,
        ),
      ),
      env: { AGENT_BROWSER_SESSION: session, AGENT_BROWSER_PROFILE: '/lane', AGENT_BROWSER_ARGS: '--port=1' },
      other: '--session other',
      own: '|/lane|--port=1',
      apart: '|none|none',
      saved: `--session ${session}`,
    },
  ];
  for (const { file, env, other, own, apart, saved } of drivers) {
    const drive = (args: string, over: NodeJS.ProcessEnv = {}) => {
      const ran = spawnSync(file, args.split(' '), { encoding: 'utf8', env: { ...process.env, ...env, ...over } });
      assert.equal(ran.status, 0, ran.stderr);
      return ran.stdout.trim();
    };
    assert.equal(drive('click e3'), `click e3${own}`);
    assert.equal(drive(`${other} open x`), `${other} open x${apart}`);
    drive(`${other} close`);
    drive('click close');
    drive('close', { AGENTLANE_BROWSER_OWN_CALL: '1' });
    assert.equal(kept(), null, 'only the close of the lane’s browser keeps its sign-in');
    assert.equal(drive('close'), `close${own}`);
    assert.equal(kept(), saved);
    assert.equal(fs.statSync(paths.keptLogin).mode & 0o777, 0o600);
    drive(`${other} open x`);
    assert.equal(kept(), saved);
    drive('open x');
    assert.equal(kept(), null, 'a browser a command opened may sign in as someone else');
  }
});

test("playwright-cli's global config gives the browser the lane's debugging port", () => {
  const config = JSON.parse(
    playwrightConfig({ driver: 'playwright', session: 's', debugPort: 41_402, streamPort: null, createdAt: 0 }),
  ) as {
    browser: { launchOptions: { args: string[] } };
  };
  assert.deepEqual(config.browser.launchOptions.args, ['--remote-debugging-port=41402']);
});

test("the lane's agent-browser launches the browser it names, over one the caller's environment names", () => {
  const shell = "/data/browsers/chromium_headless_shell-1/it's here/shell";
  const echo = ['/bin/sh', '-c', 'echo "$AGENT_BROWSER_EXECUTABLE_PATH"', 'agent-browser'];
  const env = { ...process.env, AGENT_BROWSER_EXECUTABLE_PATH: '/elsewhere/shell' };
  const named = spawnSync(shim(agentBrowserShim(forLane(echo), null, shell)), [], { encoding: 'utf8', env });
  assert.equal(named.stdout.trim(), shell);
  const unnamed = spawnSync(shim(agentBrowserShim(forLane(echo), null, null)), [], { encoding: 'utf8', env });
  assert.equal(unnamed.stdout.trim(), '/elsewhere/shell');
});

test("agent-browser's socket folder moves to a short per-user one when the lane folder's path would be too long for a socket", () => {
  const short = browserPaths('/s', 'abcd1234', 'agentlane-abcd1234');
  assert.equal(short.agentBrowserSockets, '/s/lanes/abcd1234/browser/ab');
  const deep = `/${'d'.repeat(90)}`;
  const temp = '/var/folders/xx/yyyyyyyyyyyyyyyyyyyyyyyyyyyy/T';
  const long = browserPaths(deep, 'abcd1234', 'agentlane-abcd1234', () => temp);
  assert.ok(long.agentBrowserSockets.startsWith(`${temp}/ab-`), long.agentBrowserSockets);
  assert.ok(Buffer.byteLength(path.join(long.agentBrowserSockets, 'agentlane-abcd1234.sock')) <= SUN_PATH_LIMIT);
  const other = browserPaths(deep, 'ffff0000', 'agentlane-ffff0000', () => temp);
  assert.notEqual(other.agentBrowserSockets, long.agentBrowserSockets, 'two lanes share a socket folder');
  assert.equal(long.profile, `${deep}/lanes/abcd1234/browser/profile`);
  assert.equal(long.evidence, `${deep}/lanes/abcd1234/evidence`);
});
