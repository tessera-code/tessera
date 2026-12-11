# 0002: What is free and what is paid

- **Status:** Accepted
- **Date:** 2026-12-11

## Context

Tessera is free and open source, with some functionality behind a paid licence (ADR 0001).
Issue #26 asked which functionality is paid, what a licence covers, what it costs and who
sells it. The first proposal made whole features paid (schema compare, ER diagrams and so on).
The decision below draws the line mainly by *where the database is* and *what the operation
does* instead.

## Decisions

### Everything is free on a local database

A connection is **local** when Tessera can tell the database runs on this computer:

- a SQLite file, or
- a server whose every host is `localhost`, an address in `127.0.0.0/8`, or `::1`, reached
  without an SSH tunnel. This covers a local PostgreSQL service, databases in Docker
  containers and DynamoDB Local. For MongoDB and Redis connection strings, every host in the
  string must be local. For an Oracle connect string or wallet alias whose host Tessera can't
  read, the connection counts as remote.

Every other connection is **remote**, including databases on the local network and those
reached through an SSH tunnel (the tunnel's far end is another machine).

### On a remote database, working with data is free

Free on every connection:

- connecting, browsing the object tree and table structure;
- reading data: the grid, filters and sorts, and read queries in the query editor;
- inserting, updating and deleting rows, documents and keys, in the grid, the document and
  key editors, and the query editor.

### On a remote database, these need a licence

- **Creating database objects:** databases, schemas, keyspaces, tables, collections, views,
  indexes, sequences, functions, procedures, triggers, types and so on. This covers both the
  UI (for example importing into a new table) and statements run in the query editor
  (`CREATE …`, MongoDB `createCollection`, DynamoDB `CreateTable`).
- **Replication, backup and restore, and user management** (users, roles, grants). Tessera
  has none of these yet; they will be paid features when built. In the query editor this
  includes statements such as `CREATE USER`, `GRANT` and `REVOKE`.
- **Features:** schema compare (#30), ER diagrams (#32), the import and export wizards (#31),
  the saved-query library (#33) and AI query assistance (#34).

All of these stay free on local databases.

Not listed, so free everywhere: changing or dropping existing objects (`ALTER`, `DROP`,
`TRUNCATE`), SSH tunnels, query history and Cancel. A later ADR can change that.

### The licence: pay once, keep it forever

- One payment unlocks the paid functionality in **every future version**. There is no
  subscription and no major-version limit.
- The licence is an Ed25519-signed file checked offline (#27). Since it never expires, it
  doesn't need to carry a version.

### Price and payment provider

- The price isn't fixed in this record. The website reads the price, currency and checkout
  link from one configuration file, so changing the price is a one-line change.
- The payment provider (a merchant of record such as Lemon Squeezy or Paddle) is still to be
  chosen. The checkout link (#37) and licence issuing (#28) wait for it.

## Consequences

- **The licence check sits in the public app.** Deciding whether a connection is local, and
  whether a query statement creates an object or manages users, happens in the main process
  of the open-source app. Someone building Tessera from source can remove the check. This
  keeps honest users honest, and that is the intent.
- **Some paid features are already public.** Schema compare, ER diagrams and the import and
  export wizards are in the Apache-2.0 repository today. #29 planned to keep paid code in a
  private `tessera-pro` repository. Moving them there later keeps them out of new public
  builds, but the versions already published stay usable under Apache-2.0.
- **The query editor has to classify statements.** Today adapters label each statement as a
  read or a write. #27 needs a finer label: object creation and user management, for every
  engine's language (SQL dialects, CQL, PartiQL, MongoDB shell and Redis commands).
- **Lifetime licences bring no recurring income** from existing buyers. Paid upgrades or a
  version-limited licence would need a new ADR, and couldn't take anything away from earlier
  buyers.
- **"Local" is decided by the connection's address,** not by where the server actually runs.
  A port forwarded to `localhost` by another tool (`kubectl port-forward`, a VPN client)
  counts as local.
