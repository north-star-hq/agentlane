# Feature map

Every page starts from a lane that `node_modules/.bin/agentlane up` (mobile) or `up --platform web` (web) brought to `ready`. Its database holds the test account, `tester@example.com` with `example-password`, and three places: Harbor walk (25 min), Covered market (40 min) and Small gallery (55 min), plus whatever earlier runs on this lane added. The lane's browser starts signed in. The mobile app has no sign-in.

| Page                             | Feature                                                | Apps   |
| -------------------------------- | ------------------------------------------------------ | ------ |
| [web-places.md](web-places.md)   | Sign in, see the places, add one, sort them, sign out  | web    |
| [mobile-api.md](mobile-api.md)   | The API screen: the places, the error and unset states | mobile |
| [mobile-home.md](mobile-home.md) | Home's controls, the sheet and Details                 | mobile |
