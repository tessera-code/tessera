# Integration tests

The **adapter contract**: one set of tests every database adapter must pass, run against a
real database. It makes sure every engine behaves the same way for the UI: paging, sorting,
filters, writes, error codes and cancelling.

## Running them

```sh
pnpm test:integration
```

Adapters for real databases start them in Docker with
[Testcontainers](https://node.testcontainers.org/), so you need Docker Desktop (or Podman)
running. Without it, those suites are skipped locally with a warning; on CI they must run,
and a missing Docker fails the job. SQLite needs no server: its suites use a temporary file
and always run.

To run a single adapter's suite:

```sh
pnpm --filter @tessera/integration-tests test:integration adapters/postgres
```

## Adding an adapter

Add `adapters/<engine>.test.ts` that calls `defineAdapterContract` with a fixture:

```ts
import { GenericContainer } from "testcontainers";
import postgres from "@tessera/adapter-postgres";
import { dockerAvailable } from "../src/containers.js";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE } from "../src/dataset.js";

const docker = await dockerAvailable();

defineAdapterContract("postgres", async () => {
  const container = await new GenericContainer("postgres:17-alpine") /* ... */.start();
  return {
    factory: postgres,
    config: { /* host and port from the container */ },
    secret: "test",
    wrongSecret: "wrong",
    unreachableConfig: { /* same, but a port nothing listens on */ },
    target: { path: ["tessera", "public", CONTRACT_TABLE], kind: "table" },
    reset: async (adapter) => { /* drop, create and fill CONTRACT_TABLE with CONTRACT_ROWS */ },
    queries: { selectAll: "...", invalid: "...", slow: "SELECT pg_sleep(10)" },
    teardown: () => container.stop(),
  };
}, { skip: !docker });
```

The contract table's shape and rows are defined in [`src/dataset.ts`](src/dataset.ts); create
it with the engine's natural types. [`adapters/memory.test.ts`](adapters/memory.test.ts) is a
complete example that needs no container. If the engine's key field has its own name, set
`key` in the fixture (MongoDB stores each row's id in `_id`). Redis keeps each row as a hash
`tessera_contract:<id>`, whose grid key column holds the id.

To run against a server you already have instead of a container, set
`TESSERA_TEST_POSTGRES_URL`, `TESSERA_TEST_MYSQL_URL`, `TESSERA_TEST_MARIADB_URL`,
`TESSERA_TEST_MONGODB_URL`, `TESSERA_TEST_MSSQL_URL`, `TESSERA_TEST_ORACLE_URL`, `TESSERA_TEST_REDIS_URL`,
`TESSERA_TEST_CASSANDRA_URL` or `TESSERA_TEST_DYNAMODB_URL` (see `src/servers/`). The tests create and drop their own tables (on Redis, only keys starting with `tessera_`, in databases 0 and 1; the contract's
`FT.SEARCH` needs Redis 8 or the query engine module). On Cassandra they use the keyspace
`tessera`, and the contract's slow query is a user-defined function, so the server needs
`user_defined_functions_enabled: true`; the container turns it on. DynamoDB runs on DynamoDB
Local, whose contract table is filled with the AWS SDK; its slow query reads a table of
large items (about 60 MB) that no filter matches.

[`adapters/ssh-tunnel.test.ts`](adapters/ssh-tunnel.test.ts) always uses containers: Postgres on a
Docker network with no published port, and an OpenSSH bastion
([`src/servers/bastion.ts`](src/servers/bastion.ts)) as the only way in.

[`adapters/postgres.export.test.ts`](adapters/postgres.export.test.ts) streams a million rows,
as a CSV export does, and checks that memory use stays flat. It creates a table of about
100 MB in the test database.

Add the adapter package to this package's `dependencies`.
