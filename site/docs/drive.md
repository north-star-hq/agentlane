---
title: "See and drive the app"
short: "Read the screen, try an action and turn working steps into a repeatable test."
summary: "Ask for the interactive controls on a screen. Tap one and see what changed. If a step fails, agentlane reports how far it got so the agent can decide what to try next."
---

Use [`look` and `screenshot`](mcp.md) on web and mobile through the CLI or MCP. On mobile, `run` drives the lane's device with Maestro YAML. On web, the agent uses [Playwright or agent-browser](browsers.md#playwright-or-agent-browser) through `exec`. Each call uses your session and folder to find its target.

## Several phones in one lane

With one phone, one browser, or one of each, no command needs a name. A lane with more takes `--on` with the name of the one you mean, which is its platform unless it was added under another name:

```sh
npx agentlane look --on android
npx agentlane run checkout.yaml --on ios
npx agentlane run checkout.yaml --on ios,android   # the same test on both at once
npx agentlane look --on all                        # every screen
```

`look`, `run`, `screenshot`, `record`, `evidence`, `device` and `driver` take it, and so do the [MCP tools](mcp.md), in a field called `on`. Every answer then starts with the name it came from. A command that leaves out the name when more than one phone or browser fits reads and changes nothing, and prints the same command for each of them. `run` and `device` need a phone, so one phone beside two browsers needs no name for those.

A platform's name also finds the only phone or browser of its kind, whatever it is called. A name the lane doesn't have is refused with the names it has, and is never created. A phone that was put away still counts, and naming it brings it back. One that the lane [came back without](lanes.md#parking) counts too, and naming it says how to get it back. In a lane with several phones or browsers, one whose last `up` failed is [brought up again](lanes.md#parking) before `run` reaches it, and any other call takes it as it is and says so. One that you gave back with `release --on` doesn't.

Each phone has a driver of its own, so you can read one while a flow runs on the other. The steps it records and the files it keeps are its own too.

### Several at once

Names with commas make the same call on each at the same time, and three screens take about as long as the slowest one. Each answer stands under its name, in the order you gave. When one fails, the others still answer, the first line says which failed, and the exit code isn't 0. With `--json` the answers are in `answers`, and `failed` lists the names.

`look` and `screenshot` also take `--on all`. Everything that acts on a phone, such as `run` and `device`, needs its names spelled out.

### One user on each phone

Tests that run at the same time share the lane's data, so give each phone its own test user. `--env` sets a value for every phone, and with a phone's name and a colon in front, for that phone alone:

```sh
npx agentlane run sign-in.yaml --on ios,android \
  --env PASSWORD=test1234 --env ios:EMAIL=anna@example.com --env android:EMAIL=ben@example.com
```

The flow reads `${EMAIL}` and `${PASSWORD}` on both. A value for a phone the run isn't for is refused before anything runs. Two tests that reset the same data still get in each other's way: run them one after the other, or in two folders.

Every flow under `run`, on one phone or several, also gets these:

| Variable                | What it holds                                                          |
| ----------------------- | ---------------------------------------------------------------------- |
| `${AGENTLANE_ON}`       | The phone's name, such as `ios`                                         |
| `${AGENTLANE_PLATFORM}` | `ios` or `android`                                                     |
| `${AGENTLANE_APP_ID}`   | The id of the app `up` installed there, or the one `--app-id` gives     |
| `${AGENTLANE_APP_NAME}` | The app's name in the config, in a project with [`apps`](config.md#apps) |
| `${AGENTLANE_METRO_PORT}`, `${AGENTLANE_WEB_PORT}` | The ports of [the app's own services](services.md#port-blocks-and-types), in a project with `apps` |

With `appId: ${AGENTLANE_APP_ID}` as its header, one flow file covers two apps whose ids differ. Maestro's own `maestro test` doesn't get these, so pass them there with `-e`.

### Do something on one, see it on the other

`--wait-for` has `look` answer once a text or an id is on screen:

```sh
npx agentlane run place-order.yaml --on ios
npx agentlane look --on android --wait-for "Order received"
```

The first line of the answer names the element it found and how long that took, or says that it was there already. The text can be part of a longer one, in any case, and an id has to be whole. A browser's page has no ids, so there it's text only. It looks for up to 30 seconds, or as long as `--timeout <seconds>` says, counted from its first read. When the time runs out, the command fails and shows the screen as it is. With several names, each waits for itself. A wait on one phone holds up no call on another, nor on its own.

## Reading the screen

```sh
npx agentlane look --interactive
```

On a device, `look` prints one line per element with its role, its id (the testID), its label and its state. On the example app's home screen:

```text
[button] id=home-increment "Add one"
[field] id=home-name-input "Type a name"
[switch] id=home-notify-switch
[button] id=home-open-sheet "Open sheet"
[button] id=home-open-details "Details"
[button] id=home-open-api "API"
```

| Flag                  | What it shows                                              |
| --------------------- | ---------------------------------------------------------- |
| `--interactive`       | Only what you can tap, toggle or type into                 |
| `--within <id\|label>` | Only that element's subtree                                |
| `--depth <n>`         | Only that many levels                                      |
| `--bounds`            | Each element's frame in points, for tapping by point       |
| `--raw`               | Maestro's own `inspect_screen` output                      |
| `--wait-for <text\|id>` | The screen once this is on it, as [above](#do-something-on-one-see-it-on-the-other) |
| `--timeout <seconds>` | How long `--wait-for` waits, 30 by default                 |

Elements below the fold are summed up on a last `Off-screen:` line. A read that comes back nearly empty, as on a map or a canvas, comes with a screenshot, so the agent can tap what it shows by point.

In a browser, the first line is `Page: "<title>" at <url>`, then one line per element, indented by nesting, as `[role] ref=eN "name"`. The ref is what the driver's CLI acts on, and it changes after navigation. A browser look has no bounds or raw mode. When the lane holds a device and a browser, `look` reads the device, and `--browser` picks the browser. `--on ios` and `--on web` work too.

## Running a flow

`run` takes Maestro YAML, runs it on the lane's device, and prints what changed on screen between the reads before and after:

```sh
npx agentlane run --yaml '- tapOn: { id: home-increment }' --app-id com.example.expoapp
npx agentlane run --yaml '- tapOn: { id: home-open-api }' --app-id com.example.expoapp
```

The driver filters out numbers it has seen change on their own, such as a ticking timer. An empty diff means it detected no change in the screen reads. For a custom view or a canvas, inspect the screenshot as well.

Use `--quick` with inline YAML to explore. File flows keep their own waits. For a regression test, run with the normal waits and assert the result. [Our Maestro fork](speed.md#our-maestro-patches) removes two waits from quick taps on Android.

### Decide whether to retry

If the agent tapped **Save** and the connection failed, tapping again could create a second record. A failed `run` reports whether **the failing step** reached the device when it can tell. Earlier steps may already have changed the app. If the driver can't identify the failed step in a flow, read the current state before you retry.

| Report | Next move |
| --- | --- |
| No | Check the suggested selectors, correct the failed step and retry it. |
| Yes | Inspect the resulting screen and any saved data before deciding whether to repeat the action. |
| Unknown | Read the app's state first. The action may have succeeded. |

A nearly empty accessibility tree can make a missing-label assertion pass by accident. For inline steps that can run individually, `run` rechecks absence as it goes. For a file or steps that must run together, it can recheck only assertions about the final screen. If the tree is too sparse to prove that previously unseen text is gone, the agent gets a failed assertion and a prompt to check the screenshot or select by ID.

A `takeScreenshot` in the YAML lands in the lane's logs folder, under `shots/`, and `run` prints each file's path.

## Screenshots

```sh
npx agentlane screenshot
npx agentlane screenshot --scale 0.5 --out home.jpg
npx agentlane screenshot --crop 0,100,390,300
```

A device's screenshot is a JPEG and a browser's is a PNG. `--crop` takes a region in points, as `look --bounds` prints them. Use `look` to find elements, which costs far fewer tokens, and `screenshot` to judge how the screen looks.

## Recording a flow

Every passing `run` step of the session is recorded, on each phone by itself. Once a probe works, save the steps as a flow and commit it:

```sh
npx agentlane record show
npx agentlane record save .maestro/add-item.yaml
npx agentlane record clear
```

Steps that came from a flow file keep its `${NAME}` placeholders, so the saved flow needs the same values at replay. Steps you typed keep what you typed, such as a claimed port: swap those for the flow's variables before you commit.

On web the agent writes a Playwright test alongside yours, using roles and labels that survive navigation. [Verify a change](verify.md#save-a-place-and-reload) shows the difference between inspecting a page and running a repeatable test.

## The warm driver

The driver keeps a Maestro session running for each active device. If the project configures a driver, `up` starts it ahead of the first call. Otherwise the first call starts it. Later calls reuse the same JVM and runner. [What makes it fast](speed.md) explains the measurements.

```sh
npx agentlane driver status
npx agentlane driver stop
npx agentlane driver start
```

The driver starts on its own at the first call when it isn't running. It stops when the lane is released or parked.

## Running Maestro under exec

The project's own Maestro flows run through `exec`, where `maestro` is agentlane's build, bound to the lane's device, with JDK 17 and the lane's runner token:

```sh
npx agentlane exec -- sh -c 'maestro test -e METRO_PORT="$AGENTLANE_METRO_PORT" -e API_PORT="$AGENTLANE_API_PORT" .maestro/api.yaml'
```

Run this in the Places example after bringing up a mobile lane. The single quotes leave the variables for the shell inside `exec`, which knows both ports. The [API flow](https://github.com/north-star-hq/agentlane/blob/main/examples/expo-app/.maestro/api.yaml) compares the app's configured API address with the port the server reports. Find the output and any screenshots in the [evidence folder](evidence.md).

In a lane with an iPhone and an Android phone, `exec --on android` runs the flows on that one, and `exec --on ios,android` on both at the same time. Without a name, `maestro` refuses and prints the command for each. See [A command for one phone or browser](up.md#a-command-for-one-phone-or-browser).
