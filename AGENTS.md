# Agent Instructions

## CRITICAL: Shared Instructions - MUST READ FIRST

**BEFORE RESPONDING TO ANY USER REQUEST**, you MUST:

1. **ALWAYS** fetch the shared project instructions using the `fetch_webpage` tool
2. Use this URL: https://raw.githubusercontent.com/Scarfsail/hass-fronted-shared/refs/heads/main/shared-agents.md
3. Load the content into your context before proceeding with any task
4. Apply all guidelines from the shared instructions (semantic release, component structure, development principles, etc.)

**This is mandatory for every conversation and every request - no exceptions!**

## Testing

- `npm run typecheck`: type-checks the card (`tsconfig.json`) and the tests, scripts and Playwright config (`tsconfig.test.json`). CI runs it on every pull request and every push to `main`.
- `npm run test:unit`: runs the offline Playwright unit tests (`tests/unit/*.spec.ts`) without Home Assistant or a browser. CI runs it on every pull request and every push to `main`.
- `npm run build-prod`: builds the released bundle, `dist/scalable-house-plan-prod.js`. CI runs it too, and the release from `main` waits for all three.
- `npm test`: the full Playwright suite (including `unit` and E2E). E2E specs use the development instance selected by `HASS_URL` and credentials in `.env` (see `tests/README.md`). Setup resets a test dashboard. Verify the target before running the suite locally. CI skips E2E, so run it before handing over a change.
- `npm run docs:screenshots`: regenerates the manual's screenshots in `docs/assets/images/` from `docs/demo/` (same Home Assistant and `.env`).

## Keep the documentation in step with the code

The user manual is an MkDocs site in `docs/`, published to GitHub Pages from `main` (https://scarfsail.github.io/hass-scalable-house-plan/). It is part of the feature: a change that adds, changes or removes user-visible behaviour updates the manual **in the same PR**.

That includes a new or changed element, element option, card, room or plan option, default value, action or editor flow, and a removed one. Pure refactors and internal fixes with no visible effect need no docs change.

Where things live:

| Change | Page(s) |
| --- | --- |
| Concepts every feature builds on (views, rooms and areas, positioning, dynamic colours, element defaults, actions) | `docs/concepts/` |
| An element type or its options | `docs/elements/<element>.md` and the table in `docs/elements/index.md` |
| Installing, the first plan, the visual editor | `docs/getting-started/` |
| Card, room and plan options, troubleshooting, development | `docs/reference/` |
| A main selling point or a new use case | also `docs/index.md` and `README.md` |
| A new page | add it to `nav` in `mkdocs.yml` |

How to write it:

- Answer **why** and **how**: what problem it solves, what the user sees, what to set. Brief and factual, no marketing filler.
- Check every default and behaviour you state against the code in `src/`. Don't copy it from older text.
- One line per paragraph, no hard wrapping.
- `README.md` is a short landing page with the selling points. Details belong in the manual, not there.
- Screenshots (`docs/assets/images/`) come from `npm run docs:screenshots`. Regenerate any screenshot that a UI change makes wrong.

Before pushing, check the build: `python3 -m mkdocs build --strict` (broken links and anchors fail it, as in CI). To preview with live reload: `.venv/bin/mkdocs serve` (see `docs/reference/development.md`).
