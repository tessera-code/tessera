# Contributing to Tessera

## Setup

You need Node 22 or newer and pnpm. `corepack enable` installs the pnpm version pinned in
`package.json`.

```sh
pnpm install
pnpm dev
```

If `pnpm dev` says the Electron binary is missing, run
`pnpm --filter @tessera/desktop exec install-electron` once.

Before opening a PR, run:

```sh
pnpm lint && pnpm typecheck && pnpm test
```

## Workflow

- **One issue, one branch, one PR.** Name the branch `<type>/<issue>-<short-name>`, for
  example `feat/6-postgres-adapter`.
- **Reference the issue** in the PR description with `Closes #<n>`, so merging closes it.
- **Squash-merge.** The PR title becomes the commit on `main`, so it must follow
  [Conventional Commits](https://www.conventionalcommits.org/). CI checks this.

| Type | Use for | Version bump |
|---|---|---|
| `feat` | A user-visible feature | minor |
| `fix` | A bug fix | patch |
| `perf`, `refactor` | Faster or cleaner code, same behaviour | patch |
| `docs`, `test`, `build`, `ci`, `chore`, `style` | Everything else | none |

Add a scope for the area, such as `feat(postgres): ...` or `fix(ui): ...`. A `!` after the
type (`feat!: ...`) marks a breaking change.

CI runs lint, typecheck and tests, and builds the app on Linux and Windows for every PR.
macOS builds run on `main` only, because macOS runners are scarce.

## Code rules

- **Database access stays in the main process.** The renderer talks to it only through the
  typed bridge in `apps/desktop/src/preload`. Never enable `nodeIntegration` or turn off
  `contextIsolation` or `sandbox`.
- **Validate IPC input in the main process.** Treat everything from the renderer as
  untrusted.
- **Adapters depend only on `@tessera/core`**, never on each other, the desktop app or the UI.
- **Secrets go in the OS keychain**, never in config files, logs or error messages.
- **Destructive operations ask first.** Anything that can delete or overwrite data needs
  explicit confirmation.

## Adding a database adapter

`packages/adapters/memory` is a complete, small example to copy.

1. Create `packages/adapters/<engine>` with a `package.json` named `@tessera/adapter-<engine>`
   that depends on `@tessera/core` (`workspace:*`), and default-export an `AdapterFactory`.
2. Implement `DatabaseAdapter` from `@tessera/core`. Declare honest `capabilities`; the UI
   reads them to decide which views and actions to show. Describe the connection form in
   `connectionFields` (and set `usesPassword`); the app draws the form from it, so no UI code
   is needed. File databases use a `file` field, which gets Browse… (and, with `allowCreate`,
   New…) buttons that open the system file picker.
3. Throw `TesseraError` with a code and a message the user can act on. Use
   `fromNetworkError` for network failures, then map the driver's own errors (bad password,
   permission denied, constraint violations, ...).
4. Honour the `AbortSignal` passed to `read` and `runQuery`, so cancelling stops the work on
   the server too. Adapters run in the main process, so a driver that blocks (a synchronous
   one) must run elsewhere: the SQLite adapter runs `node:sqlite` in a child process, which
   also lets it stop a running statement by ending that process.
   Implement `analyzeQuery` (SQL adapters can use `analyzeSql` from core): it keeps read-only
   connections read-only and makes destructive statements ask first. Where the engine has
   read-only sessions, open them for read-only connections too.
   For CSV export, implement `stream` (and declare `streaming`): it reads a whole table or a
   query's rows through the driver's cursor, a batch at a time, so millions of rows don't
   fill up memory. Without it, tables are exported page by page through `read`, which gets
   slow on big tables, and query results only as far as the query editor shows them.
5. Network engines should work through SSH tunnels: add `tunnelTarget` to the factory (the one
   host and port the settings connect to), and in `connect`, open the socket to
   `options.via` when it's given, while still checking TLS certificates against the server's
   own host name.
6. Add a setup file for the shared contract test suite, which runs against a real database
   in Docker (or, for engines without a server such as SQLite, a temporary file). See [tests/integration](tests/integration/README.md).
7. Register the adapter in `apps/desktop/src/main/adapters/registry.ts`. Add the adapter package
   **and its database driver** (e.g. `pg`) to the desktop app's dependencies: the build bundles
   `@tessera/*` source but keeps drivers as regular modules, and the packaged app only ships the
   desktop app's dependencies.

## Decisions

Significant decisions are recorded in [`docs/adr/`](docs/adr/). If a change reverses or
adds to one, add a new ADR rather than editing the old one.

## Licence

By contributing, you agree that your contributions are licensed under the
[Apache-2.0 licence](LICENSE).
