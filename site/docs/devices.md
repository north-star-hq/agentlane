---
title: "Simulators and emulators"
short: "A pool of simulators and emulators, one per lane."
summary: "Each mobile lane gets an iOS simulator or Android emulator from a shared pool. You can choose the device type, set its location or permissions, and borrow extra simulators to split a test suite."
---

## The pool

Pool devices belong to agentlane, not to a project: simulators named `agentlane-pool-<id>` and emulators named `agentlane-emu-<id>`. A lane takes a free one of the type it asks for. Only when none is free, and the pool is under its size, does agentlane create one. A device stays in the pool after its lane ends, so the next lane doesn't wait for a new one.

| Setting            | Default | Set in                                      |
| ------------------ | ------- | ------------------------------------------- |
| Simulators         | 5       | `poolSize` in the registry's `config.json`  |
| Emulators          | 5       | `emulatorPoolSize`                          |
| Memory budget      | 20 GB   | `memoryBudgetGB`, counted at [2 to 4 GB per simulator](#background-services) and [4.5 or 6.5 GB per emulator](#lighter-emulators) |

The pool never touches a simulator or emulator you made yourself. Emulators run headless, without a window, audio or boot animation, and keep Android's Quick Boot snapshot, so a pool emulator that has booted once comes back in seconds. A lane releases its device by shutting it down, and so does a lane that parks after 30 minutes without a call; the next call gets it, or another pool device, back. [`park --on`](lanes.md#putting-an-android-phone-away) puts one Android phone away on request while its lane stays up.

On a Mac, agentlane starts emulators with settings of its own:

- **They draw on the Mac's GPU**, with the Android emulator's own `-gpu host`, since an emulator with no window otherwise draws on the processor.
- **They have [less memory](#lighter-emulators)** than the emulator would choose.
- **They send data over `adb` in packets of 16 KB**, where Android's own are 64 KB. This keeps the emulator connected while Maestro reads the screen or `adb pull` copies a large file. For each large packet Android needs a bigger piece of free memory, and when it finds none it drops the connection, so a flow fails halfway. This setting comes with the other two: an emulator that starts with neither of them is left as the Android emulator makes it, and can lose its connection under load.

An emulator that is already running when you update agentlane gets these settings the next time it starts.

An emulator that exits when it starts with these settings is started again with the memory the emulator chooses, and if it still exits, without the GPU too. One that hangs is started again with neither. All of that is in the same claim, and the claim says what it did. An emulator counts as hung when its Android has never answered `adb` 2 minutes 30 seconds after it started, not counting time the Mac slept. When the claim that started it was cut short, the next claim for the lane does the same. Releasing the lane ends a hung emulator too, which takes about a minute.

Emulators on that Mac then start without the setting that failed until you update the Android emulator. After a hang that is both, since nothing tells which it was. They also do once an emulator's Android has answered `adb` but not booted within the 5 minutes a claim waits. That claim fails, and the next one starts the emulator again without those settings. While emulators start that way, `up`'s `background services` step and `doctor`'s line of that name say so, with the reason. To try a setting again sooner, delete the file they name, `no-gpu.json` or `no-small-memory.json`.

A claim says so when its emulator hasn't booted after 30 seconds.

An emulator can't load a snapshot saved with another amount of memory. And Android goes on from a snapshot with the packets it had when that was saved, so agentlane skips one saved by a version that didn't set them. The first start of each pool emulator after you update agentlane is therefore a cold one, and so are starts where projects on different settings take turns with one emulator: one on agentlane 0.8.0 or older and one on a newer version, or one that keeps [everything on](#lighter-emulators) and one that doesn't. Such a start took 14 to 24 s here, against 6 to 7 s from a snapshot. Later starts with the same settings use the snapshot again. Update agentlane in every project on the Mac to avoid taking turns with an older version.

## How a new simulator starts fast

A simulator's first boot takes far longer than its later ones, because iOS sets itself up. agentlane goes through that once per device type and runtime, and copies the result into each new simulator:

|                                           | Without a template       | From a template        |
| ----------------------------------------- | ------------------------ | ---------------------- |
| `claim --boot` that creates its simulator | 21 to 83 s, median 49 s  | 6 to 11 s, median 7 s  |

These are five pairs of runs on iOS 26.5, one after the other, on a Mac that other builds kept busy. With every [background service](#background-services) on, a copy took 6 to 15 s there, and one new simulator without a template took almost 9 minutes, longer than `claim` waits for a boot. On iOS 26.1 a copy gains less, about 20 s against 24 to 39 s, because that version builds its list of installed apps again in each copy.

agentlane makes the template in the background, once the lane that asked for it is up and no other lane is starting. It boots a simulator named `agentlane-template-<id>-setup`, without the background services an app can do without, for as long as a first boot takes, keeps what that left in a simulator named `agentlane-template-<id>`, and deletes the first. `xcrun simctl list` and `status` show the template. No lane gets it, and agentlane never boots it.

agentlane makes one template at a time. Until the `-setup` simulator has shut down, it takes a place in the pool and counts for 4 GB of the memory budget. A lane, or a run under `exec --devices`, that needs either gets it: agentlane deletes the half-made template first, says so, and tries again an hour later at the earliest. If the `-setup` simulator can't be deleted, it keeps its place and its memory until it is gone, and the lane waits or is refused as when the pool is full.

- **What a copy starts with.** The background services its own lane needs, or every one with `keep: "all"`. Which ones the template went without doesn't come with the copy, and a copy starts quickly either way. On a busy Mac, an app may wait for StoreKit in a copy's first minute: in two of seven copies its first answer took 8 seconds and more than 15, against about 1 second in simulators made without a template. Two minutes later it came at once.
- **What a copy shares.** Nothing a person or a lane did. The [guard](guard.md) keeps agents off the `-setup` simulator. A command of your own can still land on it, such as one aimed at `booted`, and so can one of an agent whose project has an older agentlane. So agentlane throws the template away when that simulator holds a photo, a web page visit or an app that iOS didn't put there. It can't see a setting somebody changed, or what they typed into one of Apple's own apps. agentlane leaves out the clipboard, which Simulator puts into every simulator that boots, and the keychain, the permissions, the log and the identifiers iOS makes up once per device. Each copy makes its own, so two copies have different push tokens and vendor identifiers. They do share ids that Apple's own parts keep to themselves, such as those of its app folders and home screen icons.
- **When it is made again.** When the runtime or Xcode's simulator software changes, when the Mac's language, region or clock format changes, and when someone boots, erases or deletes the template, or Xcode's record of it can't be read in full. The simulator that finds the template out of date goes through a full first boot.
- **When it is deleted.** When no lane on this Mac can use it any more and nothing has used it for a week. A version of agentlane that leaves out other things makes a template of its own beside it.
- **When there is none.** On a runtime before iOS 18.5, until a moment comes when no lane is starting and the pool and the memory budget have room for one more simulator, and where `CI` is set, since that Mac is often used once. If a copy fails, `claim` and `up` say why, and the new simulator goes through a full first boot. If a template can't be made, `status` says why, and agentlane tries again a day later.
- **Disk.** A template takes about 160 MB. A copy shares the template's disk blocks until it changes them: after a first boot, 24 to 30 MB were its own.
- **Known limits.** While a template is made, a lane whose owner has exited can wait up to 2 minutes to be parked. When the process making one is killed, an older agentlane on the same Mac can take its place in the pool before this version has deleted the `-setup` simulator, so one simulator more than the pool allows can run until then. On a disk formatted as HFS+, which can't copy a folder this way, the template fails after its simulator has booted, and agentlane tries again a day later.

## Device types and runtimes

By default, an iOS lane gets the newest installed iOS runtime and the newest iPhone it supports. An Android lane gets the `pixel_8` profile and the newest installed Google APIs system image for the Mac's CPU. To pin a device, set it in `agentlane.json`:

```json title="agentlane.json"
{
  "app": {
    "platform": "ios",
    "bundleId": "com.example.shop",
    "launch": "dev-client",
    "device": { "type": "iPhone 17", "strict": true },
    "android": { "device": { "type": "pixel_8", "runtime": "36" } }
  }
}
```

`runtime` takes a simulator runtime, or an Android system image as a package id or an API level. Without `strict`, the type and runtime are a preference. A full pool hands the lane the free device nearest to what you asked for: the same type on another runtime first, then another type on the same runtime, then any free device. That can be another model altogether, such as an iPad for a lane that asked for an iPhone, and `up` says which device it took and why. With `strict`, a full pool deletes one free device of another type and creates yours in its place, so that lane's `up` pays for creating and booting a device, and it waits when no device is free. Set `strict` when your flows tap by point or were measured on one model, because on another screen the points land elsewhere. From the command line, `claim` takes the same choices:

```sh
npx agentlane claim --platform android --device-type pixel_8 --strict --boot
```

`up` takes a type too, for [a second phone of another size](#two-phones-of-one-platform) or for a lane's first. `npx agentlane device types` lists the names there are, for simulators and emulators, and `--platform ios` or `--platform android` lists one of them. A name this machine can't make is refused with that list, and nothing is changed.

## Two phones of one platform

To check a layout on a small and a large phone, or have two people use the app together, add a second phone under a name of your own:

```sh
npx agentlane up                                                                             # the project's usual iPhone, called ios
npx agentlane up --platform ios --on small --device-type 'iPhone SE (3rd generation)'       # a small one beside it
npx agentlane look --on small
npx agentlane release --on small                                                             # gives it back
```

- **Its type.** `--device-type` gives exactly that type or none: a full pool replaces a free device of another type, as with `strict`, and never hands you another model. Without it, the second phone is what the project's config asks for. A name keeps its phone's type, so `up --on small` brings a small one back, also after the lane was parked or when that simulator is gone. While the lane has two, the first phone keeps its type too. Once it is alone again, it goes by the config, as in a lane with one phone. Asking for another type under the same name is refused. `release --on small` frees the name.
- **Signed out.** A second phone for the same app and platform starts signed out, and the end of `up` says so. Most `signin` hooks know one test user, who would then be on both phones. Sign in by hand, or run `up --on small --signin`: the hook gets the phone's name as [`AGENTLANE_ON`](environment.md#only-in-some-commands), so it can pick another user, and from then on it runs for that phone on every `up`. `device reset-app --on small` leaves a phone that starts signed out signed out.
- **Its data.** A phone added beside another starts with nothing that somebody else left on its device, and so do both of two that one call brings up, as in `up --platform ios --on buyer,seller`. Before `up` installs the app there, it removes the app with its data and, on a simulator, the defaults written for it with `simctl spawn` and the whole keychain. A sign-in made by hand stays until you give the phone back, also when the lane was parked. If another lane used that device meanwhile, or the phone comes back on another one, its data is gone. That goes for the first phone too. The first call on the phone that goes through says so, also when the one that brought it back failed. Cookies in Safari or Chrome are not removed, so a sign-in page the app opens in the browser may still know somebody.
- **Who is signed in on the first phone.** Nobody, unless your `signin` hook signs somebody in. When the pool gives a lane a device that another lane has used, `up` removes the app's data there too, for a new lane and for one that comes back from parking. The first phone keeps what is on it when you add a second one later. A phone you got with `claim` is as the last lane left it. One you got that way, and never ran `up` for, comes back on another device as that one is. The call says that somebody else may be signed in there, and `up` for the phone starts its app with no data.
- **One build.** Both phones get the same build. Without a [build cache](build-cache.md), `up` installs what the lane's other phone runs when nothing git tracks or would track has changed since, and the build hook doesn't run again. Files git ignores, such as `.env`, aren't looked at: `--no-cache` builds anyway. With a build cache, a variant that `cacheableVariants` leaves out is built for each phone.

A platform's name stands for the only phone of that platform, whatever that one is called. With two, it stands for the one called that, such as `ios`. When neither is, commands refuse it and list the names.

Each emulator has a console and adb port pair, and so an adb serial, of its own. A lane can have [a phone of each platform](up.md#a-second-phone-in-the-same-lane), or more, on the same servers and data. Each takes a place in the pool and counts for the memory budget. To split one test suite over several devices while it runs, [borrow them for that command](#more-devices-for-one-command) instead.

## Background services

A simulator starts more than 200 iOS processes, most of them for things an app under test never asks for, such as Siri, News or the App Store. agentlane turns those services off before the simulator boots. A lane's simulator then needs about a quarter of the memory when idle and a third while an agent drives an app, so a Mac holds more lanes at once:

|                                       | Every service on | Off unless the app uses them |
| ------------------------------------- | ---------------- | ---------------------------- |
| iOS processes, idle                   | 213              | 71                           |
| Memory, idle                          | 3.4 GB           | 0.9 GB                       |
| Memory, the example app under Maestro | 4.2 to 4.5 GB    | 1.3 to 1.5 GB                |
| First boot, without a template        | 133 s            | 35 s                         |

These are two iPhone 17 simulators on iOS 26.5, measured side by side on a Mac that other builds kept busy. A later boot took from the same time to about half as long.

What an app needs stays on. `up` reads the built app: its entitlements, the frameworks it and its extensions link, its `Info.plist` and the files in its bundle. A feature the app shows a sign of using keeps its services on. `up` remembers the features for the lane whose build it read, so that lane's simulator, and any it borrows, start with them. A borrowed simulator also has on whatever the lane's own has on. A lane that has built nothing yet starts with what the last build of the same app on the Mac used. When a build starts using a feature that is off, `up` restarts the simulator before it installs the app, which takes a few seconds.

`up`'s `background services` step and `doctor`'s line of that name list what is on for the app and what is off, and `doctor` fails when the app needs something that is off:

```text
FAIL  background services: push is off in this simulator (a push token for the app, and pushes sent through Apple), and the app uses it (aps-environment)
        fix: node_modules/.bin/agentlane up (it restarts the simulator with what it lacks on)
```

These are the features, by the name that turns each one on:

<!-- generated: simulator features -->

agentlane can't see everything in the build. It misses a feature the app reaches without linking its framework, such as one it loads by name at run time. It reads the project's own app, not another app your flows open. When something in the app doesn't answer in a lane but works in a simulator you made, look for its name in the list of what is off, and keep it on:

```json title="agentlane.json"
{
  "simulator": { "keep": ["push", "search"] }
}
```

`"keep": "all"` runs every service, as Apple ships the simulator. Either change takes effect at the next `up`. `claim --boot` reads the same config as `up`, that of the folder it runs in or the nearest one above. For a lane without `agentlane.json`, it takes the same names:

```sh
npx agentlane claim --platform ios --keep push,search --boot
```

Some things work without their feature: `simctl push` and `agentlane device push` reach the app with `push` off, and so does a local notification, the photo picker, the contact picker, the share sheet, Safari's sign-in sheet and speech output. The app's own push token never arrives while `push` is off.

Two kinds of simulator run every service, and `doctor` says so: one on a runtime before iOS 18.5, which can't be told what to leave off, and one that agentlane didn't start, such as one that was already running when agentlane was updated, or one you booted yourself after a `claim` without `--boot`.

The memory budget counts a simulator at 4 GB until agentlane has started it with services off. Then it counts 2 GB, and a little more for each feature that is on: 0.7 GB for `widgets`, 0.06 GB for any other. It counts 4 GB again as soon as something else restarts it, and also with only a few services off, which `up` and `doctor` still list. When `up` restarts a running simulator because the app needs more, the simulator counts for more from then on, which can take the lanes past the memory budget until one of them ends.

Services are off for one start only. When anything else starts the simulator next, such as you or a project on an older agentlane, every service runs. So projects on different versions can share the pool. An older agentlane makes no template and copies none, so a simulator it creates goes through a full first boot. It never gives a template to a lane, and while one is made it counts its place in the pool and waits if it needs that place. The one exception is a lane whose own project goes back to a version before this one while its simulator runs: run `release` first, and `up` then starts it with every service.

The list of services comes from [simslim](https://github.com/MobAI-App/simslim).

## Lighter emulators

On a Mac, a lane's emulator takes about 2 GB less memory than one with the emulator's own settings, a little under a third, so more of them fit. Two things do that, and each needs the other:

- **Android has 1.5 GB of memory.** The emulator would give Android 16 2.5 GB. Android isn't told it is on a low-memory phone, so apps behave as they do on any other.
- **Up to ten preinstalled Google apps are off**, such as Messages, Photos and the Google app, which otherwise keep running in the background on an idle emulator.

|                                                    | The emulator's own memory, every app on | Lighter       |
| -------------------------------------------------- | --------------------------------------- | ------------- |
| Memory, idle                                       | 5.2 to 5.5 GB                           | 4.0 to 4.1 GB |
| Memory, after opening five apps                    | 5.7 to 6.3 GB                           | 4.1 to 4.3 GB |
| Memory, an Expo app driven by Maestro              | 5.8 to 6.4 GB                           | 3.8 to 4.4 GB |
| Memory, after opening five apps from a cold start  | 5.2 to 5.4 GB                           | 3.4 to 3.6 GB |

These are Pixel 8 emulators on Android 16, by the figure Activity Monitor shows, two to four runs each. All but the last row started from their Quick Boot snapshots. Apps took about 15% longer to open on the lighter one, 20 to 130 ms at the median. A minute of 1080p video in Chrome took 5.2 GB on the lighter one and 6.0 GB on the other.

Google Play services, the keyboard, Chrome, web views, the photo picker, the camera, Maps and Gmail stay on, and so do push, notifications, location and Google sign-in. An app that shows a sign of needing one of the others gets it: `up` reads the permissions and `<queries>` of the installed app, and turns on what they point to before it launches the app. That takes a second or two and no restart. `up`'s `background services` step and `doctor`'s line of that name list what is off, and `doctor` fails when the app needs something that is off.

These are the features, by the name that turns each one on. Settings' search, Digital Wellbeing and Personal Safety are off as well, with no name of their own.

<!-- generated: emulator features -->

An app can open a `tel:` or `sms:` link without declaring it. If yours does, keep `calls` or `messages` on in `simulator.keep`, the same list the iOS features go in:

```json title="agentlane.json"
{
  "simulator": { "keep": ["calls", "speech"] }
}
```

`"keep": "all"` gives the emulator its own memory and every app. `up` restarts a running emulator for that. For a lane without `agentlane.json`, `claim --platform android --keep calls,speech` takes the same names. agentlane 0.8.0 and older refuse a config that names `speech`, `assistant`, `photos` or `text-intelligence`.

An app that needs a lot of memory itself, such as a large game, may want `"keep": "all"` too. When Android runs short, it first ends apps nobody is looking at, as a phone does.

The memory budget counts an emulator at 4.5 GB, and at 6.5 GB once it runs with the memory the emulator chooses, for `"keep": "all"` or because it wouldn't start with less.

When this version of agentlane puts an emulator back in the pool, it turns every app on again. agentlane 0.8.0 and older can't. So when projects on one Mac use different versions, a project on an older one can get an emulator with those apps off:

- after an older agentlane put it away, because its lane had been idle or its session had ended, or
- after the emulator died, as in a crash or when the Mac restarts, and no lane on a newer agentlane has started it since.

That project is then without calls, messages, speech recognition, text to speech, the assistant, Google Photos and on-device text intelligence, and without Settings' search, Digital Wellbeing and Personal Safety. A `tel:` or `sms:` link finds nothing to open it, and the older agentlane doesn't say why. The apps stay off until a lane on a newer version uses that emulator. Updating agentlane in every project on the Mac ends this.

## Capture hygiene

A screenshot from one lane should look like one from any other. `up` sets each device to the same state and reads every setting back, and `doctor`'s `hygiene` line checks it again.

| Step           | iOS simulator                                                  | Android emulator |
| -------------- | -------------------------------------------------------------- | ---------------- |
| Location       | 37.3349, -122.009, unless `hygiene.location` says otherwise     | The same         |
| Appearance     | Light, unless `hygiene.appearance` says `dark`                 | The same         |
| Status bar     | 9:41, full Wi-Fi and cell bars, battery at 100%                | Not set          |
| Keyboard       | The hardware keyboard disconnected, so the software one shows  | Not set          |
| Keyboard intro | The slide-to-type intro marked as shown                        | Not set          |
| Animations     | Not set                                                        | Off, so screen reads settle |

On a simulator, `up` also approves the app's URL scheme (`app.scheme`) before boot, so opening a link never stops at an "Open in" prompt.

When an XCTest session ends on a simulator, as when an `xcodebuild test` run finishes, the simulator turns its simulated location off, and the app stops receiving one. So when a command under `exec` ends one on the lane's own simulator in its last minute, `exec` sets the hygiene location again before it returns, and says so on stderr. A location the command set after its last test run stays as the command left it, and so does one it cleared more than a second after that run ended. `exec` takes a stop of the simulated location within a second of a session's end for the session's, so a location cleared sooner comes back. A simulator `exec --devices` borrowed gets its hygiene again at its next borrow. When a session ends outside `exec`, as with `driver stop`, or earlier in a long command, `doctor`'s `hygiene` line warns a few minutes later, and `up` sets the location again.

Your app's own first-run screens, such as onboarding, a what's-new sheet or a permission prompt, are the project's to clear. The run skill names each one and how the `signin` or `launch` hook clears it.

## More devices for one command

A UI-test suite that splits its tests across simulators or emulators finishes sooner on several than on the lane's one. `exec --devices` lends a command more of them from the pool for as long as it runs:

```sh
npx agentlane exec --devices 3 -- ./scripts/ui-tests.sh
```

`--devices` is the number of devices the command wants, the lane's own included: simulators on an iOS lane, emulators on an Android lane. `exec` borrows the rest from the pool: free devices of the lane's own device type and runtime first, then new ones while the pool has room and the memory budget allows. For an emulator, that is the AVD's device profile and system image. In a lane with several phones, `--on` says which one to add to, as in `exec --on android --devices 3`. It takes what it can get at once and never waits for more, so the command always runs, on the lane's own device alone when the pool has none to spare or another lane is waiting for one. `exec` boots each borrowed simulator or emulator and applies the lane's [capture hygiene](#capture-hygiene) to it. It installs no app and starts no driver there. `xcodebuild` and Gradle's connected tests install the app on each device they test on, but Maestro doesn't, so a shard that runs Maestro flows on a borrowed device installs the lane's build there first, as the script below does.

Each borrowed emulator needs a console and adb port pair of its own in 5554-5585, the only ports a running adb server scans. `exec` boots it on a pair that no lane, other borrowed emulator or other process holds, and keeps that pair until it gives the emulator back, so free pairs can also limit how many it gets. It then applies the lane's hygiene and the lane's `adb reverse` rules, so the emulator reaches the lane's bundler and servers at the same `localhost` ports as the lane's own. An emulator loses its reverse rules when its adb connection resets, so `exec` puts back the rules missing on the lane's own emulator before the command, and again after it ends, once the emulator answers and as long as the lane still holds it.

The command gets `AGENTLANE_DEVICES`, its devices separated by commas with the lane's own first, each named as `AGENTLANE_DEVICE` names the lane's own: a simulator by its UDID, an emulator by its adb serial, such as `emulator-5582`. `AGENTLANE_DEVICE` stays the lane's own. The command also gets `AGENTLANE_APP`, the file `up` installed the lane's app from, for installing on the borrowed devices: the `.app` folder on iOS, the `.apk` on Android. That is the build hook's `output`, or the build cache's copy of it when `up` served the build from the cache. `AGENTLANE_APP` is unset, and `exec` says why, when `up` knows no file it installed the app from: the project has no build hook, or its build hook installs the app itself and `up` ran it, with no `output` in the config, or `up` last ran from an older version, which recorded no file, or not which app the file is a build of. Set `app.output`, or `app.android.output` for Android, to the file the build hook writes, and run `up`. `up` reads `output` only with a build hook, so a project with no build hook needs one first: a hook that builds the app, or copies it from where the project's own build puts it, to the file `output` names. `AGENTLANE_APP` is also unset once that file is gone, or has changed since `up` installed it, as after a build outside `up`, or is a build of another app than the config names, as after an `up` for a new `bundleId` that did not install the new app, or when `up` didn't find the config's app on the lane's device after it installed the file, so the borrowed devices never get a build other than the one the lane's own runs. Run `up` again to install the new build on the lane's own. `exec` says on stderr how many devices the command got and why not more:

```text
agentlane exec: the command has 2 of the 3 simulators it asked for in AGENTLANE_DEVICES: the lane's own and 1 borrowed from the pool until it ends (agentlane-pool-4f2a9c), because no other iPhone 17, iOS 26.5 simulator is free, and the pool has no room for another: 5 of at most 5 simulators
```

An XCUITest script can hand every id to one `xcodebuild` run, a `-destination id=<udid>` for each. With more than one destination, `xcodebuild` prints no `Executed N tests` lines, as seen with Xcode 26.6, so count the run's tests from the result bundle it writes. Pass `-resultBundlePath <path>` to put the bundle where the script can find it; `xcrun xcresulttool get test-results summary --path <path>` then prints the result with the total, passed, failed and skipped counts as JSON, and `xcrun xcresulttool get test-results tests --path <path>` lists every test.

Which tests run on which device is the test tool's choice. A script written for several devices reads the ids, gives each its share of the tests, and waits for all of them. Under `exec` without `--devices`, `AGENTLANE_DEVICES` is unset, so this one runs every test on the lane's own device, `AGENTLANE_DEVICE`. With neither set, as outside `exec`, it fails rather than pass with no tests run, and so it does in a lane with several phones when `exec` names none, where `AGENTLANE_DEVICE` [starts with `none`](environment.md#in-a-lane-with-several-phones-or-browsers):

```sh title="scripts/ui-tests.sh"
#!/bin/sh
devices=${AGENTLANE_DEVICES:-${AGENTLANE_DEVICE-}}
if [ -z "$devices" ]; then
  echo "no device to test on: run this under agentlane exec" >&2
  exit 1
fi
case $devices in none*)
  echo "no phone was named: run this under agentlane exec --on <name>" >&2
  exit 1 ;;
esac
set -- $(printf %s "$devices" | tr , ' ')
pids=''
tree() {
  for pid in "$@"; do
    echo "$pid"
    tree $(pgrep -P "$pid")
  done
}
stop() {
  kill $(tree $pids) 2>/dev/null
  exit "$1"
}
trap 'stop 130' INT
trap 'stop 143' TERM
trap 'stop 129' HUP
shard=0
for udid in "$@"; do
  ./scripts/ui-test-shard.sh "$udid" "$shard" "$#" &
  pids="$pids $!"
  shard=$((shard + 1))
done
failed=0
for pid in $pids; do wait "$pid" || failed=1; done
exit "$failed"
```

The traps stop each shard and every process below it, such as a test tool it runs through a wrapper, when the script is interrupted or stopped. `sh` starts background jobs with Ctrl-C ignored, so they would otherwise run on.

Each shard gets a device's id, its own number and the number of shards. This one runs its share of the Maestro flows in `.maestro`, the `.yaml` and `.yml` files other than Maestro's `config.yaml`, and fails when the suite has no flows, so a script run from the wrong folder doesn't pass. A borrowed device keeps the apps on it, and their data, from the last run that used it, and an emulator keeps them through its quick-boot snapshot too. So on a borrowed device the shard first removes the app, which `app` names by its bundle id or package name, when the device has it, and fails when it can't remove it. Then it installs the lane's build from `AGENTLANE_APP` with the installer for that kind of file, and fails when there is none to install. Each run then starts there with the app's files, preferences and saved state gone. A simulator's keychain stays, though, so an app that keeps a sign-in in the keychain finds it there still. A shard that needs that gone too runs `xcrun simctl keychain "$device" reset` before the install, which deletes every app's keychain items on that simulator. The shard leaves the lane's own device alone, which already runs that build, so the app there keeps running. For a clean app there too, run `agentlane device reset-app` before the suite:

```sh title="scripts/ui-test-shard.sh"
#!/bin/sh
device=$1 shard=$2 shards=$3
app=com.example.shop
set --
found=0
for flow in .maestro/*.yaml .maestro/*.yml; do
  case "$flow" in
    .maestro/config.yaml | .maestro/config.yml) continue ;;
  esac
  if [ ! -f "$flow" ]; then continue; fi
  if [ $((found % shards)) -eq "$shard" ]; then set -- "$@" "$flow"; fi
  found=$((found + 1))
done
if [ "$found" -eq 0 ]; then
  echo "no Maestro flows in .maestro" >&2
  exit 1
fi
if [ "$#" -eq 0 ]; then exit 0; fi
if [ "$device" != "$AGENTLANE_DEVICE" ]; then
  case "${AGENTLANE_APP-}" in
    *.app)
      if xcrun simctl get_app_container "$device" "$app" >/dev/null 2>&1; then
        xcrun simctl uninstall "$device" "$app" || exit
      fi
      xcrun simctl install "$device" "$AGENTLANE_APP" || exit
      ;;
    *.apk)
      if adb -s "$device" shell pm list packages "$app" | grep -qx "package:$app"; then
        adb -s "$device" uninstall "$app" >/dev/null || exit
      fi
      adb -s "$device" install "$AGENTLANE_APP" || exit
      ;;
    *)
      echo "AGENTLANE_APP names no .app or .apk to install on $device" >&2
      exit 1
      ;;
  esac
fi
exec maestro --udid "$device" test "$@"
```

On an Android lane each shard gets an emulator's adb serial, which Maestro takes with `--udid`. Under `exec` on an Android lane, and in its `signin` hook, `adb` is the SDK's. There, and in the lane's other hooks and its services, `ANDROID_SERIAL` names the lane's own emulator, so `adb` with no `-s` and Gradle's connected tests use that one. In a lane with several phones that holds for `exec --on` with the emulator's name. A shard that runs Gradle's connected tests sets `ANDROID_SERIAL` to its own serial, and Gradle installs the app and runs them on that emulator alone.

On Android, a flow's `launchApp` with no `permissions:` makes Maestro copy the whole app from the emulator to the Mac. A busy emulator, such as one just booted for a borrow, sometimes drops that connection, and the flow fails with `device offline`. On a Mac the [smaller packets](#the-pool) agentlane sets take away the cause we know of. The reset also drops that emulator's `adb reverse` rules, so its later flows can't reach the lane's servers either. `exec` puts the rules back on the lane's own emulator when the command ends, and a borrowed one goes back to the pool without them. Give `launchApp` the permissions the app needs, such as `permissions: { notifications: allow }`.

With the pool full, the same script gets one id, the lane's own, and runs every test there as one shard. A script that counts the ids should run the whole suite on that one device, as it would without `--devices`. It should not switch on its test tool's own parallel mode there instead.

While the command runs, the borrowed devices count as the lane's. The lane's agent can aim `simctl` commands at a borrowed simulator, and `adb -s` commands at a borrowed emulator. The `maestro` the command runs takes `--udid` naming one for as long as the loan lasts. An `agentlane exec` that the command runs on the same lane passes `AGENTLANE_DEVICES` on to its own command, and `AGENTLANE_APP` while it still names the lane's build, saying why when it drops it, and borrows and gives back nothing itself. Once the loan has ended, it passes on the lane's own id alone. The [guard](guard.md) denies the borrowed devices to every other lane's agent until they are back in the pool, even after the lane that borrowed them is released. Once an emulator is back, its serial belongs to whichever lane runs an emulator on that port pair next. `status` lists each borrowed device with the lane and the `exec` that borrowed it, and an emulator with its adb serial. A borrow belongs to that `exec`, not to the lane: the lane still holds one device, and releasing it gives back nothing the command borrowed.

An agent's guard is the agentlane its own project has installed. A project on the same Mac that still has agentlane 0.6.4 or older can't see borrowed devices, so its guard lets its agents aim at them. Its `claim` and `status` leave them alone. From 0.5.0 on, its claims never take a borrowed emulator's port pair. An older one's claim can, in the seconds before the borrowed emulator opens its ports, and one of the two emulators then fails to boot. Update agentlane in every project whose agents share the Mac with `exec --devices`.

With borrowed devices, the command runs in a process session of its own, and `exec` passes Ctrl-C, SIGTERM and SIGHUP, as from a terminal that closes, to the command's process group. When the command ends, however it ends, `exec` stops each process still running in that group, with SIGTERM and then SIGKILL 5 seconds later, and says on stderr which ones it stopped. Only then does it shut the borrowed devices down and put them back in the pool, freeing each emulator's port pair. If `exec` itself is killed with SIGKILL, the command's process group is stopped the same way, and the next claim or borrow on the Mac, or the sweep, takes the devices back.

`exec` stops the command's process group and nothing outside it. A worker that moves into a process group of its own, such as one GNU `timeout` starts without `--foreground`, a background job of a script with `set -m`, or a detached child, is not stopped, and can keep running after the devices are given back. A borrowed emulator's serial can name another lane's emulator once it is back, so such a worker's `adb -s` can reach that lane's emulator. Wrap shards in `timeout --foreground` rather than plain `timeout`, and start them from a process that waits for them, as the script above does. Either way, the lane's `maestro` refuses a device once it has been given back, since its loan has ended.

In its session the command has no controlling terminal. `/dev/tty` doesn't open, Ctrl-Z stops `exec` while the command runs on, and the command doesn't see the terminal resize. Give a command that would prompt its answers in flags or a file. A command that needs the terminal keeps it under `exec` without `--devices`, and under `exec --devices` when nothing was borrowed.

The memory budget counts a borrowed simulator at 4 GB until it has booted, then [as it counts the lane's own](#background-services), and an emulator [at 4.5 or 6.5 GB](#lighter-emulators). A simulator that runs every background service was measured using 5.2 to 6.0 GiB during a UI-test suite, more than the 4 GB it counts for. Lower `memoryBudgetGB`, `poolSize` or `emulatorPoolSize` on a Mac that swaps during a run.

`--devices` is refused, with exit 2, on a lane with no simulator or emulator, such as a web lane or one with the project's data alone.

## Device controls

Settings that aren't taps are commands, on the lane's own device:

```sh
npx agentlane device location 51.5072,-0.1276
npx agentlane device permission grant photos com.example.shop
npx agentlane device appearance dark
npx agentlane device push com.example.shop payload.json
npx agentlane device clipboard set "SAVE20"
npx agentlane device open "shop://orders/42"
npx agentlane device reset-app
```

On an emulator, `location clear`, `push` and `clipboard` have no adb equivalent and refuse with the reason. `permission` there takes the package name and grants the Android permissions behind the service that the app declares. A grant before the app asks keeps its prompt from appearing at all.

### A clean start for the app

`device reset-app` gives the app a clean start on the lane's simulator or emulator in seconds, without erasing the device. Use it before a test that needs the app as it is on first launch, such as a test of state restoration on a simulator other tests have used.

When the app isn't installed, as after a script removed it, `reset-app` first installs the build `up` installed there, the same file `exec --devices` passes as `AGENTLANE_APP`, then carries on from step 3 of the lists below. It refuses, before it touches the device, when it has no such build to trust: `up` recorded no file it installed the app from, or didn't find the app on the device after installing it, that file is a build of another app than the config names, or it is gone or has changed since `up` installed it. It says why, as `exec` does for `AGENTLANE_APP`, and how to put the app back: with a build hook, `up` installs it. With no build hook, `up` only checks that the app is there, so install it the way the project does, then run `up`.

On a simulator it:

1. Stops the app, and waits until it is gone.
2. Copies the build installed on the simulator, removes the app and installs that copy again, so its data, preferences and saved state go, and `doctor` still finds the build `up` installed.
3. Resets the simulator's keychain. That deletes every app's keychain items on the simulator, not only yours. On [a second phone](#two-phones-of-one-platform) that starts signed out, it also deletes the defaults written for the app with `simctl spawn`, which outlast it.
4. Restarts SpringBoard while the app is stopped, so SpringBoard gives the app a new scene, and waits until SpringBoard can launch apps again.
5. Sets the location again, and launches the app as `up` does, with the bundler pin and dials `up` keeps in the app's preferences.
6. Runs the project's `signin` hook where `up` does, when the project has one.

On an emulator it:

1. Stops the app.
2. Clears its data with `pm clear`, so its files, preferences and caches go. That also takes back its runtime permissions, including any that `device permission grant` gave it. `up` grants none, so `reset-app` grants none back, and a test that needs one grants it again afterwards.
3. Launches the app as `up` does: the dev client through its link, a `bundler-pin` app over the `adb reverse` rule `up` put in place, or the `launch` hook, each with the dials as intent extras.
4. Runs the project's `signin` hook where `up` does, when the project has one.

It prints what it did, that it installed the lane's build when the app was missing, and how long it took. Afterwards the app is as `up` leaves it, and `doctor` reads as it did before, or as it did after `up` when `reset-app` installed the missing app. On a simulator, a `reset-app` stopped after it removes the app and before it installs it again, as by Ctrl-C, leaves the app removed. The next `reset-app` installs the build `up` installed while that build is unchanged, and refuses otherwise. With a build hook, the next `up` installs the app again too. With no build hook, put back the copy of the build `reset-app` keeps in a `reset-app-` folder inside the lane's log folder, which `AGENTLANE_LOGS` names: `agentlane exec -- sh -c 'xcrun simctl install "$AGENTLANE_DEVICE" "$AGENTLANE_LOGS"/reset-app-*/*.app'`, then `agentlane up` launches it. A `reset-app` stopped while it installs a missing app leaves the app missing or installed, and running `reset-app` again finishes the job.

`reset-app` refuses while the driver runs a flow from `agentlane run` or the MCP `run` tool, and names the flow. It can't see a test run or a flow started any other way, such as an XCUITest run under `agentlane exec -- xcodebuild test` or a flow under `agentlane exec -- maestro test`, so run it before those start, never beside them: the app would be stopped and started clean in the middle of the run.

## Pruning the pool

Pool devices take disk. `prune` lists what takes disk and nothing uses, each with its size, and `prune --yes` deletes it:

```sh
npx agentlane prune
npx agentlane prune --yes
```

- The pool simulators and emulators no lane holds. One that is booted, starting or stopping is shut down first.
- The [templates](#how-a-new-simulator-starts-fast) new simulators are copied from. The next lane that takes a simulator has them made again. prune also deletes what is left of one when the process making it has ended.
- Simulators and emulators named like pool devices or templates (`agentlane-pool-*`, `agentlane-template-*`, `agentlane-emu-*`, `agent-env-pool-*`, `agent-env-emu-*`) that no registry records. prune deletes one of these only while it is shut down, and never shuts one down to delete it. It goes by the name alone, so it lists a simulator you gave such a name as agentlane's.
- What 0.2.x left: its Maestro and browser downloads in `~/.local/share/agent-env`, and its build cache in `.git/agent-env` of this repository and of every folder a registry names. prune deletes them only while no registry 0.2.x may use has a lane or a waiting claim.

A device that a release or a claim is shutting down or deleting is kept, and the listing names the process doing it. Each deletion locks the registries and checks again that none of them records the device, so a device a lane of either version claimed in the meantime is kept.

prune reads the registries in `$AGENTLANE_STATE_DIR` and `$AGENT_ENV_STATE_DIR` when they are set, and in the `agentlane` and `agent-env` folders of `$XDG_STATE_HOME` and `~/.local/state`. It can't see a lane whose registry is in any other folder, so run it with the same variables as the agentlane that lane runs.

The next lane after a prune waits for a new device's full first boot, so prune when you want the disk back; cleaning up after your own work is `release`.

## Sharing a Mac with 0.2.x

0.3.0 runs beside 0.2.x, the versions named `agent-env`, on the same Mac. While only the earlier registry exists, 0.3.0 uses it as it is, so both versions see every lane and neither hands out a device the other holds. In that registry, new pool devices keep the earlier names, `agent-env-pool-*` and `agent-env-emu-*`, and `prune --yes` deletes free ones of either version, never one an earlier lane holds. The [changelog](../changelog.md) has the full rules and how to move the folder once nothing runs the earlier version.
