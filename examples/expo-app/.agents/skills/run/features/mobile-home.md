# Mobile: Home, the sheet and Details

## Commands

```bash
node_modules/.bin/agentlane exec -- sh -c 'maestro test -e METRO_PORT="$AGENTLANE_METRO_PORT" -e API_PORT="$AGENTLANE_API_PORT" .maestro/home.yaml'
```

`.maestro/sheet.yaml` and `.maestro/navigation.yaml` prove the sheet and Details the same way.

## Controls

- Home: `home-increment` and its count `home-tap-count`, `home-name-input` and `home-greeting`, `home-notify-switch` and `home-notify-state`, `row-1` to `row-40`.
- The sheet: `home-open-sheet` opens it. `sheet-close` or dragging it down closes it.
- Details: `home-open-details` opens it. `details-back` or the header's back button closes it.

## Traps

- The ticker, `home-ticker`, changes every second, so two screenshots of Home always differ.
- `row-40` is off screen at launch. Scroll before you tap it.
