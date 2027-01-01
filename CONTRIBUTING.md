# Contributing

Thank you for your interest in contributing to `pi-extensions`!

## Principles

- **Direct erasable-syntax TypeScript (`.ts`) & zero runtime dependencies:** Extensions use `node:*` built-in modules only (no runtime npm packages, no `dist/` build step, explicit `.ts` relative imports, `import type` for type-only imports, and no `enum`/`namespace`/parameter-properties).
- **Standalone extension folders:** Keep shared contracts in `types/pi-extensions.d.ts` (ambient) rather than adding `../../` imports inside `extensions/<name>/`.
- **Offline-first UI:** PiChamber panels must inline all CSS and JS with zero external CDN links or outbound network fetches.
- **No telemetry / no phone-home:** Never add analytics, crash reporting, or automatic update checks.
- **Plain Pi CLI compatibility:** Every extension must degrade gracefully when `globalThis.pichamber` is `undefined`.
- **Windows + POSIX parity:** Avoid `shell: true` where possible, pass prompts over UTF-8 stdin, and clean up full process trees on cancel/timeout.

## Local Testing

Requires Node.js 22.18+:

```bash
npm ci
npm run typecheck
npm test
```

## Pull Requests

1. Open an issue first for major feature changes so we can align on scope and UX.
2. Include deterministic unit tests (`*.test.ts` using `node:test` and `node:assert/strict`) for new behavior and bug fixes.
3. Keep diffs focused and make sure `npm run typecheck && npm test` passes cleanly on both POSIX and Windows.
