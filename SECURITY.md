# Security Policy

## Supported Versions

I maintain and ship fixes on `main` and the latest release tag.

| Version | Supported |
| --- | --- |
| Latest release / `main` | Yes |
| Older tags | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

If you discover a security issue (such as command injection, path traversal, worktree escape, or unsafe prompt/HTML rendering), please report it privately via GitHub Security Advisories:

- [Report a vulnerability](https://github.com/BlueBlock/pi-extensions/security/advisories/new)

Please include:
- Which extension and version is affected
- Reproduction steps or a minimal proof of concept
- Any suggested mitigation if you have one

You can expect an initial acknowledgement within 5 business days and coordinated updates before public disclosure.

## Security Design Principles

- **Zero runtime npm dependencies:** Every extension uses Node.js built-in modules only.
- **Zero telemetry / zero phone-home:** Extensions never send analytics, crash reports, or background update checks.
- **100% offline UI assets:** All PiChamber panel HTML/CSS/JS is inlined with zero third-party CDNs or external network fetches.
- **Process & filesystem boundaries:**
  - `pi-live-reviewer` runs child reviewer processes read-only (`--no-tools` by default, or read-only `read,grep,find,ls`), excludes sensitive files (`.env*`, `*.pem`, `*.key`, SSH private keys, `credentials.json`, `.npmrc`, `.netrc`, `secrets.*`) and noisy lockfiles/binaries by default, and kills full process trees on cancel/timeout.
  - `pi-worktree-bakeoff` isolates contender runs in temporary detached git worktrees strictly scoped under `os.tmpdir()/pi-bakeoff`, unlinks bootstrapped dependency junctions/symlinks before teardown so host dependencies are never touched, sweeps dead-PID orphans safely, and refuses to remove any directory outside that prefix.
  - `pi-coding-guard` injects bounded default shell timeouts (`90s` normal / `240s` slow builds, opt-out via `PI_CODING_GUARD_SHELL_TIMEOUT_SEC=0` without overriding explicit model timeouts), skips binary files and files over 512 KB during edit-mismatch rescue (bounding returned snippets to ≤ 25 lines / 3,200 chars), keeps the `agent_before_settle` verify gate opt-in by default, and terminates full verify process trees on timeout, abort, or `session_shutdown`.
  - `pi-skill-adapter` performs read-only discovery during `/audit-skills`, requires a preview and explicit confirmation before writing or overwriting any `SKILL.md`, and contracts local home-directory prefixes to `~` in generated provenance comments so OS usernames are not written into project repositories.

## Ownership & Supply-Chain Stewardship

- **Not for sale / no silent handoffs:** I will never quietly sell, monetize, or transfer ownership of this repository, its release tags, or its distribution channels.
- **Public advance notice:** If I ever add another maintainer with commit or release access or transfer ownership, I will announce it publicly in a pinned GitHub issue and in release notes *before* granting access.
- **Archive cleanly over unvetted handover:** If I step away without a vetted, publicly announced successor, I will archive this repository cleanly so anyone can inspect and fork it openly rather than handing control to an unknown third party.
- **Verifiable releases & signed provenance:** Official releases, tests, and optional npm publications (`@blueblock/pi-extensions` via GitHub Actions OIDC Trusted Publishing with `--provenance`, never uploaded manually) run exclusively in GitHub Actions CI, and my commits and release tags are cryptographically SSH-signed (`Verified` on GitHub). Consumers installing via `pi install` can pin to a specific commit SHA or signed tag for strict immutability.
