# Mobile: the API screen

## Commands

```bash
node_modules/.bin/agentlane exec -- sh -c 'maestro test -e METRO_PORT="$AGENTLANE_METRO_PORT" -e API_PORT="$AGENTLANE_API_PORT" .maestro/api.yaml'
```

Two states have flows of their own. `.maestro/states/no-api.yaml` launches without `-apiBaseUrl` and takes only `METRO_PORT`. `.maestro/states/api-down.yaml` takes both ports and needs the API stopped.

To check that both apps read the lane's one database, add a place in the web app, then tap `api-reload`: the place is in the list.

## Controls

- `home-open-api` on Home opens the screen, and `api-reload` reads the API again.
- Loaded: `api-result`, `api-base-url`, `api-served-by`, which reads `Served by port $AGENTLANE_API_PORT`, and `api-item-harbor`, `api-item-market` and `api-item-gallery`.
- API stopped: `api-error`. Launched without `-apiBaseUrl`: `api-unconfigured`.

## Traps

- A place added on this lane is in the list too, so check the seeded places by testID and don't count rows.
- The single quotes above matter: the shell inside `exec` knows the lane's ports, and yours doesn't.
