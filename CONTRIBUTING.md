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

1. Create `packages/adapters/<engine>` with a `package.json` named `@tessera/adapter-<engine>`
   that depends on `@tessera/core` (`workspace:*`).
2. Implement `DatabaseAdapter` from `@tessera/core`. Declare honest `capabilities`; the UI
   reads them to decide which views and actions to show.
3. Map driver errors to the error types in `@tessera/core`.
4. Run the shared contract test suite against a real database in Docker.
5. Register the adapter in the desktop app's adapter registry.

## Decisions

Significant decisions are recorded in [`docs/adr/`](docs/adr/). If a change reverses or
adds to one, add a new ADR rather than editing the old one.

## Licence

By contributing, you agree that your contributions are licensed under the
[Apache-2.0 licence](LICENSE).
