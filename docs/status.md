# Project status

Updated 15 December 2026, with the licence service (#28). The issue-by-issue plan is the
[roadmap issue (#38)](https://github.com/tessera-code/tessera/issues/38); this page says where
things stand and what's next.

## What works

- **Engines:**
  - PostgreSQL, MySQL and MariaDB, SQLite, MongoDB, SQL Server, Oracle, Redis, Cassandra and DynamoDB.
  - Development builds also have a fake in-memory engine.
- **Connections:**
  - A form generated from each adapter, with connection testing.
  - Passwords in the OS keychain.
  - Read-only mode.
  - SSH tunnels through a bastion host, with host-key checks.
- **Browsing and editing:**
  - The object tree.
  - A data grid with server-side filters and sort, and staged edits you review before applying.
  - A document editor for MongoDB.
  - A key editor for Redis.
- **Queries:**
  - A Monaco editor with autocomplete and history.
  - Destructive statements ask first.
  - Cancelling works.
- **Export:** CSV, Excel, JSON (an array or JSON Lines) or SQL INSERT statements (for
  PostgreSQL, MySQL, SQL Server, Oracle or SQLite), from any table, filtered view or query
  result. It streams, so millions of rows are fine; Excel goes on to a new sheet past a
  sheet's 1,048,576 rows.
- **Import:** right-click a table to import a CSV, Excel (.xlsx) or JSON file (an array or
  JSON Lines) into it, or a schema or database (the Import button for SQLite) to import into a
  new table. A preview shows the file as Tessera reads it: the separator is guessed, and you
  pick the sheet and whether there's a header row. Then each column gets a name and a type for
  a new table, or is matched to a column of the existing one. Files stream through in batches,
  with progress and Cancel, so their size doesn't matter.
- **Schema compare (PostgreSQL):** compares two schemas, on one server or two, shows each
  table and view side by side, and writes the migration script to copy or open in the query
  editor.
- **ER diagrams (every SQL engine):** right-click a schema (or a MySQL database; the ER
  button for SQLite) and choose *View ER diagram*. Tables and their foreign keys are laid out
  automatically. You can pick which tables to show, pan and zoom, highlight a table's links,
  and export the picture as SVG or PNG. A table's Structure view lists its foreign keys too.
- **Website (`apps/website`, Astro):** a landing page, a download page, a pricing page and docs (getting
  started, connecting to each engine, FAQ). The download buttons ask the GitHub API for the
  latest release in the browser, so they point at the newest installers without a rebuild.
  `pnpm --filter @tessera/website dev` runs it locally. Not hosted yet.
- **Releases:**
  - release-please versioning.
  - Installers for macOS, Windows and Linux on GitHub Releases.
  - Auto-update with Stable and Beta channels.

## Done

- **MVP (v0.1):** everything except #1, #18 and #19 below.
- **Phase 2:** #21 SQL Server, #22 Oracle, #23 Redis, #24 SSH tunnels and #25 CSV export.
- **Phase 3:** #30 Schema compare, for PostgreSQL, #31 Import and export wizards, #32 ER
  diagrams (licence gating comes with #27), #35 Cassandra and #36 DynamoDB.

## Waiting on a decision or an account

| Issue | What's needed |
|---|---|
| #1 | Confirm the product name, domain and trademark. |
| #18, #19 | Code-signing certificates: an Apple Developer ID for macOS, and a Windows certificate. Unsigned builds work, but show OS warnings. |
| #26 | Decided in [ADR 0002](adr/0002-free-and-paid.md) and [ADR 0003](adr/0003-licence-service.md) (Polar sells the licence). Set `price` and `checkoutUrl` in `apps/website/src/config/pricing.json` once the Polar product exists; until then the pricing page says "Coming soon". |
| #37 | Hosting the website: an Azure account for Azure Static Web Apps, its deployment token as a repository secret, and the domain from #1. |
| — | release-please can't open its release PR yet. Turn on *Settings → Actions → Allow GitHub Actions to create and approve pull requests*, or add a `RELEASE_PLEASE_TOKEN` secret. |

## Next up (Phase 3)

- **#27 Licence checks, done:**
  - Done: the `@tessera/licensing` package (signing and offline checking), Settings → Licence
    to enter a licence key, and the rule for which connections are on this computer (each
    adapter's `isLocal`; anything through an SSH tunnel is remote).
  - Done: schema compare, ER diagrams, import, export and creating tables check for a
    licence on remote databases (`SessionManager.requirePaid`).
  - **The locks are off** (`LICENCES_ON_SALE = false` in `packages/licensing/src/keys.ts`):
    nothing can be bought yet, and no licence can be valid until the licence service (#28) has
    a signing key. Add its public key there and set the flag to true together.
  - Done: the query editor recognises paid statements (`StatementAnalysis.paid`): CREATE,
    user and permission changes (GRANT, REVOKE, CREATE/ALTER/DROP USER or ROLE …), BACKUP and
    RESTORE, and replication commands, in SQL, CQL, MongoDB shell and Redis commands. Dynamic
    SQL inside strings (EXECUTE IMMEDIATE, EXEC('…')) isn't seen.
- **#28 Licence service, parts 1 and 2 done:** `apps/licence-service` signs a licence when Polar
  reports a paid order, emails it through Resend, gives the thank-you page its key and re-sends
  lost keys ([ADR 0003](adr/0003-licence-service.md)). The website has the pages that use it:
  `/thank-you?checkout_id=…` shows the key after paying, and `/lost-key` has it emailed again.
  Still to do: running the service on Azure with the website (#37), and the setup in Polar and
  Resend, with the signing key, described in `apps/licence-service/README.md`.
- **Can start without a licence check, adding the gating later with #27:**
  - #33 Saved-query library.
  - #34 AI query assistance.

## Known limits and follow-ups

- **DynamoDB:**
  - Sign in with an AWS profile (or the environment), or an access key and its secret.
    Temporary session tokens only work through a profile.
  - Without a filter or sort, a table is scanned a page at a time. Filters and sorts run in
    Tessera over at most 10,000 items. On a bigger table, filter on the partition key with
    "equals" to read one partition, or use the query editor (PartiQL).
  - Columns are inferred from a sample of 200 items, as for MongoDB.
  - No transactions: grid edits are applied one at a time, each conditional on the item
    existing (or not, for inserts).
  - Tables can't be created by an import (DynamoDB needs a key). Importing into an existing
    table works.
- **Cassandra:**
  - Without a filter or sort, a table is read in Cassandra's own pages, in token order.
    Filters and sorts run in Tessera over at most 10,000 rows. On a bigger table, filter on
    the whole partition key with "equals" to read one partition, or use the query editor.
  - No transactions, so grid edits are applied one at a time. Inserts use IF NOT EXISTS,
    and updates and deletes use IF EXISTS.
  - A cancelled query stops in Tessera, but Cassandra can't stop it on the server.
  - "Run statement at cursor" runs one statement of a BEGIN BATCH … APPLY BATCH block. Select
    the whole batch, or run all, to run it as a batch.
  - Tables can't be created by an import: Cassandra needs a primary key, which an import
    doesn't choose. Importing into an existing table works.
  - The Structure view's "Nullable" for a regular column says whether sampled rows have
    empty values: Cassandra has no NOT NULL.
- **Redis export:** Redis has no streaming read, so tables are exported page by page.
- **"All rows" export of a query result:** it runs the statement again on a connection of its
  own. So it doesn't see uncommitted changes, or temporary tables, from the query editor's
  session.
- **Oracle wallets:** wallet passwords are typed at connect time. The second keychain secret
  added for SSH could store them too.
- **Import:** each batch of rows goes in its own transaction, so when a row fails (a value
  that doesn't fit its column, or a constraint), the rows before it stay in the table and the
  error says how many there are. A new table made for an import isn't dropped when the import
  fails or is cancelled. New tables get no primary key. Old .xls workbooks aren't read (save
  them as .xlsx), and CSV values must use a dot for decimals.
- **Schema compare:** only PostgreSQL so far; other SQL engines need their own `readSchema`
  and script generator. It compares tables (columns, constraints, indexes) and views.
  Sequences, functions, triggers, types, comments and permissions aren't compared, and a
  renamed object shows as one dropped and one created.
- **ER diagrams:** each table is read with its own `describe` call, four at a time, so a
  schema of hundreds of tables on a distant server takes a while; progress shows, and it can
  be stopped part way. A big schema's links cross a lot. Clicking a table highlights its
  links, and *Key columns only* shrinks the boxes. Foreign keys to other schemas are counted
  but not drawn. The tables can't be dragged, and the layout isn't saved.
