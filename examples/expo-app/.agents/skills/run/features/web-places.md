# Web: sign in and places

## Commands

`node_modules/.bin/agentlane exec -- npx playwright test` proves all of it. `web/tests/signed-in.spec.ts` starts from the lane's saved login, and `web/tests/signed-out.spec.ts` starts signed out. For one test, add `-g "a place added"` or `-g "signing out"`.

By hand, a place you add has to show after a reload, and with the same name and minutes in `GET /api/items`. After Sign out, `POST /api/items` has to answer 401. The sign-in page alone doesn't prove that.

## Controls

- Signed out: the fields `Email` and `Password`, the button `Sign in`.
- Signed in: the fields `Place` and `Minutes`, the buttons `Add place`, `Shortest first` and `Sign out`.
- testIDs to read: `signed-in-as`, `signin-error`, `places`, and `served-by`, which names the API port.

## Traps

- The lane's database keeps every row added on this lane, test runs included. Give a row you add a unique name, and look for that name rather than counting rows.
- A row added here never shows in another lane, since each has its own database.
- Sign out in the lane's browser ends the saved login's session on the API, so the browser stays signed out until the next `node_modules/.bin/agentlane up --platform web` runs the `signin` hook again. To check sign-out, sign in separately, as the tests do.
- The web app reaches the API only through `/api/*` on its own origin. A write straight to the API port needs the session cookie or a Bearer token.
