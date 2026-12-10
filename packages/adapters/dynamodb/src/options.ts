import { TesseraError, type ConnectionConfig, type ConnectionField } from "@tessera/core";

export type AuthMode = "default" | "keys";

export interface DynamoSettings {
  region: string;
  /** Another endpoint, such as DynamoDB Local (http://localhost:8000). */
  endpoint?: string;
  auth: AuthMode;
  /** The ~/.aws profile, for `default` sign-in. */
  profile?: string;
  /** For `keys` sign-in; the secret access key is the connection's password. */
  accessKeyId?: string;
  readOnly: boolean;
  name: string;
}

export const connectionFields: ConnectionField[] = [
  { key: "region", kind: "text", label: "Region", placeholder: "us-east-1", required: true, help: "The AWS region the tables are in." },
  {
    key: "auth",
    kind: "select",
    label: "Sign in with",
    choices: [
      { value: "", label: "AWS profile or environment" },
      { value: "keys", label: "Access key" },
    ],
  },
  { key: "profile", kind: "text", label: "Profile", placeholder: "default", help: "A profile from ~/.aws/config, for signing in with a profile." },
  {
    key: "accessKeyId",
    kind: "text",
    label: "Access key ID",
    placeholder: "AKIA…",
    help: "For signing in with an access key. Its secret goes in the password field.",
  },
  {
    key: "endpoint",
    kind: "text",
    label: "Endpoint",
    placeholder: "(AWS)",
    help: "Optional, e.g. http://localhost:8000 for DynamoDB Local.",
    rejectsPassword: true,
  },
];

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;

export function parseSettings(config: ConnectionConfig): DynamoSettings {
  const o = config.options;
  const region = text(o["region"]) ?? "us-east-1";
  const auth = (text(o["auth"]) ?? "default") as AuthMode;
  if (auth !== "default" && auth !== "keys") throw new TesseraError("invalid-input", `Unknown sign-in "${auth}".`);
  const endpoint = text(o["endpoint"]);
  // DynamoDB Local takes any region name; AWS only its own.
  if (!endpoint && !REGION.test(region)) throw new TesseraError("invalid-input", `"${region}" isn't an AWS region name, such as us-east-1.`);
  const settings: DynamoSettings = { region, auth, readOnly: config.readOnly, name: config.name };
  if (endpoint) {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new TesseraError("invalid-input", "The endpoint should be a URL, such as http://localhost:8000.");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new TesseraError("invalid-input", "The endpoint should start with http:// or https://.");
    if (url.username || url.password) throw new TesseraError("invalid-input", "Don't put a user or password in the endpoint.");
    settings.endpoint = url.href.replace(/\/$/, "");
  }
  const profile = text(o["profile"]);
  if (profile && auth === "default") settings.profile = profile;
  const accessKeyId = text(o["accessKeyId"]);
  if (auth === "keys") {
    if (!accessKeyId) throw new TesseraError("invalid-input", "Enter the access key ID, or sign in with a profile.");
    settings.accessKeyId = accessKeyId;
  }
  return settings;
}

/** The endpoint or region, for messages. */
export function describeServer(s: Pick<DynamoSettings, "region" | "endpoint">): string {
  return s.endpoint ?? `DynamoDB in ${s.region}`;
}
