---
title: Verify a change in the running app
label: Verify a change
short: Save a place in the browser, find it on a phone and test what happens after sign-out.
summary: "A save can look successful until you reload. A sign-out can look successful while the API still accepts writes. Use the Places example to see how an agent checks both the screen and the data behind it."
---

## Run the example

[Places](https://github.com/north-star-hq/agentlane/tree/main/examples/expo-app) is the app in the repository. It has a web app, an Expo app and an API backed by a SQLite database per lane. The homepage film uses a separate movie catalog called Marquee.

You'll need Git, Node 24 or newer and pnpm. The web checks run on macOS or Linux. The optional phone check needs [a Mac with the iOS tools](requirements.md#ios).

```sh
git clone https://github.com/north-star-hq/agentlane.git
cd agentlane
pnpm install --frozen-lockfile
pnpm run build
cd examples/expo-app
pnpm install --frozen-lockfile
```

Keep the same terminal open in `examples/expo-app`. If you're scripting the walkthrough, [pin the owner process](troubleshooting.md#doctor-cannot-confirm-the-owner) before starting the lane. The example links to the CLI you just built. It already has the [config](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/agentlane.json) and [feature map](https://github.com/north-star-hq/agentlane/tree/main/examples/expo-app/.agents/skills/run/features) that setup would write in your project.

## Start the web app

```sh
node_modules/.bin/agentlane up --platform web --no-setup
node_modules/.bin/agentlane doctor --platform web
```

You already installed the dependencies, so `--no-setup` skips that hook. Look for `resource db`, the API and web service checks, the web URL and a final `ready`. The browser starts signed in and runs in the background by default. Use `look` or a screenshot to inspect it, or [open a visible browser window](browsers.md#headed-browsers). This lane has no simulator yet.

If a check fails, follow the fix next to it and run `up` again. [Doctor](doctor.md) checks which checkout started each service, so a server left running in another worktree can't satisfy the check just by answering on the right port.

## Save a place and reload

> Save a place, reload the app and check that it's still there. Show me a screenshot and the test.

The [web feature page](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.agents/skills/run/features/web-places.md) gives the agent a useful rule. Use a unique name, because earlier tests in this lane may have added their own places.

```sh
node_modules/.bin/agentlane exec -- npx playwright test -g "a place added"
node_modules/.bin/agentlane exec -- playwright-cli reload
node_modules/.bin/agentlane look --browser
node_modules/.bin/agentlane evidence screenshot --browser
```

The [test](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/web/tests/signed-in.spec.ts) adds a place with a random suffix and a duration of 15 minutes. It reloads the page and checks the same name and duration in `GET /api/items`. Playwright Test uses a separate browser context, so reload the lane's own browser to see the new row. Note the name beginning with `Test place`.

Change the code and run the test again. [`exec`](up.md) reuses the running services, database and saved login. If you changed a service's environment, [restart just that service](up.md#restarting-one-service).

## Check what sign-out actually does

A bug report might read like this.

> Fix the bug that lets me save a place after signing out. Check that the API rejects the write and leave a regression test.

The example already includes a [passing regression test](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/web/tests/signed-out.spec.ts). Run it in the same lane.

```sh
node_modules/.bin/agentlane exec -- npx playwright test -g "signing out"
```

The test signs in through the form so it can end its own session. It clicks **Sign out**, checks for the sign-in screen and submits a new place to `POST /api/items`. The API must return `401`. A redirect alone would miss a server that still accepted the write.

## Check the same record on mobile

On a Mac, add an iOS simulator to this lane. You can skip to [cleanup](#release-the-lane) if you're testing only web.

```sh
node_modules/.bin/agentlane up --platform ios --no-setup
node_modules/.bin/agentlane doctor --platform ios
node_modules/.bin/agentlane exec -- sh -c 'maestro test -e METRO_PORT="$AGENTLANE_METRO_PORT" -e API_PORT="$AGENTLANE_API_PORT" .maestro/api.yaml'
```

The first build can take several minutes. The [Maestro flow](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.maestro/api.yaml) checks that the app displays the address it was given and that the server that answered reports the same port. It finishes on Home.

Replace `Test place eb144ab3` below with the full name you saw on web. Open the API screen, tap **Reload** and check for that exact record.

```sh
node_modules/.bin/agentlane run --app-id com.example.expoapp --yaml '
- tapOn: { id: home-open-api }
- extendedWaitUntil:
    visible: { id: api-result }
    timeout: 10000
- tapOn: { id: api-reload }
- assertVisible: ".*Test place eb144ab3.*"'
node_modules/.bin/agentlane look --device
node_modules/.bin/agentlane evidence screenshot --device
```

Check that the phone shows the same name and 15 minutes. The [mobile guide](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.agents/skills/run/features/mobile-api.md) describes this check and the error states to try.

<figure class="proof-pair">
  <a href="../assets/places-web.png"><img loading="lazy" alt="Places in Chrome shows Test place eb144ab3 for 15 minutes, served by port 41200." src="../assets/places-web.png" width="1280" height="720"></a>
  <a href="../assets/places-ios.jpg"><img loading="lazy" alt="The iPhone API screen shows the same Test place eb144ab3, 15 minutes and port 41200." src="../assets/places-ios.jpg" width="919" height="2000"></a>
  <figcaption>Our browser and iPhone both showed <strong>Test place eb144ab3</strong>, 15 minutes, served by port 41200. Open either screenshot to see the full capture. Your suffix and ports will differ.</figcaption>
</figure>

## Check isolation with a second lane

From a second session in a fresh worktree, install the dependencies, build the CLI and [start the web app](#start-the-web-app) as before. Run these commands in the second worktree's `examples/expo-app` folder.

```sh
node_modules/.bin/agentlane status
node_modules/.bin/agentlane look --browser
```

The lanes should have different API ports. Both should show the seeded places. Only the first should show the new record. In our run the second lane used port `41201` and still had exactly the three seeded places.

## Release the lane

Return to the **first terminal**, where you saved the place and captured the screenshots. List the evidence before you release that lane.

```sh
node_modules/.bin/agentlane evidence list
node_modules/.bin/agentlane release
```

Open the screenshot paths that `evidence list` printed. The example drops the lane's database on release. The [files](evidence.md) stay for seven days. If you opened a second lane, switch back to the **second terminal**. Confirm that its browser and services are still ready, then release it as well.

```sh
node_modules/.bin/agentlane doctor --platform web
node_modules/.bin/agentlane release
```

When the fix changes a user's path through the app, the [development loop](skills.md#dev-loop) calls for updating that feature page alongside the test. The next agent can start from the steps that worked.
