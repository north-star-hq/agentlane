---
title: "Evidence"
short: "Screenshots, video, traces and logs that outlive the lane."
summary: "A test tells the next agent what to repeat. A screenshot, recording or trace lets you see what happened on this run. agentlane keeps these files for seven days after release, even after it removes the test database."
---

## The evidence folder

Every lane has a folder in agentlane's state, `~/.local/state/agentlane/lanes/<id>/evidence` (`~/.local/state/agent-env/claims/<id>/evidence` on a Mac where 0.2.x kept its registry and this version has none of its own, as [the registry](lanes.md#the-registry) explains). Hooks and `exec` commands get its path in `AGENTLANE_EVIDENCE`. It survives `release`, and goes seven days after the lane ends, with the rest of the lane's files.

```sh
npx agentlane evidence list
```

Each `evidence` command prints the path of what it wrote, so an agent can cite the file in its report. When the lane holds a device and a browser, `--device` and `--browser` pick which one.

A lane with [several phones or browsers](drive.md#several-phones-in-one-lane) keeps the evidence of all of them in this one folder. `--on <name>` says which one a command is for, and the name is in the name of what it keeps, such as `20261224T101500Z-android-screenshot.jpg`. `evidence list` shows everything, and `evidence list --on android` what is kept under that phone's name. Files from before the lane had several carry no name, so that list only says how many there are. You can record two phones at once.

## Screenshots

```sh
npx agentlane evidence screenshot
```

The command saves a JPEG from a device or a PNG from a browser. When you have both in a lane, choose the target explicitly.

```sh
npx agentlane evidence screenshot --browser
npx agentlane evidence screenshot --device
```

The [Places walkthrough](verify.md#check-the-same-record-on-mobile) uses the two captures to compare the record on the web page with the one on the iPhone.

## Video

```sh
npx agentlane evidence video start
# drive the change
npx agentlane evidence video stop
```

On a simulator it records with `simctl`, as H.264. On an emulator it uses `screenrecord`, which Android caps at 180 seconds. In a browser it records a WebM of the page. A video suits a change a person will review.

## Traces

```sh
npx agentlane evidence trace start
npx agentlane evidence trace stop
```

What a trace holds depends on what it traces:

| Target               | The trace                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| A Playwright browser | Playwright's action trace, which `npx playwright show-trace` opens. It runs from `up` on, so a `stop` without a `start` covers the session so far. |
| An agent-browser browser | A DevTools performance trace, between a `start` and a `stop`.                                     |
| A device             | What agentlane saw: the driver's log, the flows that ran, the screenshots they kept, and the device's log over the traced time. |

## Logs

```sh
npx agentlane evidence logs --since 5m
```

One bundle of the lane's logs over a window: the services, the hooks, the driver, the device's log and the browser console. `--since` takes minutes, seconds or hours, such as `90s` or `2h`. With `--on <name>`, the hooks' logs are those of the hooks that ran for that phone or browser. The setup hook runs on every `up`, so its log there is from the last `up` for that one, or from the lane's own phone when `up` ran no setup for it.

## What each run leaves

Each command under `exec` leaves a record in the `runs` folder beside the evidence folder: its exit code, whether its tests ran [this worktree's code](up.md#whose-code-a-command-ran-against), the commit, and Playwright's own counts. [What each run leaves behind](up.md#what-each-run-leaves-behind) says what else is in it. It goes with the lane's other files, seven days after the lane ends.

## What a failure keeps

Evidence of a failure is kept without anyone asking:

- A failed `run`, and a failed command under `exec` on a browser lane, keep their own bundle: the trace, a screenshot, the screen or the page, and the driver's log or the console.
- `maestro test` under `exec` or in a hook writes its whole output to the evidence folder, its `takeScreenshot` files included, in a folder per run: `<stamp>-maestro-test-<pid>`, ending in `-failed` when the test failed. In a lane with several phones or browsers the phone's name follows the time, as in `<stamp>-android-maestro-test-<pid>`.

Each Maestro run is also linked into Maestro's own `~/.maestro/tests`, so a script that reads that folder keeps working. That folder holds the runs of every lane on the machine, though, so a script that runs in a lane should read `$AGENTLANE_EVIDENCE`.

The project's Playwright tests can write there too: point `outputDir` at a folder under `AGENTLANE_EVIDENCE`, as [Browsers for web apps](browsers.md#your-own-playwright-tests) shows, and a failed run's trace survives the next run and the release.
