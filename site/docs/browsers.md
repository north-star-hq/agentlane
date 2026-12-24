---
title: "Browsers for web apps"
short: "Each web lane gets its own browser profile and driver session."
summary: "Each web lane opens with its own Chrome profile and driver session. A project can load a test login before the first check. Use Playwright, agent-browser or your existing browser tests against that same running app."
---

## The lane's browser

A web lane's browser is Chrome for Testing with three things of its own:

- a **profile folder**, so its cookies, storage and sign-in are the lane's alone;
- a **debugging port** from the `browser` block, 41400–41439;
- a **driver session** named after the lane, such as `agentlane-4b5850b6`.

`up --platform web` starts it on the web app's page and prints the URL. `doctor`'s `browser` line checks that the browser on that port is the one on this lane's profile, not another lane's. A lane can have [more than one](#two-signed-in-users). When the lane parks, the browser and its driver's daemons stop and the saved login stays, so the next call opens the web app signed in. At release the browser and its driver's daemons stop, and the profile and the saved login are deleted. The evidence folder stays.

## Playwright or agent-browser

The project picks the driver in `agentlane.json`:

```json title="agentlane.json"
{
  "web": { "service": "web", "path": "/", "browser": { "driver": "playwright" } }
}
```

| Driver          | Version | CLI the agent uses | Window                                             |
| --------------- | ------- | ------------------ | -------------------------------------------------- |
| `playwright`    | 1.64.0  | `playwright-cli`   | Headless, or a window with `"headed": true`        |
| `agent-browser` | 0.39.0  | `agent-browser`    | Headless, on Chrome for Testing's headless shell   |

Playwright is the default. Choose agent-browser when the project already drives browsers with it. Both drive the same pinned Chrome for Testing. `headed` shows the window so a person can watch, and works with Playwright only.

The agent drives the browser through the driver's own CLI, run under `exec`, which binds it to the lane: it sets the driver's session, the web app's URL in `AGENTLANE_WEB_URL`, the saved login in `AGENTLANE_STORAGE_STATE`, and puts agentlane's pinned driver first on the PATH.

```sh
npx agentlane look --browser
npx agentlane exec -- playwright-cli click e5
npx agentlane exec -- agent-browser fill @e2 "ada@example.com"
```

In a lane with several browsers, `exec --on seller -- playwright-cli click e5` names the one to drive. Without a name, both CLIs refuse and print the command for each.

The guard hook denies a driver command aimed at another lane's session or port. The pinned wrappers refuse `playwright-cli kill-all`, which stops every Playwright browser on the machine, and the drivers' own install commands, which would replace builds other lanes use.

## Signing in

The `signin` hook gets the session the way a real client does, through the app's own sign-in endpoint with a test account. It writes the cookie or token it gets back to the file in `$AGENTLANE_STORAGE_STATE`, in Playwright's storage-state format. The lane's browser starts with it, so it opens signed in.

```js title="scripts/signin.mjs"
const url = new URL(process.env.AGENTLANE_WEB_URL);
const response = await fetch(new URL('api/session', url), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: TEST_ACCOUNT.email, password: TEST_ACCOUNT.password }),
});
const token = /(?:^|;\s*)session=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1];
writeFileSync(
  process.env.AGENTLANE_STORAGE_STATE,
  JSON.stringify({
    cookies: [{ name: 'session', value: token, domain: url.hostname, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
    origins: [],
  }),
);
```

`up` checks the file and keeps its values out of every log. In a project with a mobile app too, one `signin` hook serves both, branching on `$AGENTLANE_PLATFORM`. A page that shows a sign-in form means the hook or the account is wrong; fix that rather than signing in by hand.

## Two signed-in users

To have a buyer and a seller signed in at once, give the lane a second browser and name it:

```sh
npx agentlane up                               # opens the first browser, called web
npx agentlane up --platform web --on seller    # opens a second one on the same website
npx agentlane look --on seller
npx agentlane exec --on seller -- playwright-cli click e5
npx agentlane release --on seller              # gives it back, and the first one stays as it is
```

In a project with several websites in [`apps`](config.md#apps), say which one the second browser is for: `up --on seller --app shop`.

Both are on the lane's servers and data, so an order the buyer places shows up for the seller. Each has its own window, profile folder, debugging port, driver session and evidence, with either driver. `up`, a command or a release for one doesn't touch the other. A call that names neither is refused and lists the names, and each answer starts with the name it came from.

- **The second one starts signed out.** Most `signin` hooks know one test user, so running the hook again would make the seller the buyer. `up` says so and how to go on. Sign in through the app's own page, with the driver commands it prints.
- **Or let the hook do it.** `up --on seller --signin` runs the `signin` hook for that browser. The hook sees the name in `AGENTLANE_ON`, so it can pick the test user by it.
- **The sign-in stays until you give the browser back.** When the lane parks, the next call brings it back signed in as it was, and when a driver command closes it, `up --on seller` does. Two things don't come back: what a page keeps in `sessionStorage`, and session cookies of a browser that crashed. A sign-in that ran out meanwhile needs a new one.
- **Its saved login starts empty.** Playwright tests that start with `AGENTLANE_STORAGE_STATE` start signed out there. To start them as the seller, sign in there and save it with the driver, as in `playwright-cli state-save "$AGENTLANE_STORAGE_STATE"`.

Don't use `playwright-cli tab-new --isolated-context` for this. Its tabs have sign-ins of their own but share one current tab, and every command acts on that tab, so a click meant for the buyer can place the order as the seller. `look` says when it reads such a tab.

A driver session you open yourself with `playwright-cli -s=<name>` or `agent-browser --session <name>` is your own. It starts with an empty profile, `look` and `up` leave it alone, and it is closed when the lane parks or ends.

## Headed browsers

```json title="agentlane.json"
{ "web": { "browser": { "driver": "playwright", "headed": true } } }
```

A headed browser opens a window on the machine running the lane. To show a run to someone later, record a video instead, with `evidence video start` and `evidence video stop`.

## Your own Playwright tests

The project's Playwright tests can run in a lane too, against its services and signed in as its account, with `exec`:

```sh
npx agentlane exec -- npx playwright test
```

Under `exec`:

- `PLAYWRIGHT_TEST_BASE_URL` is the lane's web app, which Playwright Test uses as `baseURL` when the config sets none;
- `AGENTLANE_STORAGE_STATE` is the saved login, for `storageState`;
- `AGENTLANE_EVIDENCE` is the evidence folder, a good home for `outputDir` so a failed run's trace outlives the lane;
- the tests launch agentlane's pinned browsers, so the project's `@playwright/test` must be 1.64.x.

The example app's `playwright.config.ts` reads each of these when it's set and keeps its own behaviour when it isn't:

```ts title="playwright.config.ts"
export default defineConfig({
  outputDir: evidence ? `${evidence}/${process.env.EXAMPLE_RUN_STAMP}-playwright-test` : 'web/test-results',
  use: { baseURL: process.env.PLAYWRIGHT_TEST_BASE_URL ?? ownBaseUrl, trace: 'retain-on-failure' },
  projects: [{ name: 'signed-in', use: { ...chrome, storageState: process.env.AGENTLANE_STORAGE_STATE ?? OWN_LOGIN } }],
  webServer: process.env.AGENTLANE_WEB_URL ? undefined : ownServers,
});
```

A config with a fixed `baseURL` sends the tests to whatever server has that port, which can be another worktree's. `exec` [checks for that](up.md#whose-code-a-command-ran-against) before the first test, by adding a reporter of its own to the run through `PW_TEST_REPORTER`. The reporter prints nothing, and your own reporters run as before.

## Explore with Bombadil

[Bombadil](https://github.com/antithesishq/bombadil) chooses what to try next based on the page it sees. Its [default checks](https://antithesishq.github.io/bombadil/browser/3.3-default-properties-and-action-generators.html) catch problems such as uncaught JavaScript exceptions.

Use a test account and disposable data. Bombadil can submit forms or click Sign out in the same browser your agent uses.

In a project set up for web lanes, try a 30-second run with the default Playwright driver. `exec` starts the web lane if needed. `npx` fetches Bombadil without adding a project dependency.

```sh
npx agentlane exec --platform web -- sh -c '
  npx --yes @antithesishq/bombadil@0.9.0 browser test-external \
    --remote-debugger "$AGENTLANE_BROWSER_CDP" \
    --time-limit 30s \
    --output-path "$AGENTLANE_EVIDENCE/bombadil-$$.bin" \
    "$AGENTLANE_WEB_URL"
'
```

Keep the single quotes so the shell reads the variables after `exec` sets them. [`test-external`](https://antithesishq.github.io/bombadil/browser/5.1.2-bombadil-browser-test-external.html) connects to the lane's running Chrome browser, including any login your `signin` hook set up.

To check an app rule, such as whether a list stays sorted when someone adds an item, pass a [specification file](https://antithesishq.github.io/bombadil/browser/3.1-structure.html) after `"$AGENTLANE_WEB_URL"`. If you find a bug, turn the steps that reproduce it into a Playwright test.

To open the trace, run `npx --yes @antithesishq/bombadil@0.9.0 browser inspect` followed by the quoted path Bombadil prints. Run `npx agentlane release` when you're done. The trace stays in the [evidence folder](evidence.md) for seven days after release.

## Installing the browsers

`up` installs the driver and its browsers on first use. To do it ahead of time, or to see what is installed:

```sh
npx agentlane browser install
npx agentlane browser install --driver agent-browser
npx agentlane browser status
```

They go into agentlane's data folder, `~/.local/share/agentlane/`, shared by every project on the machine and checked against pinned sha256 sums. Never run `npx playwright install` for a lane; agentlane's builds are already there. `--from <dir>` takes the same archives from a folder instead of downloading them, and they are still checked. On a host with no pinned build, install Playwright's browsers yourself and point `AGENTLANE_PLAYWRIGHT_BROWSERS` at the folder.
