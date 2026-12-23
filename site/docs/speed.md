---
title: "What makes it fast"
short: "How the Maestro fork, build cache and warm lanes cut the time between checks."
summary: "A new worktree can reuse an iOS build, a second browser test can reuse the running app, and a tap can reuse an open Maestro session. Each saves time at a different point in the development loop."
---

## The numbers

| Task | Speedup | Measured time | Baseline |
| --- | --- | --- | --- |
| Read an iOS screen with two simulators | **50×** | 0.12 s | 6.5 s with stock Maestro 2.8.0 |
| Get an iOS build in a new worktree | **14×** | 6.5 s from cache | 91.5 s to rebuild |
| Start an Android emulator | **8×** | 1.6 to 1.8 s with Quick Boot | 14.6 s cold |
| Repeat a Playwright test in the same lane | **3.4×** | 1.23 s | 4.25 s including app startup |

Each row times the named operation. For example, the cached iOS build took 6.5 seconds to retrieve. The app was running after 38.6 seconds. [Measurement notes](#how-these-were-measured) cover the versions, hardware and sample sizes.

An idle iOS simulator takes 0.9 GB in a lane, about **a quarter of the memory** it takes with all its background services on. [Background services](devices.md#background-services) says which are off and how to keep one on.

## Rerunning a browser test

Start with [the Places example](verify.md#run-the-example). From `examples/expo-app` with the browser installed and no lane open, run the same command twice in one shell.

```sh
time node_modules/.bin/agentlane exec --platform web -- npx playwright test -g "a place added"
time node_modules/.bin/agentlane exec --platform web -- npx playwright test -g "a place added"
node_modules/.bin/agentlane release
```

The first call prepared the database, started the API and web server, opened a signed-in browser and ran the test. The second call reused the running app. Both used agentlane. Both added a place with a fresh name, reloaded the page and checked the record in the API. The median total time went from **4.25 seconds to 1.23 seconds**.

## A warm Maestro session

A mobile agent may read the screen dozens of times while it works on a single change. Starting a JVM and an on-device runner for each read would put that cost on every step.

agentlane keeps one Maestro session per active device. Projects with a `driver` config start it during `up`. Otherwise the first [`look`, `run` or `screenshot`](drive.md) starts it. Later calls reuse that connection. The agent can ask for just the interactive controls, run several steps and get a diff of what changed.

## Our Maestro patches

We maintain a fork of [Maestro](https://github.com/mobile-dev-inc/Maestro) as [a series of patches](https://github.com/north-star-hq/agentlane/tree/main/maestro#patches) against a pinned upstream commit. The CLI downloads the patched build on demand and verifies its checksum. Existing Maestro flows still use YAML.

### Two iOS simulators can stay connected

iOS simulators share the Mac's loopback interface. In the stock build we measured, both runners tried to use port `22087`. Alternating between simulators repeatedly paid the cost of starting a runner. With a separate port per session, the measured screen read fell from 6.5 seconds to 0.12 seconds.

The fork builds on [Martin McGee's port allocation change](https://github.com/mobile-dev-inc/Maestro/pull/3647) and [Alex Gherschon's session recovery change](https://github.com/mobile-dev-inc/Maestro/pull/3385). It also releases ports on failure, cleans up orphaned `xcodebuild` processes and checks a token on requests to the iOS runner. iOS screen reads include element types, so `look --interactive` can filter down to controls.

### Android spends less time waiting

For exploratory taps, `run --quick` skips a fixed 750 ms window wait and the extra screen reads used to wait for the UI to settle. When you [save a flow](drive.md#recording-a-flow), agentlane removes the quick-tap options so a test can wait for the UI normally.

On launch, Maestro reads the app's declared permissions on the emulator instead of copying the entire APK back to the Mac. Looking up a device by serial contacts only the selected device, so another agent's emulator can keep working.

## A build cache your worktrees share

A JavaScript-only change can use an existing native build when the configured [cache inputs](build-cache.md) match. If another worktree is building the same key, agentlane waits for that build and installs the result. Different keys can build independently.

## A device pool

agentlane reuses [pool devices](devices.md#the-pool) of the requested type. When it has to create a simulator, it [copies one that has been through its first boot](devices.md#how-a-new-simulator-starts-fast), so a `claim --boot` that took 21 to 83 seconds takes 6 to 11. On Android, a clean emulator shutdown saves a Quick Boot snapshot for the next start. A new emulator still needs a cold boot.

## Lanes in parallel

Each lane can run on a separate device or browser. During startup, `up` can boot a device while the project's setup hook runs. If the pool is full, a new mobile lane [waits for a free device](lanes.md#queues).

## More simulators for a test suite

An iOS suite that distributes tests across destinations can [borrow extra simulators](devices.md#more-devices-for-one-command) with `exec --devices 3`. The count includes the lane's own simulator. If no others are free, the command uses the one it has. It returns borrowed devices when the command finishes.

## How these were measured

We used an Apple M4 Max with 48 GB of memory. The comparisons come from separate runs.

- **iOS screen reads.** We alternated between two simulators on another app, with 16 reads per simulator. The comparison used stock Maestro 2.8.0 and an early build with the runner port patch. The 50× figure describes that workload. We ran it again with Maestro 2.14.0 in December 2026. Stock 2.14.0 answers in 0.14 s, but with Settings open on one simulator and Contacts on the other, 6 of its 12 reads returned the wrong simulator's screen, without an error. agentlane's build of 2.14.0 returned the right one all 12 times, also in 0.14 s.
- **iOS simulator memory.** We booted an iPhone simulator in each of three lanes and added up the memory of its processes, with no app open. A few minutes after their first start the three took 2.9 GB together, against 12.4 to 12.9 GB with every service on. One that had settled took 0.9 GB, against 3.4 GB. The settled figures are the ones we compare.
- **iOS build.** We timed one build and one cache hit on the example app with agentlane 0.2.0. Retrieving the cached build and launching the app have different timings.
- **Android startup.** We timed two cold starts and two Quick Boot starts on a Pixel 8 emulator running Android 36. The 8× figure uses the slower Quick Boot time.
- **Web.** We measured five pairs of runs on the configured example at `35631ed` with Node 24.21.0 and Playwright 1.64.0. Each pair started with fresh agentlane state. We timed each `exec` from launch to exit, confirmed both records existed and released the lane. First runs took 4.19 to 4.30 seconds. Repeats took 1.22 to 1.24 seconds. The table reports the medians. Installation, agent thinking time and cleanup fall outside the timer.

## Run the warm benchmarks

Follow the [benchmark setup](https://github.com/north-star-hq/agentlane/blob/main/bench/README.md#rerunning-it) to prepare a clone. Run either command from the repository root. The first measures iOS and the second measures the browser.

```sh
node src/cli.ts bench --worktree examples/expo-app --cells warm
node src/cli.ts bench --worktree examples/expo-app --platform web --cells warm
```

These commands time operations on a running lane with your installed build. Reproducing the two-simulator comparison would also require the stock build, the patched build and the original app. For the first and repeat web test, use the [paired commands above](#rerunning-a-browser-test).
