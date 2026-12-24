---
title: "Ports and dev servers"
short: "Each service gets a free port and a ready check."
summary: "Give each server a start command and a readiness check. agentlane picks a free port, passes it to the server and tells the app where to connect. Restart one service to change a flag without signing in again."
---

## Declaring a service

Services live under `services` in `agentlane.json`, by name. These are the example app's three:

```json title="agentlane.json"
{
  "services": {
    "metro": {
      "type": "metro",
      "platforms": ["ios", "android"],
      "start": "EXPO_NO_TELEMETRY=1 exec node_modules/.bin/expo start --dev-client --port \"$AGENTLANE_METRO_PORT\" </dev/null",
      "ready": { "kind": "http", "path": "/status", "body": "packager-status:running" },
      "timeoutSeconds": 120
    },
    "api": {
      "type": "api",
      "start": "PORT=\"$AGENTLANE_API_PORT\" exec node api/server.mjs",
      "ready": { "kind": "http", "path": "/health" },
      "dial": { "argument": "-apiBaseUrl" }
    },
    "web": {
      "type": "web",
      "start": "API_URL=\"http://127.0.0.1:$AGENTLANE_API_PORT\" exec node_modules/.bin/vite web --port \"$AGENTLANE_WEB_PORT\" --strictPort --host 127.0.0.1 </dev/null",
      "ready": { "kind": "http", "path": "/" }
    }
  }
}
```

`start` runs the server in the foreground on the port in `AGENTLANE_<NAME>_PORT`: the service's name upper-cased, with dashes as underscores. `up` starts it in its own process group, from the folder that holds `agentlane.json` unless `cwd` says otherwise, and logs it to a file in the lane's folder.

A start command runs its server in the foreground and ends when the server does: `exec postgres -D "$DATA" -p "$AGENTLANE_DB_PORT"` rather than `pg_ctl start`, and `node server.mjs` rather than `node server.mjs &`. agentlane stops what runs under the start command and nothing else. When the command exits and leaves a server behind, `up` and `restart` fail and name it. When that server runs in the lane's worktree, on a port the lane still holds, they say how to stop it, and `release` and parking report it as a problem. Any other process on the port, such as another project's server, is named and left alone, and `release` succeeds. A container is the usual case, because its port belongs to the container engine. For a database or another data server, remove the container, declare it under [`shared`](shared.md), whose start command may leave it running, and give each lane its own data inside it through [`resources`](resources.md). Run the app's own code outside a container: every lane of the repository uses the same `shared` server, so a container with app code would serve one worktree's code to all of them. `up` keeps Astro 7 in the foreground, where it otherwise moves to the background under an agent, by setting `ASTRO_DEV_BACKGROUND=0` and `ASTRO_PREVIEW_BACKGROUND=0` unless you set them yourself.

A server has to take its port from that variable. One that hard-codes its port collides with the next lane's, and making it read the variable is the one change setup makes to such a server.

> [!TIP]
> Every lane starts its own copy of each server. When a server's CLI sends usage telemetry, turn it off in `start` with the variable the CLI documents, such as `EXPO_NO_TELEMETRY=1` or `NEXT_TELEMETRY_DISABLED=1`.

## Port blocks and types

`type` names the block the port comes from: `metro`, `api` and `web` are built in, at 41100, 41200 and 41300. A type of your own declares its block with `ports`:

```json title="agentlane.json"
{
  "services": {
    "worker": {
      "type": "worker",
      "ports": [41500, 41519],
      "start": "exec node worker.mjs --port \"$AGENTLANE_WORKER_PORT\"",
      "ready": { "kind": "tcp" }
    }
  }
}
```

The machine's own blocks win where they overlap, and no block may overlap the Android emulator's ports, 5554–5585. When a lane has exactly one service of a built-in type, it also gets that type's variable, such as `AGENTLANE_API_PORT`, whatever the service is called. In a config with [`apps`](config.md#apps), these variables belong to the app, also when a service is itself called `metro` or `web`:

- A hook, a command or a flow for one app gets the port of its own bundler in `AGENTLANE_METRO_PORT`, and of its own website in `AGENTLANE_WEB_PORT`. An app without one of its own gets the lane's only service of that type, but never a bundler that only other apps use.
- A command under `exec` that names no phone or browser gets either only when all the lane has agree on it.
- To reach a service whichever app a script is for, read `AGENTLANE_PORT_<NAME>`, such as `AGENTLANE_PORT_WEB` for the service called `web`. Everything that runs in the lane of a project with `apps` gets one for each service, except flows.
- A service's `start` reads its own port from `AGENTLANE_<NAME>_PORT`, whatever the service is called.

## Ready checks

`up` moves on only when the service answers its ready check, and waits up to `timeoutSeconds` (60 by default).

| Check | Passes when                                                                                    |
| ----- | ---------------------------------------------------------------------------------------------- |
| HTTP  | `GET path` on the service's port returns `status` (200 by default), and the body contains `body` when you set it |
| TCP   | Something accepts a connection on the port                                                     |

Both connect to `127.0.0.1` unless `host` says otherwise. A service that exits or never answers fails the step with the last lines of its log.

## Platforms

`platforms` limits a service to the apps that need it. In the example above, Metro serves only the mobile app, so `up --platform web` doesn't start it, and `doctor` and `restart` for the web leave it out. Leave `platforms` out to run a service for every platform. In a config with [`apps`](config.md#apps), a bundler that only other apps use is left out too.

## Servers the lanes share

A service is the lane's own, on its own port. A server every lane of the repository uses, such as the database server, is a [shared service](shared.md) instead. A service that talks to one names it in `needs`, and `up` starts it before the service:

```json
"api": {
  "type": "api",
  "start": "PORT=\"$AGENTLANE_API_PORT\" exec node api/server.mjs",
  "ready": { "kind": "http", "path": "/health" },
  "needs": ["postgres"]
}
```

The lane needs the shared services of every platform it was brought up for, so a web `up` after an iOS `up` keeps what the iOS services need.

## Dialing a service from the app

A mobile app needs this lane's API address, not one baked into the build. `dial` passes it as a launch argument:

```json
"dial": { "argument": "-apiBaseUrl", "value": "http://localhost:{port}" }
```

`up` launches the app with `-apiBaseUrl http://localhost:41201`, with `{port}` replaced by the lane's port. `value` defaults to `http://localhost:{port}`. A debug build reads the argument at launch. `doctor`'s `dials` line checks that the running app got it.

## This worktree's code

A port can answer with the wrong code: a dev server another checkout left running, or one started from the wrong folder. For each service, `doctor` checks the process listening on the port as well as the response. It fails when the listener isn't one `up` started for this lane, or when it runs in a folder outside this worktree, and names the pid and the folder:

```text
FAIL  service web: pid 4021 is running; listening on 41300; ... the listener pid 4188 runs in ~/code/shop, outside this worktree ~/code/shop/.claude/worktrees/checkout-fix, so 41300 serves that folder's code
```

A listener started through a package manager, such as `pnpm exec next dev`, counts as the service's own, because agentlane looks at every process below the one it started.

## Restarting with a new environment

```sh
FEATURE_CHECKOUT_V2=1 npx agentlane restart web
```

`restart` stops one service and starts it on the same port with the lane's variables plus that call's environment. It returns when the ready check passes, and leaves the device, the app and the other services as they are. [Bring a worktree up](up.md#restarting-one-service) has more.
