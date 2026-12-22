# Changelog

All notable changes to ssh-remote-core are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.0] - Unreleased

Extracted from pi-ssh-remote.

### Added

- The shared modules of pi-ssh-remote and cc-ssh-remote as a package: OpenSSH transport with shared logins and the askpass prompt bridge, project catalog, guards, remote exec, search, copy and git status, project memory and instructions.
- `dist/`: every module transpiled one-to-one to plain ESM and committed, so products install it without compiling TypeScript. `npm run build` regenerates it and a test checks that it is up to date.
- `exports` for every module (types from `src/`, code from `dist/`), the askpass helper and `package.json`.
- The mock-ssh test harness (`harness/`), shared with the products.

### Changed

- The mock environment script no longer builds pi settings: it builds the mock sshds, keys, client ssh config, known_hosts, host trees and environment, and the state directory is `MOCK_STATE_DIR` (default `$MOCK_ROOT/agent`).
- The pi-only modules (completion, prompt sections, rendering, session state) stay in pi-ssh-remote.

### Fixed

- None.

[Unreleased]: https://github.com/arbitropy/ssh-remote-core/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/arbitropy/ssh-remote-core/commits/v0.1.0
