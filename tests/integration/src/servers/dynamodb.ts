import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { ConnectionConfig } from "@tessera/core";
import { dockerAvailable } from "../containers.js";

export interface DynamoServer {
  endpoint: string;
  accessKeyId: string;
  secret: string;
  config(overrides?: { endpoint?: string; readOnly?: boolean }): ConnectionConfig;
  /** An SDK client for setting up test data. */
  client(): DynamoDBClient;
  stop(): Promise<void>;
}

/**
 * Where DynamoDB tests run: an endpoint given as TESSERA_TEST_DYNAMODB_URL
 * (e.g. http://localhost:8000, a DynamoDB Local that doesn't check keys),
 * otherwise a fresh DynamoDB Local container, in memory, with one database
 * for every access key. Tests only touch tables starting with "tessera_".
 */
const url = () => process.env["TESSERA_TEST_DYNAMODB_URL"];

export async function dynamoAvailable(): Promise<boolean> {
  return url() ? true : dockerAvailable();
}

const REGION = "us-east-1";

export async function startDynamo(): Promise<DynamoServer> {
  let container: StartedTestContainer | undefined;
  let endpoint = url();
  if (!endpoint) {
    container = await new GenericContainer("amazon/dynamodb-local:3.3.2")
      .withCommand(["-jar", "DynamoDBLocal.jar", "-inMemory", "-sharedDb"])
      .withExposedPorts(8000)
      .withWaitStrategy(Wait.forListeningPorts())
      .withStartupTimeout(120_000)
      .start();
    endpoint = `http://${container.getHost()}:${container.getMappedPort(8000)}`;
  }
  // DynamoDB Local takes any key made of letters and digits.
  const accessKeyId = "tessera";
  const secret = "tessera";
  const given = endpoint;
  return {
    endpoint: given,
    accessKeyId,
    secret,
    config: ({ endpoint = given, readOnly = false } = {}) => ({
      id: "00000000-0000-4000-8000-000000000011",
      name: "Integration (dynamodb)",
      engine: "dynamodb",
      options: { region: REGION, endpoint, auth: "keys", accessKeyId },
      readOnly,
    }),
    client: () => new DynamoDBClient({ region: REGION, endpoint: given, credentials: { accessKeyId, secretAccessKey: secret } }),
    stop: async () => {
      await container?.stop();
    },
  };
}
