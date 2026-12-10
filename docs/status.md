# Project status

Updated 3 December 2026, after PR #60. The issue-by-issue plan is the
[roadmap issue (#38)](https://github.com/tessera-code/tessera/issues/38); this page says where
things stand and what's next.

## What works

- **Engines:**
  - PostgreSQL, MySQL and MariaDB, SQLite, MongoDB, SQL Server, Oracle and Redis.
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
- **Schema compare (PostgreSQL):** compares two schemas, on one server or two, shows each
  table and view side by side, and writes the migration script to copy or open in the query
  editor.
- **ER diagrams (every SQL engine):** right-click a schema (or a MySQL database; the ER
  button for SQLite) and choose *View ER diagram*. Tables and their foreign keys are laid out
  automatically. You can pick which tables to show, pan and zoom, highlight a table's links,
  and export the picture as SVG or PNG. A table's Structure view lists its foreign keys too.
- **Releases:**
  - release-please versioning.
  - Installers for macOS, Windows and Linux on GitHub Releases.
  - Auto-update with Stable and Beta channels.

## Done

- **MVP (v0.1):** everything except #1, #18 and #19 below.
- **Phase 2:** #21 SQL Server, #22 Oracle, #23 Redis, #24 SSH tunnels and #25 CSV export.
- **Phase 3:** #30 Schema compare, for PostgreSQL, and #32 ER diagrams (licence gating comes
  with #27).

## Waiting on a decision or an account

| Issue | What's needed |
|---|---|
| #1 | Confirm the product name, domain and trademark. |
| #18, #19 | Code-signing certificates: an Apple Developer ID for macOS, and a Windows certificate. Unsigned builds work, but show OS warnings. |
| #26 | Decide which features are free and which are paid, and at what price. #27–#29 and the "pro" features (#30–#34) depend on it. |
| — | release-please can't open its release PR yet. Turn on *Settings → Actions → Allow GitHub Actions to create and approve pull requests*, or add a `RELEASE_PLEASE_TOKEN` secret. |

## Next up (Phase 3)

- **Can start now:**
  - Adapters: #35 Cassandra and #36 DynamoDB.
  - The website: #37.
- **Can start without a licence check, adding the gating later with #27:**
  - #33 Saved-query library.
  - #31 Import and export wizards: the export formats are done (first of two PRs); the
    import wizard (CSV, Excel, JSON into a table) is next.
  - #34 AI query assistance.

## Known limits and follow-ups

- **Redis export:** Redis has no streaming read, so tables are exported page by page.
- **"All rows" export of a query result:** it runs the statement again on a connection of its
  own. So it doesn't see uncommitted changes, or temporary tables, from the query editor's
  session.
- **Oracle wallets:** wallet passwords are typed at connect time. The second keychain secret
  added for SSH could store them too.
- **Schema compare:** only PostgreSQL so far; other SQL engines need their own `readSchema`
  and script generator. It compares tables (columns, constraints, indexes) and views.
  Sequences, functions, triggers, types, comments and permissions aren't compared, and a
  renamed object shows as one dropped and one created.
- **ER diagrams:** each table is read with its own `describe` call, four at a time, so a
  schema of hundreds of tables on a distant server takes a while; progress shows, and it can
  be stopped part way. A big schema's links cross a lot. Clicking a table highlights its
  links, and *Key columns only* shrinks the boxes. Foreign keys to other schemas are counted
  but not drawn. The tables can't be dragged, and the layout isn't saved.
