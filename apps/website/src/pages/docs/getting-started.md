---
layout: ../../layouts/Docs.astro
title: Getting started
description: Install Tessera, add a connection and run your first query.
---

## 1. Install

Download the installer for your system from the [download page](/download).

The installers aren't code-signed yet, so your system warns you the first time:

- **Windows:** SmartScreen says "Windows protected your PC". Choose **More info**, then **Run anyway**.
- **macOS:** open the disk image and drag Tessera to Applications. The first time, right-click Tessera in
  Applications and choose **Open**, then **Open** again. After that it opens normally.
- **Linux:** make the AppImage executable (`chmod +x Tessera-*.AppImage`) and run it, or install the
  .deb package with `sudo apt install ./Tessera-*.deb`.

## 2. Add a connection

Click **New connection**, pick the database engine and fill in the fields. Each engine asks for what it
needs: usually a host, port, user and password. [Connecting to each engine](/docs/connecting) explains
every field.

A few settings are the same for every engine:

- **Password:** kept in your operating system's keychain, never in a plain-text file.
- **Read-only:** Tessera refuses to insert, change or delete data through this connection, in the grid and in
  the query editor. Turn it on for databases you only want to look at.
- **Colour tag:** shown beside the connection, so production stands out.
- **SSH tunnel:** for databases you can only reach through a bastion host.

Click **Test connection** to check the settings, then **Save**.

## 3. Browse and edit

Open the connection to see its databases, schemas and tables in the sidebar. Click a table to see its rows.
From there you can:

- filter and sort the rows,
- change a value by double-clicking it, add rows and delete rows. Nothing is sent straight away: **Review and
  apply…** shows every change before it is made, and **Discard** drops them all,
- export the rows to CSV, Excel, JSON or SQL.

## 4. Run a query

Click **New query** and type a query in the engine's own language: SQL for relational databases, shell
commands such as `db.users.find({})` for MongoDB, Redis commands, CQL for Cassandra, or PartiQL for DynamoDB.
Press **Run** (Ctrl+Enter) for the statement at the cursor, or **Run all**. A slow query can be stopped
with **Cancel**.

Statements that can destroy data, such as `DROP TABLE` or a `DELETE` without a `WHERE`, ask you to confirm
first.
