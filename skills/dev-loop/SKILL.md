---
name: dev-loop
description: The contract for running a project's app as an agent with the toolkit - one lane per session and folder (a simulator or emulator, a browser, the ports for Metro, the API and the web app, and per-lane resources such as a database), `agentlane up` from bare worktree to running app, `up --no-app` for a lane with only the project's data, `doctor` before trusting an instance, `keep` while the user looks at the running app, `release` when done - plus what a project's run skill holds and what counts as proof and evidence from a running app. Use when about to run, build, launch or capture a project's mobile or web app, start its dev servers or its database, run tests that need its data, hand an agent work that runs the app, or when an agent loses turns to ports, simulators, browsers, databases or half-started servers.
when_to_use: Booting a simulator or emulator, opening the web app in a browser, starting Metro or a dev server, running the app for verification, capture, e2e or debugging; leaving the running app for the user to look at; dispatching agents that will run the app; running tests that need the project's database or another server; a project with no agentlane.json or no run skill. Not for work that needs neither the app nor the project's data.
license: Parts adapted from cursor/plugins (pstack) under the MIT License, Copyright (c) 2026 Lauren Tan; the full notice is in LICENSE beside this skill in the toolkit package
---

<!-- "What a run skill holds" and "What counts as proof" are adapted from cursor/plugins (pstack/skills/create-verification-skill), MIT License, Copyright (c) 2026 Lauren Tan; full notice in ./LICENSE -->

# Dev loop: running the app without losing turns to it

Every agent session gets its own running copy of the project, mobile app or web app: its own simulator or emulator, its own browser, its own ports for Metro, the API and the web server, its own resources such as a database, and its own processes on them. The toolkit keeps that in one registry per machine, shared by every project and every agent, so two agents never build onto the same simulator, sign in through the same browser profile, bind the same port or write to the same per-lane database. Everything here runs from a shell at the project root, as `node_modules/.bin/agentlane <command>`: that path works in every agent's shell, while a bare `agentlane` is on the PATH only in Claude Code with the toolkit's plugin. In a fresh worktree with no `node_modules` yet, run the project's install command first. The project's specifics live in its `agentlane.json` (`node_modules/.bin/agentlane schema` prints the format) and its run skill.

The loop is done when you have run `release` in your folder, or held the lane with `keep` for the user to look at the running app, and what you claim about the app rests on a replayable run whose evidence is where you say it is.

## The loop

1. **`node_modules/.bin/agentlane up`** takes the folder you're in from bare to the running app. It checks the toolchain and the project's preconditions before claiming anything, claims what the platform needs and ports, runs the project's setup, starts the shared services the lane needs (the server its database lives in, say), creates the lane's resources the first time (a database, say, whose values such as `DATABASE_URL` reach every service, hook and `exec`), starts each service on its claimed port and waits until it answers, then runs `doctor`.
   - For the mobile app (`--platform ios`, the default when the project has one, or `--platform android` for an emulator) it also builds through the build cache, applies capture hygiene, and launches and signs in. When another worktree is already building the same cache key, `up` prints "waiting for <worktree>'s build of <key>" and installs that build when it lands (it builds itself after 45 minutes, or at once if that builder has died), so a quiet `up` there is waiting, not stuck.
   - For the web app (`--platform web`, the default when the project has only a web app) it claims a browser with its own profile, opens the web app in it, signs in through the project's `signin` hook, and prints `the web app is at <url>`. There is no build, and it is ready in seconds.
   - One lane can hold several phones and browsers on the same servers and data: run `up` again for the next one. [Several phones and browsers in one lane](#several-phones-and-browsers-in-one-lane) says how, and when it's worth it.

   In a web or Expo project with no `agentlane.json`, `up` works out how to start it from the project's own files and writes `agentlane.json` once the app runs. An Expo project starts on an iOS simulator, or in the browser with `--platform web` and where its iOS app can't be built. While part of the setup is open, it ends on the command that runs the project's tests, what the lanes may share, and a question to put to the user.

   Run it again to reuse the same lane; healthy services are kept, and one that fails its check is replaced, with the line naming the old pid and the failed check. A refusal names its fix; do the fix, not a workaround.

2. **`node_modules/.bin/agentlane doctor`** answers "is this instance worth driving?" read-only, and names a fix for each failure. On a device, its `app variant` line says which build is installed and fails when a hand-made build replaced the one `up` installed. On a simulator, `background services` lists what it runs without, the first place to look when a push token or an Apple service never answers. On the web, it checks that the browser is up and that each web service's listener runs this worktree's code, not a server another checkout left on the port. `resource <name>` lines say each resource was created, and `script <name>` warns about a package script that goes around the lane. `--platform` checks the other platform of a project that has both. Run it before the first drive and again whenever something looks off.
3. **Work.** `node_modules/.bin/agentlane exec -- <command>` runs a command with the lane's variables: `AGENTLANE_DEVICE`, `AGENTLANE_<SERVICE>_PORT`, `AGENTLANE_WEB_URL`, the resources' values, the browser driver's session and `AGENTLANE_STORAGE_STATE`, the log folder `AGENTLANE_LOGS` and the evidence folder `AGENTLANE_EVIDENCE`. An agent's shell commands often start with a fresh environment, so prefer `exec` over exporting. Drive the app with the `drive` skill: the device tools on a device, the driver's own CLI under `exec` in the browser, `look` and `screenshot` on both. To change a service's environment, such as a feature switch, an admin toggle or a client gate, run `KEY=value node_modules/.bin/agentlane restart <service>` rather than `release` and `up`, which would cost a re-lane, an install and a sign-in. It restarts only that service, on the same port, and returns once its ready check passes; the lane, the device, the browser, the app and the other services stay as they are. The service gets the lane's variables plus that call's environment, so pass every variable you still want: one given to `up` and not to `restart` is gone.
4. **`node_modules/.bin/agentlane release`** in the same folder when you're done: it stops exactly the processes `up` started, the browser and its driver's daemons included, runs the project's teardown and each resource's teardown (the lane's database is gone after this), and frees the lane. The evidence folder stays. When the session ends, its remaining lanes are released for it.

When you hand the running app to the user to look at, hold the lane before you end your turn, and release it once they are done: `node_modules/.bin/agentlane keep --for 2h --reason "<who is looking at what>"`. Without a hold, the lane is parked 30 minutes after your last call, and the user finds the simulator shut down or the web app's servers stopped. `--for` takes minutes or hours (`45m`, `2h`, `1h30m`), one hour when left out and 24 at most, so size it to how long they will look. Say in your message that the lane is held and until when, so they know the app waits for them. Running `keep` again replaces the hold, and `release` or the end of your session ends it.

`node_modules/.bin/agentlane status` lists every lane on the machine with its owner, folder, start, idle time, last action and any hold. A lane whose session exited without releasing it, after a crash for instance, is parked within minutes and ends 30 minutes later, its resources torn down with it. Until then the same Claude Code session or Codex thread takes it back, data intact, by calling on it from its folder, so a resumed session finds its lane. With the pool full, `claim` and `up` wait in a queue. A lane nobody holds is parked 30 minutes after its last call: its servers stop and its device goes back to the pool, while its ports, resources and record stay, and the next call such as `exec`, `look` or `up` brings it back with the same data before it runs. No lane takes over another.

`node_modules/.bin/agentlane prune` lists what takes disk and nothing uses, each with its size: the pool simulators and emulators no lane holds, the templates new simulators are copied from, shut-down devices named like either that no registry records, and what agentlane 0.2.x left. `prune --yes` deletes it. Every project on the machine shares that pool, and the next lane after a prune waits while a new device is created, so run it when the user asks for disk space back; cleaning up after your own work is `release`.

## Several phones and browsers in one lane

When what you check has two sides, open both in your lane: a buyer and a seller, a shop and its admin site, an iPhone and an Android phone. They share the lane's servers and data, so what one does reaches the other as it would for real people. A second folder has data of its own, so nothing done there arrives here. Signing the lane's one browser in as the second person signs the first one out, and you never see what they would have seen.

`node_modules/.bin/agentlane up` in the same folder adds one and leaves the others as they are:

- the other platform: `up --platform android`, or both at once with `up --platform ios,android`;
- a second person in the same app: `up --platform web --on seller`, or `--platform ios`, with a name you pick;
- another size: `up --platform ios --on small --device-type "iPhone SE (3rd generation)"` (`device types` lists the names);
- another app of the project, when `agentlane.json` lists `apps`: `up --on admin`, and for a second person in it `up --on seller --app shop`.
- several in one call, side by side, which is quicker than one after another: `up --on shop,admin`.

A second one for the same app starts signed out, because it is there for someone else. Sign that person in through the app, or add `--signin` when the project's hook can sign in the one `AGENTLANE_ON` names.

From then on say which one you mean: `--on <name>` on `look`, `run`, `screenshot`, `exec` and the rest, or `on` in the tools. A call that fits several and names none does nothing and lists the names. Answers start with the name, so read whose screen it is before you act on it.

- `look --on all` reads every screen at once, and `look --on seller --wait-for "Order received"` answers when the other side's action arrives. That is the proof that it arrived live; a reload would hide that it didn't.
- `run <flow> --on ios,android` and `exec --on ios,android -- <command>` do the same on each at the same time. The data is shared, so give each its own test user (`--env ios:EMAIL=...`), and run tests that reset the data one after the other.
- When an answer says a phone lost its data or came back at the start, sign in there again before you go on. Your steps from before are gone from that phone.
- When an answer starts with "the last up of android failed", the app there may be old or signed out. Run the `up` it names before you trust what you see.
- A lane can come back from parking without a phone, when the Mac has no room for it. `status` shows it as `not up`. Run the `up` the answer prints to get it back, or `release --on` it to go on without.

`release --on seller` gives one back, and `release` ends them all. An Android emulator you won't need for a while holds several GB: `park --on android` frees them, and the next call that names it brings it back, in about half a minute, usually on the same screen.

## Work that needs only the data

When the work needs the project's data and no running app, such as a test suite that reads its database, run `node_modules/.bin/agentlane up --no-app`, then the work under `node_modules/.bin/agentlane exec -- <command>`. `up --no-app` starts the shared services the resources need and creates the lane's resources, and claims no device, browser or port; `exec` gives the command the resources' values, such as `DATABASE_URL`. The lane parks and wakes like any other, `release` drops its data, and a later plain `up` in the folder adds the app to the same lane.

The servers and data a lane uses come from `agentlane.json`, not from containers you start: a `docker run -d` or `docker compose up -d` keeps running after you with nothing to stop it, and the toolkit's guard denies it. When the config lacks the server or the database the work needs, add them, the server under `shared` and the database as a resource (the `setup` skill has the rules), or tell the user what is missing. `AGENTLANE_ALLOW_CONTAINER=1` in front of the command lets a container through; use it only when the user has asked, in this conversation, for a container outside lanes, and tell them agentlane won't track or stop it.

## Lanes are per session and folder

A lane belongs to the session that made it and the folder it was made in. Subagents of one session share the session, so each one works in its own worktree and claims there; that keeps their devices, browsers, ports and databases apart. Release only your own folder's lane. A refusal names the holder and the exact command that recovers: when it's another session's lane, leave it, take your own, or ask; `release --lane <id> --force` is only for a holder you know is finished. Never reach another lane's device, browser or port by hand: `simctl`, `adb` and the browser drivers aimed at what you don't hold are denied by the toolkit's hook.

Orchestrators name the folder each agent works in, and the agent runs `up` there. Ports an app bakes in (a fixed API port, Metro's 8081, a dev server's 3000) are the app's to remove: each server takes its port from the environment, and debug builds take their API address at launch, which `up` passes from the lane.

## What a run skill holds <!-- upstream: pstack-create-verification-skill -->

A project's run skill (`.agents/skills/run/SKILL.md`, which the toolkit's `init` mirrors into `.claude/skills/run/` for Claude Code) is read cold, mid-task, by an agent that has never seen the app, in whichever agent the reader works. With the repo's real commands and handles, each toolkit command written as `node_modules/.bin/agentlane …` from the project root, for each app the project has, it covers:

- **Launch:** in a fresh worktree, the project's install command first, since `node_modules/.bin/agentlane` exists only after it; then `node_modules/.bin/agentlane up` (with `--platform`, or `--on <app>`, where there are several apps) and anything the project adds (a sign-in seam, seed data), how to tell it's ready, and `release`.
- **Doctor:** `node_modules/.bin/agentlane doctor`, plus any check only the project knows (the right account, a feature flag).
- **Drive:** how to act on the app the way a user does, preferring stable handles (testIDs, accessible names and roles, routes, deep links) over coordinates and refs.
- **Evidence:** what proves a behavior, how to run that proof, and where its files land.
- **Cleanup:** stop what you started, never by process name, and leave the evidence in place.

Its `features/` folder is the feature map: a README with the baseline and an index of the features, and a page for each one an agent has driven. A page holds only what can't be found out quickly: exact commands and the results that prove the feature, test accounts, control names for every way in, and known traps. A proof that drives one convenient entry point is incomplete when the page lists others. When your change makes one of those wrong, correct the page in the same change. When you verify a feature with no page, write one with the commands, controls and traps you just found.

## What counts as proof <!-- upstream: pstack-create-verification-skill -->

Proof comes from the place where a user meets the change: a screen, a command, a request. An internal function is not that place. Something calls it, and that caller ends at a screen, a command or a request, so follow it there. A test or script that never starts the app (a unit test, a call straight into a module, a harness that stubs the code around it) shows that one piece does what it was written to do. A flow breaks where pieces join, and only the running app joins them.

Exercise the real user path. A seam may set up a precondition, such as a signed-in session, but never stands in for the behavior under test. Capture the action and the resulting state, not only the final screen, and read side effects back (rows written, files saved, messages sent) alongside what's visible. Mock only where a production boundary already isolates the outside system. When the safe path is a dry run or test mode, observe what it actually skips instead of trusting its name.

When the claim is about what a user sees or does, read your steps back before you run them. If none of them starts the app and drives it, you have planned a second run of the checks CI already runs. Add the step that reaches the place a user meets the change, or report that you can't and what stops you.

Seeing the change do what was claimed is the first half. Then push on it by hand in the same place, with the cases this change points at and no others: an empty or malformed value, the action done twice, an interruption halfway through, stale state underneath, the neighbouring case it didn't touch. Only a probe that breaks something needs writing down as a flow. Say what held as well as what broke, since a bare pass doesn't show what was tried.

When actions interact, ask "What must stay true if the user changes the order?" For example, sort by price and add an item. On a fresh run, add the item first and then sort. Both lists should include the new item in price order. If there are too many combinations to try by hand, generate short sequences of valid actions and check the rule as each relevant step settles. Trim a failing sequence to the steps that still reproduce it and replay them through the project's runner. <!-- upstream: bombadil-property-testing -->

Say which of three things happened. You ran the app and the change did what it should where a user meets it. You ran it and it didn't, or something else broke. Or you couldn't get the app to a state where the change shows, which says nothing about the change: call it unverified and name where it stopped. A claim with one part still failing has failed. Output you can't read either way counts as a failure, with the capture attached, because calling a broken change working costs far more than a second look.

Proof is an assertion the next reader can replay: a committed flow, test or script run through the project's own runner (Maestro flows for the mobile app, the project's Playwright tests for the web app), with the artifacts it writes. Interactive probing (`look`, the driver's CLI, a REPL, a one-off request) is how you find the steps, and its output never stands in for that run. `exec` checks whose code its tests ran against. When it exits 3 over another worktree's server, change the line it names and run the tests again. When it prints `unverified:`, it couldn't tell, so the result doesn't show that your change works until you do what the line says, or show some other way which server the tests reached.

Evidence beyond the assertion is your call, by who reads the result: a video when a user-visible change goes to a person, a screenshot when the owner judges how it looks, logs or a trace when a failure needs explaining. `node_modules/.bin/agentlane evidence` records each into `$AGENTLANE_EVIDENCE`, and a failed run keeps its trace there on its own; the `drive` skill has the commands.

## Bootstrap and upkeep

`doctor` lists what a project hasn't set up: its config, its agents, its database, its sign-in, its verification skill. Tell the user in one line what finishing that involves, and on yes, load the `setup` skill, or `create-verification-skill` when only the verification skill is open or lacks the sections above. `maintain-verification-skill` is the upkeep pass: it checks every page against the code and drives every feature live. A specific gap noticed mid-work gets a single offer.
