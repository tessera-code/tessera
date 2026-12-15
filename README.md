# Tessera

A desktop client for relational, document and key-value databases. Browse, query and edit
Postgres, MySQL, SQLite, MongoDB and more from one app, on macOS, Windows and Linux.

Tessera is free and open source (Apache-2.0). Some advanced features will need a one-time
licence.

> Status: pre-release. It works with PostgreSQL, MySQL/MariaDB, SQLite, MongoDB, SQL Server, Oracle
> and Redis; see [docs/status.md](docs/status.md) for what is done and what comes next.

## Layout

A pnpm monorepo:

```
apps/
  desktop/            Electron app
    src/main/         Main process: database adapters, IPC handlers, auto-updater
    src/preload/      The only bridge between UI and main process (typed, no Node access in the UI)
    src/renderer/     React + Tailwind UI
    src/shared/       IPC channel names and payload types shared by main, preload and UI
  website/            Public website (Astro): landing page, downloads, docs
  licence-service/    Turns a Polar purchase into a signed licence key and emails it
packages/
  core/               Shared types and the DatabaseAdapter contract
  adapters/<engine>/  One package per database, depending only on core
  ssh/                SSH tunnels to databases behind a bastion host
  licensing/          Licence keys: Ed25519-signed, checked offline
```

**Rules**

- All database access happens in the main process, through a `DatabaseAdapter`. The UI never
  talks to a database directly.
- Adapters depend only on `@tessera/core`, never on each other or on the UI.
- Passwords live in the OS keychain, never in plain-text config.

## Development

Needs Node 22+ and pnpm (`corepack enable`).

```sh
pnpm install
pnpm dev          # run the app with hot reload
pnpm lint
pnpm typecheck
pnpm test
pnpm test:integration   # adapter contract tests; real databases need Docker
pnpm dist         # build installers into apps/desktop/release/
```

Electron downloads its binary on first run. If `pnpm dev` says the binary is missing, run
`pnpm --filter @tessera/desktop exec install-electron` once.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and code rules, and
[docs/adr/](docs/adr/) for the decisions behind the design.

## Releases and updates

Versions come from commit messages: PRs are squash-merged with
[Conventional Commit](https://www.conventionalcommits.org/) titles (`feat: …`, `fix: …`), and
[release-please](https://github.com/googleapis/release-please) keeps a release PR open with the
next version and the changelog. Merging that PR tags the release, and
[`release.yml`](.github/workflows/release.yml) builds installers on macOS, Windows and Linux and
attaches them to the GitHub Release, with the `latest*.yml` files installed copies use to update
themselves (`electron-updater`): the app checks shortly after starting and every 6 hours, downloads
in the background and offers to restart. Settings → Updates picks the channel: Stable, or Beta,
which also takes releases marked as pre-releases on GitHub. CI artifacts are kept for 1 day only;
the release files are what users download.

## Licence

[Apache-2.0](LICENSE)
