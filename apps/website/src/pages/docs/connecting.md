---
layout: ../../layouts/Docs.astro
title: Connecting to each engine
description: What to fill in to connect Tessera to PostgreSQL, MySQL, SQLite, SQL Server, Oracle, MongoDB, Redis, Cassandra and DynamoDB.
---

Every connection has a name, a password field (saved in your system's keychain), a **Read-only** switch and
a colour tag. The other fields depend on the engine. Fields left empty use the default shown in grey.

## PostgreSQL

- **Host** and **Port** (5432).
- **Database:** the one to open first. The server's other databases open when you expand them.
- **User**, for example `postgres`.
- **SSL:** *Automatic* uses no encryption for this computer and requires it everywhere else. Choose
  *Required, and the certificate must be valid* for servers on the internet.

## MySQL and MariaDB

- **Host** and **Port** (3306).
- **Database:** optional. Queries run in this database, and the others are still listed.
- **User**, for example `root`.
- **SSL:** the same choices as for PostgreSQL.

## SQLite

- **Database file:** choose an existing file, or create a new empty database. There is no user or password.

## SQL Server

- **Host** and **Port** (1433), or an **Instance** name such as `SQLEXPRESS`, in which case the port is found
  automatically.
- **Database:** empty means the login's default database.
- **Authentication:**
  - *SQL Server login*: a user and password.
  - *Windows account (NTLM)*: the user as `DOMAIN\user`.
  - *Microsoft Entra ID: Azure CLI or environment sign-in*: uses the account you signed in with on this
    computer, for example with `az login`.
  - *Microsoft Entra ID: service principal*: the client ID as the user, the **Tenant ID**, and the client
    secret as the password.
- **Encryption:** *Automatic* verifies the certificate, except for this computer.

## Oracle

- **Host**, **Port** (1521) and **Service name**, for example `FREEPDB1`. This is the service name, not the
  SID.
- Or a **Connect string** instead: Easy Connect (`tcps://host:2484/service`), a full connect descriptor,
  or an alias from a wallet's `tnsnames.ora`.
- **User**, and a **Role** of *Normal*, *SYSDBA* or *SYSOPER*.
- **Encryption:** off, or TLS (tcps) with a verified certificate.
- **Wallet:** for mutual TLS, such as Oracle Autonomous Database. Pick any file in the unzipped wallet
  folder, for example `ewallet.pem`.

Tessera talks to Oracle directly, so there is no Oracle Client to install.

## MongoDB

- Either a **Connection string** (`mongodb://…` or `mongodb+srv://…`), or **Host** and **Port** (27017).
  Type the password in the Password field, not in the connection string.
- **Database:** where queries run until you type `use <name>`.
- **User** and **Auth database**: the database the user was created in, usually `admin`.
- **TLS:** *Automatic* is on, except for this computer.
- **Connect directly to this host:** skips replica set discovery, for when the members' names don't resolve
  from your computer.

## Redis

- Either a **Connection URL** (`redis://…` or `rediss://…`), or **Host** and **Port** (6379).
- **Database:** the numbered database the query editor starts in (0 by default).
- **User:** for servers with access control lists (Redis 6 and later). Leave it empty to sign in with a
  password only.
- **TLS:** off, or on with or without checking the certificate.

## Cassandra

- **Host:** one node of the cluster; Tessera finds the others. **Port** is 9042.
- **Data center:** the one to send requests to, as `nodetool status` names it.
- **Keyspace:** optional. The keyspace the query editor starts in.
- **User:** leave it empty for clusters without authentication.
- **TLS:** off, or on with or without checking the certificate.

Filters and sorts that Cassandra can't do itself are done by Tessera over at most 10,000 rows. A filter
that says the partition key *equals* a value reads only that partition, so it is fast on any table.

## DynamoDB

- **Region:** the AWS region your tables are in, for example `eu-west-1`.
- **Sign in with:**
  - *AWS profile or environment*: the same credentials the AWS command-line tool uses. Name a **Profile**
    from `~/.aws/config`, or leave it empty for the default one.
  - *Access key*: the **Access key ID**, with its secret access key in the password field.
- **Endpoint:** optional, for example `http://localhost:8000` for DynamoDB Local.

Items in a DynamoDB table don't all have the same attributes, so Tessera shows the attributes it finds in a
sample of the table. Queries use PartiQL, for example `SELECT * FROM "orders" WHERE "customer" = 'c-42'`.

## Through an SSH tunnel

PostgreSQL, MySQL, SQL Server, Oracle, MongoDB, Redis and Cassandra connections can go through an SSH server.
Tick **Connect through an SSH server** and fill in:

- **SSH host**, **Port** (22) and **SSH user**.
- **Log in with** a password, or a **Private key file** (OpenSSH, PEM or PuTTY `.ppk`; not the `.pub` file)
  and its passphrase, if it has one.

The database **Host** and **Port** above are then the ones the SSH server sees, often `localhost`.
If the tunnel drops, Tessera logs in again the next time it needs the database.
