# 0001: Stack, repository layout and licence

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Tessera is a desktop app for macOS, Windows and Linux that connects to relational, document,
key-value and wide-column databases and performs CRUD on them. It is free, with some features
behind a one-time licence. It is distributed from GitHub and from a website, and must be easy
to upgrade.

The most important constraint is "connect to any database": the stack needs mature drivers
for many engines.

## Decisions

### Electron + TypeScript + React

- Node has the widest and most mature set of database drivers, including Oracle (`oracledb`
  thin mode, no client install), SQL Server, Cassandra and DynamoDB.
- One language across the database layer, the UI and the tooling.
- `electron-builder` and `electron-updater` cover installers for all three platforms and
  auto-update from GitHub Releases.

**Rejected: Tauri (Rust core).** Smaller installers (~10 MB vs ~100 MB) and lower memory use,
but the database layer would be written in Rust, which has thinner driver coverage.

**Pinned: TypeScript `~6.0`.** `typescript-eslint` does not support TypeScript 7 yet.
Dependabot ignores TypeScript major updates until it does.

### Security model

All database work runs in Electron's main process. The renderer runs with
`contextIsolation`, `sandbox` and no `nodeIntegration`, and reaches the main process only
through one typed preload bridge. Passwords are stored in the OS keychain via `safeStorage`.

### One adapter per database

Every engine implements the `DatabaseAdapter` interface in `@tessera/core` and declares its
`capabilities`. The UI adapts to those capabilities (grid, JSON editor, key-value view).
Adding an engine means adding one package under `packages/adapters/`, with no changes to the
core. Adapters depend only on `@tessera/core`.

### pnpm monorepo

```
apps/desktop          Electron app (main, preload, renderer)
apps/website          Website (planned)
packages/core         Shared types and the adapter contract
packages/adapters/*   One package per database
packages/licensing    Licence verification (planned)
docs/adr              These records
```

Paid features will live in a separate private repo (`tessera-pro`) that only release builds
include, so the public source always builds a complete free app.

### Apache-2.0

Permissive, with an explicit patent grant. Anyone can reuse the free code, including
commercially. The paid features are protected by being in the private repo, not by the
licence.

### Releases and upgrades

- Conventional Commits, squash-merged PRs, and release-please for versions and changelogs.
- Tagged releases attach signed installers to GitHub Releases; the website links there.
- Installed copies update from GitHub Releases. Stored settings carry a schema version and
  are migrated on startup, so upgrades never lose saved connections.
- CI artifacts are kept for 1 day; GitHub Releases hold the downloadable files.

## Consequences

- Installers are around 100 MB and memory use is higher than a native app.
- Native modules (such as `better-sqlite3`) must be rebuilt for Electron on each platform.
- Code signing costs money: an Apple Developer ID (about US$99/year) and a Windows signing
  service.
