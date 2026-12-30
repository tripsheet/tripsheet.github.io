# Tripsheet

A mileage log builder for gig drivers. It reads Google Maps Timeline, DoorDash exports and dashcam
GPS, splits the day into stops and trips, attaches orders, and classifies every drive for an IRS
mileage log.

Everything runs in the browser. Your files are processed on your device and stored in the browser's
private storage; nothing is uploaded anywhere. Map lookups send only the coordinates they need, and the
optional AI assistant sends only what you choose to discuss.

**Status:** early development, see docs/ROADMAP.md.

Tripsheet helps you prepare your records; it is not tax advice. Check the results before you file.

## Documents

- docs/ARCHITECTURE.md — how the app is built
- docs/DECISIONS.md — agreed decisions and open questions
- docs/ROADMAP.md — phases and progress
- docs/WORKFLOW.md — how the agent team works
- docs/spec/ — input formats and processing rules

## Development

The code is written by Claude Code agents; see CLAUDE.md. Locally:

```
npm ci
npm run dev
npm run check
npm run test:browser   # the main flow in Chromium, on the build that check made
```

This repository is public. Real location data, exports and databases must never be committed.

## License

MIT, see LICENSE.
