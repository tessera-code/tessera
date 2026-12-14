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

## Debugging

The app has three kinds of code, and each is debugged differently:

| Code | Runs in | How to debug |
|---|---|---|
| `apps/desktop/src/main`, `packages/**` (adapters, core, ssh) | Electron's main process (Node) | VS Code: **App: main process** |
| `apps/desktop/src/renderer` (React UI) | The window | DevTools, or VS Code: **App: main + renderer** |
| `*.test.ts` | Vitest (Node) | VS Code: **Tests: current file** |

The VS Code configurations are in [`.vscode/launch.json`](.vscode/launch.json); pick one in
the Run and Debug view (Ctrl+Shift+D) and press F5.

- **Main process.** **App: main process** starts the app in dev mode with source maps. Set
  breakpoints anywhere in `src/main` or in an adapter, e.g. in `SessionManager.read` to see
  every table read. `console.log` from the main process prints in the terminal (or VS Code's
  Debug Console), not in DevTools.
- **UI.** In the running app, **View → Toggle Developer Tools** (Ctrl+Shift+I) opens Chrome
  DevTools: Elements, Console, and Sources (Ctrl+P finds a file such as `DataGrid.tsx`) for
  breakpoints. The compound **App: main + renderer** does both from VS Code.
- **IPC.** Every UI call goes `window.tessera` (preload) → a handler in `src/main/ipc.ts` →
  usually `SessionManager` → the adapter. In DevTools' Console you can call the bridge
  directly, e.g. `await window.tessera.db.engines()`; every call resolves to
  `{ ok: true, value }` or `{ ok: false, error }`.
- **Tests.** Open a test file and run **Tests: current file**: it stops at breakpoints in the
  test and in the code under test. Or run one file from a terminal:
  `pnpm --filter @tessera/desktop exec vitest run edits` (a part of the file name is enough);
  `vitest` without `run` watches and reruns on save.
- **Without a database server.** The `memory` engine (development builds only) is a fake
  database with sample data, and SQLite needs only a file, so most features can be tried
  without Docker. Settings and saved connections live in the app's user-data folder. To keep
  experiments away from your own connections, build (`pnpm build`) and start the app with a
  folder of its own: `pnpm --filter @tessera/desktop exec electron . --user-data-dir=<folder>`.

## Writing tests

Tests sit next to the code as `*.test.ts` and run with [Vitest](https://vitest.dev/).

- **UI logic lives in plain modules**, so it can be tested without rendering React: each
  component keeps its rules in a `*-model.ts` file (`connections/form-model.ts`,
  `grid/edits.ts`, `query/query-model.ts`, `grid/export-model.ts`). Put new logic there and
  test it; components stay thin and aren't unit-tested.
- **Main-process services** are tested with real collaborators where that's cheap: the
  `memory` adapter instead of a database (see `sessions/session-manager.test.ts`), temporary
  folders for files (see `storage/settings-store.test.ts`). Fake only what is slow or
  external (the keychain, network, dialogs), by passing it in through the constructor.
- **Adapters** have `unit.test.ts` for pure helpers (parsing options, building SQL). How they
  behave against a real database is tested once for all engines by the contract in
  [`tests/integration`](tests/integration/README.md); engine-only behaviour goes in
  `adapters/<engine>.specific.test.ts` there.
- **What makes a test useful:** it states a behaviour a user or caller relies on, in its name
  (`"refuses writes on read-only connections"`), and fails if that behaviour breaks, not when
  the code is merely rearranged. Check error *codes* (`toMatchObject({ code: "not-found" })`),
  since the UI acts on them. Cover the edges: empty input, NULLs, cancelling, a missing file.
- A good first exercise: pick a model module, read its tests, then change one rule and watch
  which tests fail.

## Workflow

- **One issue, one branch, one PR.** Name the branch `<type>/<issue>-<short-name>`, for
  example `feat/6-postgres-adapter`.
- **Reference the issue** in the PR description with `Closes #<n>`, so merging closes it.
- **Squash-merge** ("Squash and merge" on GitHub). The PR title becomes the commit on `main`, so
  it must follow [Conventional Commits](https://www.conventionalcommits.org/). CI checks this. A
  merge commit would put the change in the release notes twice.
- **Website-only changes** (`apps/website`) don't affect the app's version or release notes.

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
