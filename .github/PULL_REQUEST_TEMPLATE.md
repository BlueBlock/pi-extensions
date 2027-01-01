## Summary

<!-- Briefly describe what changed and why. Link related issues (e.g. `Fixes #123`). -->

## Invariants & Safety Checklist

- [ ] Direct erasable-syntax TypeScript (`.ts`) ESM with zero runtime npm dependencies and no `../../` cross-folder imports.
- [ ] All PiChamber panel HTML/CSS/JS stays 100% offline (zero third-party CDNs or external URLs) and under 256 KB.
- [ ] Every `pichamber.form` field uses `initial` (never `defaultValue`).
- [ ] Works cleanly in both PiChamber (`pichamber.apiVersion: 1`) and plain Pi CLI (`globalThis.pichamber === undefined`).
- [ ] No real credentials, tokens, private LAN IPs, or internal hostnames were added.
- [ ] Deterministic unit tests (`*.test.ts`) cover new behavior or bug fixes.

## Verification

- [ ] `npm run typecheck` passes cleanly (`0` errors).
- [ ] `npm test` passes cleanly.
