# End-to-end tests (Playwright)

These tests exercise the `scalable-house-plan` card editor on a running Home Assistant development instance with this custom frontend integration installed.

## Setup

1. Choose a development instance. Test setup resets the test dashboard, so keep the tests off production.
2. Copy `.env.example` to `.env`, set `HASS_URL` to the development instance and fill in its admin credentials. The example uses the localhost default. An exported `HASS_URL` overrides the file.

   ```
   HASS_URL=http://localhost:8123/
   HASS_USERNAME=your-admin-user
   HASS_PASSWORD=your-password
   ```

   `.env` is git-ignored and must never be committed.

3. Install browsers once (already done if `npx playwright install chromium` ran):

   ```
   npx playwright install chromium
   ```

## Running

```
npm test            # headless
npm run test:headed # see the browser
npm run test:ui     # Playwright UI mode
npm run test:report # open the last HTML report
```

## How it works

- The **`setup`** project (`tests/setup/auth.setup.ts`) logs in through the HA
  login form, saves the auth state to `tests/.auth/state.json`, and provisions a
  dedicated **panel-mode** dashboard (`/shp-e2e-test`) containing a single
  `custom:scalable-house-plan` card. The dashboard is created via the HA
  websocket API (`lovelace/dashboards/create` + `lovelace/config/save`) and its
  config is reset to a clean, room-less state on every run.
- The **`chromium`** project reuses that auth state and runs the specs.
- The **`docs`** project (`scripts/docs-screenshots.spec.ts`) regenerates the
  manual's screenshots. It exists only when named, so `npm test` never runs it;
  use `npm run docs:screenshots`.
- `tests/helpers/ha.ts` contains reusable steps: `login`, `openTestDashboard`,
  `enterDashboardEditMode` (calls `lovelace.setEditMode(true)`), and
  `openCardEditor` (clicks the card's Edit button, "Upravit" by default, to
  open the editor dialog).

## Tests

- `tests/editor.spec.ts` — card editor:
  - **adds the first room** — opens the editor and clicks "Přidat místnost",
    asserting the room count and a room editor row appear.

> Note: the running HA instance is in Czech, so UI assertions use Czech labels
> ("Upravit", "Přidat místnost", "Místnosti - N").
