import { BatchWriteItemCommand, CreateTableCommand, DescribeTableCommand, type DynamoDBClient, type WriteRequest } from "@aws-sdk/client-dynamodb";
import dynamoAdapter from "@tessera/adapter-dynamodb";
import { defineAdapterContract } from "../src/contract.js";
import { CONTRACT_ROWS, CONTRACT_TABLE, NEW_ROW } from "../src/dataset.js";
import { dynamoAvailable, startDynamo } from "../src/servers/dynamodb.js";

const available = await dynamoAvailable();

/** Ids a test may add, which resetting removes again. */
const EXTRA_IDS = [NEW_ROW.id, 2000, 9999, 99_999];
/**
 * A table of large items that no filter matches, so a query over it reads
 * page after page (1 MB each) without finding anything: the slow query.
 */
const SLOW_TABLE = "tessera_slow";
const SLOW_ITEMS = 6000;
const PAD = "x".repeat(10_000);

defineAdapterContract(
  "dynamodb",
  async () => {
    const server = await startDynamo();
    const client = server.client();
    await createTable(client, CONTRACT_TABLE);
    if (await createTable(client, SLOW_TABLE)) {
      await writeAll(
        client,
        SLOW_TABLE,
        Array.from({ length: SLOW_ITEMS }, (_, i) => ({ PutRequest: { Item: { id: { N: String(i) }, pad: { S: PAD } } } })),
      );
    }
    return {
      factory: dynamoAdapter,
      config: server.config(),
      secret: server.secret,
      // DynamoDB Local doesn't check keys, so there is no wrong-password test.
      unreachableConfig: server.config({ endpoint: "http://127.0.0.1:1" }),
      target: { path: [CONTRACT_TABLE], kind: "table" },
      async reset() {
        // Every row written again, whole (a null score is a missing attribute), and the extras deleted.
        await writeAll(client, CONTRACT_TABLE, [
          ...EXTRA_IDS.map((id): WriteRequest => ({ DeleteRequest: { Key: { id: { N: String(id) } } } })),
          ...CONTRACT_ROWS.map(
            (r): WriteRequest => ({
              PutRequest: { Item: { id: { N: String(r.id) }, name: { S: r.name }, ...(r.score === null ? {} : { score: { N: String(r.score) } }) } },
            }),
          ),
        ]);
      },
      queries: {
        selectAll: `SELECT * FROM "${CONTRACT_TABLE}"`,
        invalid: "SELEC nonsense FROM nowhere",
        slow: `SELECT "id" FROM "${SLOW_TABLE}" WHERE "pad" = 'never'`,
        destructive: `DELETE FROM "${CONTRACT_TABLE}"`,
      },
      teardown: async () => {
        client.destroy();
        await server.stop();
      },
    };
  },
  { skip: !available },
);

/** Makes a table keyed by a number `id`, unless it exists; true when it was made. */
async function createTable(client: DynamoDBClient, name: string): Promise<boolean> {
  try {
    await client.send(new DescribeTableCommand({ TableName: name }));
    return false;
  } catch (err) {
    if ((err as Error).name !== "ResourceNotFoundException") throw err;
  }
  await client.send(
    new CreateTableCommand({
      TableName: name,
      AttributeDefinitions: [{ AttributeName: "id", AttributeType: "N" }],
      KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
      BillingMode: "PAY_PER_REQUEST",
    }),
  );
  return true;
}

/** Sends write requests 25 at a time (BatchWriteItem's limit), a few batches at once, retrying any left unprocessed. */
async function writeAll(client: DynamoDBClient, table: string, requests: WriteRequest[]): Promise<void> {
  const batches: WriteRequest[][] = [];
  for (let i = 0; i < requests.length; i += 25) batches.push(requests.slice(i, i + 25));
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      let pending = batches[next++]!;
      while (pending.length > 0) {
        const result = await client.send(new BatchWriteItemCommand({ RequestItems: { [table]: pending } }));
        pending = result.UnprocessedItems?.[table] ?? [];
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}
