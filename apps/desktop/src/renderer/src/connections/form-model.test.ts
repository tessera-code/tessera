import { describe, expect, it } from "vitest";
import type { ConnectionSummary, EngineInfo } from "../../../shared/ipc";
import {
  connectionSubtitle,
  fileTitle,
  initialForm,
  toInput,
  toPatch,
  toTestInput,
  unsavedPassword,
  unsavedSshPassword,
  validate,
  changesConnection,
  type FormState,
} from "./form-model";

const engine: EngineInfo = {
  engine: "postgres",
  displayName: "PostgreSQL",
  capabilities: { model: "relational", queryLanguage: "sql", transactions: true, schemas: true },
  usesPassword: true,
  supportsSsh: true,
  connectionFields: [
    { key: "host", kind: "text", label: "Host", required: true },
    { key: "port", kind: "number", label: "Port", min: 1, max: 65535 },
    { key: "verbose", kind: "boolean", label: "Verbose" },
    {
      key: "sslMode",
      kind: "select",
      label: "SSL",
      choices: [
        { value: "", label: "Automatic" },
        { value: "disable", label: "Off" },
      ],
    },
  ],
};

const saved: ConnectionSummary = {
  id: "6f1c2c7e-8d1b-4f6a-9b0e-2a7c1d3e4f5a",
  name: "Prod",
  engine: "postgres",
  options: { host: "db", port: 5433, verbose: true },
  readOnly: true,
  color: "#e5484d",
  hasPassword: true,
  hasSshPassword: false,
};

const fresh = (patch: Partial<FormState> = {}): FormState => ({
  ...initialForm({ engine, canSavePasswords: true }),
  name: "Local",
  ...patch,
});

describe("connection form", () => {
  it("starts empty for a new connection and from the saved values when editing", () => {
    expect(initialForm({ engine, canSavePasswords: true })).toEqual({
      name: "",
      engine: "postgres",
      values: { host: "", port: "", verbose: false, sslMode: "" },
      password: "",
      savePassword: true,
      readOnly: false,
      color: null,
      ssh: { enabled: false, values: { host: "", port: "", username: "", auth: "key", keyPath: "" }, password: "", savePassword: true },
    });
    expect(initialForm({ engine, existing: saved, canSavePasswords: true })).toMatchObject({
      name: "Prod",
      values: { host: "db", port: "5433", verbose: true, sslMode: "" },
      savePassword: true,
      readOnly: true,
      color: "#e5484d",
    });
    expect(initialForm({ engine, canSavePasswords: false }).savePassword).toBe(false);
  });

  it("checks the name, required fields and numbers", () => {
    const form = fresh({ name: " ", values: { host: "", port: "70000", verbose: false, sslMode: "weird" } });
    expect(validate(form, engine)).toEqual({
      name: "Give the connection a name.",
      host: "Host is required.",
      port: "Port must be a whole number from 1 to 65535.",
      sslMode: "Choose a value for SSL.",
    });
    expect(validate(fresh({ values: { host: "h", port: "5432", verbose: false, sslMode: "" } }), engine)).toEqual({});
  });

  it("leaves empty fields out so the adapter's defaults apply", () => {
    const form = fresh({ values: { host: " db ", port: "", verbose: false, sslMode: "" }, password: "pw" });
    expect(toInput(form, engine)).toEqual({ name: "Local", engine: "postgres", options: { host: "db" }, readOnly: false, password: "pw" });
    const full = fresh({ values: { host: "db", port: "6000", verbose: true, sslMode: "disable" }, color: "#30a46c" });
    expect(toInput(full, engine)).toMatchObject({ options: { host: "db", port: 6000, verbose: true, sslMode: "disable" }, color: "#30a46c" });
  });

  it("only saves a password when asked to, and connects with an unsaved one once", () => {
    const form = fresh({ values: { host: "db", port: "", verbose: false, sslMode: "" }, password: "pw", savePassword: false });
    expect(toInput(form, engine)).not.toHaveProperty("password");
    expect(unsavedPassword(form, engine)).toBe("pw");
    expect(unsavedPassword({ ...form, savePassword: true }, engine)).toBeUndefined();
  });

  it("keeps, replaces or forgets a saved password when editing", () => {
    const form = initialForm({ engine, existing: saved, canSavePasswords: true });
    expect(toPatch(form, engine, saved)).not.toHaveProperty("password");
    expect(toPatch({ ...form, password: "new" }, engine, saved).password).toBe("new");
    expect(toPatch({ ...form, savePassword: false }, engine, saved).password).toBeNull();
    expect(toPatch({ ...form, color: null }, engine, saved).color).toBeNull();
  });

  it("tests with the typed password, else the saved one", () => {
    const form = initialForm({ engine, existing: saved, canSavePasswords: true });
    expect(toTestInput(form, engine, saved)).toEqual({ engine: "postgres", options: saved.options, connectionId: saved.id });
    expect(toTestInput({ ...form, password: "typed" }, engine, saved)).toEqual({ engine: "postgres", options: saved.options, password: "typed" });
    expect(toTestInput({ ...form, savePassword: false }, engine, saved)).toEqual({ engine: "postgres", options: saved.options });
  });

  it("describes where a connection points", () => {
    expect(connectionSubtitle({ options: { host: "db", port: 5432, user: "app", database: "shop" } })).toBe("app@db:5432/shop");
    expect(connectionSubtitle({ options: { host: "db" } })).toBe("db");
    expect(connectionSubtitle({ options: {} }, engine)).toBe("PostgreSQL");
  });
});

describe("file connections", () => {
  const sqlite: EngineInfo = {
    engine: "sqlite",
    displayName: "SQLite",
    capabilities: { model: "relational", queryLanguage: "sql", transactions: true, schemas: false },
    usesPassword: false,
    supportsSsh: false,
    connectionFields: [{ key: "path", kind: "file", label: "Database file", required: true, allowCreate: true }],
  };

  it("requires the file, sends its path and no password, and shows the path as the subtitle", () => {
    const form: FormState = { ...initialForm({ engine: sqlite, canSavePasswords: true }), name: "Orders" };
    expect(validate(form, sqlite)).toEqual({ path: "Database file is required." });
    const chosen = { ...form, values: { path: " /data/orders.sqlite " }, password: "ignored" };
    expect(validate(chosen, sqlite)).toEqual({});
    expect(toInput(chosen, sqlite)).toEqual({ name: "Orders", engine: "sqlite", options: { path: "/data/orders.sqlite" }, readOnly: false });
    expect(connectionSubtitle({ options: { path: "/data/orders.sqlite" } }, sqlite)).toBe("orders.sqlite · /data");
    expect(connectionSubtitle({ options: { path: "C:\\db\\shop.db" } }, sqlite)).toBe("shop.db · C:\\db");
    expect(connectionSubtitle({ options: { path: "/top.db" } }, sqlite)).toBe("top.db · /");
  });

  it("names a connection after its file", () => {
    expect(fileTitle("/data/orders.sqlite")).toBe("orders");
    expect(fileTitle("C:\\Users\\me\\My Data.db")).toBe("My Data");
    expect(fileTitle("/data/.hidden")).toBe(".hidden");
    expect(fileTitle("/data/archive.2025.db")).toBe("archive.2025");
  });
});

describe("connection strings", () => {
  const mongo: EngineInfo = {
    engine: "mongodb",
    displayName: "MongoDB",
    capabilities: { model: "document", queryLanguage: "mongo", transactions: false, schemas: false },
    usesPassword: true,
    supportsSsh: true,
    connectionFields: [
      { key: "url", kind: "text", label: "Connection string", rejectsPassword: true },
      { key: "host", kind: "text", label: "Host" },
    ],
  };

  it("refuses a password in the connection string, and shows the string as the subtitle", () => {
    const form: FormState = { ...initialForm({ engine: mongo, canSavePasswords: true }), name: "Atlas" };
    expect(validate({ ...form, values: { url: "mongodb+srv://app:secret@cluster.example.net/shop", host: "" } }, mongo)).toEqual({
      url: expect.stringMatching(/Password field/),
    });
    expect(validate({ ...form, values: { url: "mongodb+srv://app@cluster.example.net/shop", host: "" } }, mongo)).toEqual({});
    expect(connectionSubtitle({ options: { url: "mongodb+srv://app@cluster.example.net/shop", host: "ignored" } }, mongo)).toBe(
      "mongodb+srv://app@cluster.example.net/shop",
    );
  });
});

describe("SSH tunnels", () => {
  const withSsh = (ssh: Partial<FormState["ssh"]>, values: Record<string, string> = {}): FormState => {
    const form = fresh({ values: { host: "db.internal", port: "", verbose: false, sslMode: "" } });
    return { ...form, ssh: { ...form.ssh, enabled: true, ...ssh, values: { ...form.ssh.values, host: "bastion", username: "deploy", keyPath: "/k/id", ...values } } };
  };

  it("checks the SSH fields only when the tunnel is on", () => {
    expect(validate(withSsh({ enabled: false }, { host: "" }), engine)).toEqual({});
    expect(validate(withSsh({}, { host: "", username: "", port: "0", keyPath: "" }), engine)).toEqual({
      "ssh.host": "SSH host is required.",
      "ssh.port": "Port must be a whole number from 1 to 65535.",
      "ssh.username": "SSH user is required.",
      "ssh.keyPath": "Private key is required.",
    });
    // A password login has no key file.
    expect(validate(withSsh({}, { auth: "password", keyPath: "" }), engine)).toEqual({});
  });

  it("saves the tunnel and its passphrase, defaulting to port 22", () => {
    expect(toInput(withSsh({ password: "phrase" }), engine)).toMatchObject({
      ssh: { host: "bastion", port: 22, username: "deploy", privateKeyPath: "/k/id" },
      sshPassword: "phrase",
    });
    const password = toInput(withSsh({ password: "pw", savePassword: false }, { auth: "password", port: "2222" }), engine);
    expect(password.ssh).toEqual({ host: "bastion", port: 2222, username: "deploy" });
    expect(password).not.toHaveProperty("sshPassword");
    expect(unsavedSshPassword(withSsh({ password: "pw", savePassword: false }), engine)).toBe("pw");
    expect(toInput(withSsh({ password: "pw" }), { ...engine, supportsSsh: false })).not.toHaveProperty("ssh");
  });

  it("keeps, replaces or forgets the saved SSH password when editing", () => {
    const existing: ConnectionSummary = { ...saved, ssh: { host: "bastion", port: 22, username: "deploy", privateKeyPath: "/k/id" }, hasSshPassword: true };
    const edit = (ssh: Partial<FormState["ssh"]>, values: Record<string, string> = {}) => {
      const form = initialForm({ engine, existing, canSavePasswords: true });
      return toPatch({ ...form, ssh: { ...form.ssh, ...ssh, values: { ...form.ssh.values, ...values } } }, engine, existing);
    };
    expect(initialForm({ engine, existing, canSavePasswords: true }).ssh).toMatchObject({ enabled: true, savePassword: true, values: { auth: "key", port: "" } });
    const unchanged = edit({});
    expect(unchanged.ssh).toEqual(existing.ssh);
    expect(unchanged).not.toHaveProperty("sshPassword");
    expect(changesConnection(existing, unchanged)).toBe(false);
    expect(edit({ password: "new" }).sshPassword).toBe("new");
    expect(edit({ savePassword: false }).sshPassword).toBeNull();
    // A saved passphrase isn't a password: switching the login method forgets it.
    expect(edit({}, { auth: "password" })).toMatchObject({ ssh: { host: "bastion", port: 22, username: "deploy" }, sshPassword: null });
    const off = edit({ enabled: false });
    expect(off.ssh).toBeNull();
    expect(changesConnection(existing, off)).toBe(true);
  });

  it("tests with the typed SSH password, else the saved one", () => {
    const existing: ConnectionSummary = { ...saved, hasPassword: false, ssh: { host: "bastion", port: 22, username: "deploy", privateKeyPath: "/k/id" }, hasSshPassword: true };
    const form = initialForm({ engine, existing, canSavePasswords: true });
    expect(toTestInput(form, engine, existing)).toMatchObject({ connectionId: existing.id, ssh: existing.ssh });
    expect(toTestInput({ ...form, ssh: { ...form.ssh, password: "typed" } }, engine, existing)).toMatchObject({ sshPassword: "typed" });
    expect(toTestInput({ ...form, ssh: { ...form.ssh, password: "typed" } }, engine, existing)).not.toHaveProperty("connectionId");
  });

  it("shows the SSH server in the subtitle", () => {
    expect(connectionSubtitle({ options: { host: "db.internal", port: 5432 }, ssh: { host: "bastion", port: 22, username: "u" } })).toBe("db.internal:5432 · via bastion");
  });
});
