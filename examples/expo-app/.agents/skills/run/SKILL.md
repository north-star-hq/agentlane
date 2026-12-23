---
name: run
description: Run and drive the example project - its Expo app on the lane's simulator or emulator, its Vite web app, and the API with the SQLite database each lane gets - through agentlane up, doctor, exec and release, then prove a change with the Maestro flows, the Playwright tests and API calls. Use before running either app, starting their servers, signing in as the test account, or proving a change to a screen, a page, the API or the database.
---

# Run the example

Two apps over one API: the Expo app (`src/`) and the web app (`web/`). Run everything from `examples/expo-app`. `README.md` lists the API's requests and every testID, and `features/` has the commands, controls and traps per feature.

## Launch

```bash
(cd ../.. && pnpm install --frozen-lockfile && pnpm run build) && pnpm install --frozen-lockfile   # once per worktree: the toolkit is linked from this repository
node_modules/.bin/agentlane up                  # the iOS app; --platform android for the emulator
node_modules/.bin/agentlane up --platform web   # the web app in the lane's own browser, signed in
```

Either ends on doctor's `ready`. The test account is `tester@example.com` with `example-password`. The `signin` hook signs the lane's browser in, so a sign-in form there means the hook failed: read `hooks/signin.log` in the lane's logs. The mobile app has no sign-in.

The lane's database keeps its rows from one `up` to the next. To start from the seed again, `release`, then `up`.

## Doctor

`node_modules/.bin/agentlane doctor`. To see that the web app talks to this lane's API, run `node_modules/.bin/agentlane exec -- sh -c 'curl -s "${AGENTLANE_WEB_URL}api/items"; echo " $AGENTLANE_API_PORT"'`: the `port` in the answer is the one printed after it.

## Drive

Load the `drive` skill. Under `exec`:

- **Web:** `node_modules/.bin/agentlane exec -- playwright-cli click "getByTestId('sort-shortest')"`.
- **API:** `http://127.0.0.1:$AGENTLANE_API_PORT`, or `${AGENTLANE_WEB_URL}api/`. A write needs `Authorization: Bearer <token>`, with the `token` that `POST /session` returns for the test account.
- **Database:** the SQLite file at `$DATABASE_PATH`. Read it with `sqlite3`; write through the API, so its checks run.

## Evidence

```bash
node_modules/.bin/agentlane exec -- npx playwright test
node_modules/.bin/agentlane exec -- sh -c 'maestro test -e METRO_PORT="$AGENTLANE_METRO_PORT" -e API_PORT="$AGENTLANE_API_PORT" .maestro'
```

A passing run is the proof. Read a row that a change writes back through `GET /items` as well. Under `$AGENTLANE_EVIDENCE`, Playwright's output is in `<stamp>-playwright-test/`, with a `trace.zip` per failed test, and Maestro's in `<stamp>-maestro-test-<pid>/`.

## Cleanup

`node_modules/.bin/agentlane release` deletes the lane's database and keeps the evidence. Never stop the servers by name or port: another worktree's lane runs the same commands.
