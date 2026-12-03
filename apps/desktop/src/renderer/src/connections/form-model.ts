import type { ConnectionField } from "@tessera/core";
import type {
  ConnectionInput,
  ConnectionPatch,
  ConnectionSummary,
  ConnectionTestInput,
  EngineInfo,
  SshSettings,
} from "../../../shared/ipc";

/**
 * The connection form's state and the rules for turning it into API calls.
 * Kept free of React so it can be unit-tested.
 */

/** Colour tags offered in the form; `null` means no tag. */
export const COLOR_TAGS: { value: string | null; label: string }[] = [
  { value: null, label: "None" },
  { value: "#e5484d", label: "Red" },
  { value: "#f76b15", label: "Orange" },
  { value: "#ffc53d", label: "Yellow" },
  { value: "#30a46c", label: "Green" },
  { value: "#3e63dd", label: "Blue" },
  { value: "#8e4ec6", label: "Purple" },
];

/** Text, number and select fields hold strings while editing; booleans hold booleans. */
export type FieldValues = Record<string, string | boolean>;

export interface FormState {
  name: string;
  engine: string;
  values: FieldValues;
  /** What the user typed. Empty means "keep the saved password" when editing. */
  password: string;
  /** Keep the password in the OS keychain. Unchecking it on a saved password forgets it. */
  savePassword: boolean;
  readOnly: boolean;
  color: string | null;
  ssh: SshForm;
}

/** The SSH tunnel part of the form (engines with `supportsSsh`). */
export interface SshForm {
  enabled: boolean;
  /** host, port, username, auth ("password" or "key") and keyPath, as for SSH_FIELDS. */
  values: FieldValues;
  /** The SSH password, or the key's passphrase. Empty means "keep the saved one" when editing. */
  password: string;
  savePassword: boolean;
}

/** The SSH settings' fields; their errors are keyed "ssh.<key>". */
export function sshFields(auth: string): ConnectionField[] {
  return [
    { key: "host", kind: "text", label: "SSH host", placeholder: "bastion.example.com", required: true },
    { key: "port", kind: "number", label: "Port", placeholder: "22", min: 1, max: 65535 },
    { key: "username", kind: "text", label: "SSH user", required: true },
    {
      key: "auth",
      kind: "select",
      label: "Log in with",
      choices: [
        { value: "key", label: "Private key file" },
        { value: "password", label: "Password" },
      ],
    },
    ...(auth === "key"
      ? [
          {
            key: "keyPath",
            kind: "file",
            label: "Private key",
            required: true,
            placeholder: "e.g. ~/.ssh/id_ed25519",
            help: "An OpenSSH, PEM or PuTTY (.ppk) private key: not the .pub file.",
            filters: [{ name: "All files", extensions: ["*"] }],
          } satisfies ConnectionField,
        ]
      : []),
  ];
}

export type FormErrors = Partial<Record<string, string>>;

export interface FormContext {
  engine: EngineInfo;
  /** The connection being edited; absent when creating one. */
  existing?: ConnectionSummary;
  canSavePasswords: boolean;
}

export function initialForm({ engine, existing, canSavePasswords }: FormContext): FormState {
  return {
    name: existing?.name ?? "",
    engine: engine.engine,
    values: initialValues(engine.connectionFields, existing?.engine === engine.engine ? existing.options : {}),
    password: "",
    savePassword: canSavePasswords && (existing ? existing.hasPassword : true),
    readOnly: existing?.readOnly ?? false,
    color: existing?.color ?? null,
    ssh: initialSsh(existing, canSavePasswords),
  };
}

function initialSsh(existing: ConnectionSummary | undefined, canSavePasswords: boolean): SshForm {
  const saved = existing?.ssh;
  return {
    enabled: saved !== undefined,
    values: {
      host: saved?.host ?? "",
      port: saved && saved.port !== 22 ? String(saved.port) : "",
      username: saved?.username ?? "",
      auth: saved && !saved.privateKeyPath ? "password" : "key",
      keyPath: saved?.privateKeyPath ?? "",
    },
    password: "",
    savePassword: canSavePasswords && (saved ? existing?.hasSshPassword === true : true),
  };
}

/** Field values for `fields`, taken from saved options where they exist. */
export function initialValues(fields: ConnectionField[], options: ConnectionInput["options"]): FieldValues {
  const values: FieldValues = {};
  for (const field of fields) {
    const saved = options[field.key];
    values[field.key] = field.kind === "boolean" ? saved === true : saved === undefined ? "" : String(saved);
  }
  return values;
}

export function validate(form: FormState, engine: EngineInfo): FormErrors {
  const errors: FormErrors = {};
  if (!form.name.trim()) errors["name"] = "Give the connection a name.";
  Object.assign(errors, fieldErrors(engine.connectionFields, form.values));
  if (engine.supportsSsh && form.ssh.enabled) {
    for (const [key, message] of Object.entries(fieldErrors(sshFields(String(form.ssh.values["auth"])), form.ssh.values))) errors[`ssh.${key}`] = message;
  }
  return errors;
}

function fieldErrors(fields: ConnectionField[], values: FieldValues): FormErrors {
  const errors: FormErrors = {};
  for (const field of fields) {
    const value = values[field.key];
    if (field.kind === "boolean" || typeof value !== "string") continue;
    const text = value.trim();
    if (!text) {
      if (field.required) errors[field.key] = `${field.label} is required.`;
      continue;
    }
    // A password typed into a connection string would be saved in plain text; it belongs in the keychain.
    if (field.kind === "text" && field.rejectsPassword && /^[a-z][\w+.-]*:\/\/[^@/]*:[^@/]*@/i.test(text)) {
      errors[field.key] = "Remove the password from here and type it in the Password field, so it's kept in the system keychain.";
    }
    if (field.kind === "number") {
      const n = Number(text);
      const inRange = (field.min === undefined || n >= field.min) && (field.max === undefined || n <= field.max);
      if (!Number.isInteger(n) || !inRange) {
        errors[field.key] =
          field.min !== undefined && field.max !== undefined
            ? `${field.label} must be a whole number from ${field.min} to ${field.max}.`
            : `${field.label} must be a whole number.`;
      }
    }
    if (field.kind === "select" && !field.choices.some((c) => c.value === text)) {
      errors[field.key] = `Choose a value for ${field.label}.`;
    }
  }
  return errors;
}

/** The form's fields as connection options. Empty fields are left out so the adapter's defaults apply. */
export function toOptions(form: FormState, engine: EngineInfo): ConnectionInput["options"] {
  const options: ConnectionInput["options"] = {};
  for (const field of engine.connectionFields) {
    const value = form.values[field.key];
    if (field.kind === "boolean") {
      if (value === true) options[field.key] = true;
      continue;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) continue;
    options[field.key] = field.kind === "number" ? Number(text) : text;
  }
  return options;
}

/** The form's SSH settings, when the connection goes through an SSH server. */
export function toSsh(form: FormState, engine: EngineInfo): SshSettings | undefined {
  if (!engine.supportsSsh || !form.ssh.enabled) return undefined;
  const v = form.ssh.values;
  const text = (key: string) => (typeof v[key] === "string" ? (v[key] as string).trim() : "");
  const keyPath = text("keyPath");
  return {
    host: text("host"),
    port: text("port") ? Number(text("port")) : 22,
    username: text("username"),
    ...(v["auth"] === "key" && keyPath ? { privateKeyPath: keyPath } : {}),
  };
}

export function toInput(form: FormState, engine: EngineInfo): ConnectionInput {
  const ssh = toSsh(form, engine);
  return {
    name: form.name.trim(),
    engine: engine.engine,
    options: toOptions(form, engine),
    readOnly: form.readOnly,
    ...(form.color ? { color: form.color } : {}),
    ...(engine.usesPassword && form.savePassword && form.password ? { password: form.password } : {}),
    ...(ssh ? { ssh } : {}),
    ...(ssh && form.ssh.savePassword && form.ssh.password ? { sshPassword: form.ssh.password } : {}),
  };
}

/** Whether the saved SSH password still applies: it's kept, and the login method didn't change (a password isn't a passphrase). */
function keepsSshPassword(form: FormState, existing: ConnectionSummary | undefined, ssh: SshSettings | undefined): boolean {
  return (
    ssh !== undefined &&
    existing?.ssh !== undefined &&
    existing.hasSshPassword &&
    form.ssh.savePassword &&
    (existing.ssh.privateKeyPath === undefined) === (ssh.privateKeyPath === undefined)
  );
}

export function toPatch(form: FormState, engine: EngineInfo, existing: ConnectionSummary): ConnectionPatch {
  const patch: ConnectionPatch = {
    name: form.name.trim(),
    engine: engine.engine,
    options: toOptions(form, engine),
    readOnly: form.readOnly,
    color: form.color,
  };
  if (!engine.usesPassword || !form.savePassword) {
    if (existing.hasPassword) patch.password = null;
  } else if (form.password) {
    patch.password = form.password;
  }
  const ssh = toSsh(form, engine);
  if (ssh) {
    patch.ssh = ssh;
    if (form.ssh.savePassword && form.ssh.password) patch.sshPassword = form.ssh.password;
    else if (existing.hasSshPassword && !keepsSshPassword(form, existing, ssh)) patch.sshPassword = null;
  } else if (existing.ssh) {
    patch.ssh = null;
  }
  return patch;
}

/** What "Test connection" sends: the typed password, else the saved one (via the connection id). */
export function toTestInput(form: FormState, engine: EngineInfo, existing?: ConnectionSummary): ConnectionTestInput {
  const input: ConnectionTestInput = { engine: engine.engine, options: toOptions(form, engine) };
  if (engine.usesPassword) {
    if (form.password) input.password = form.password;
    else if (existing?.hasPassword && form.savePassword) input.connectionId = existing.id;
  }
  const ssh = toSsh(form, engine);
  if (ssh) {
    input.ssh = ssh;
    if (form.ssh.password) input.sshPassword = form.ssh.password;
    else if (existing && keepsSshPassword(form, existing, ssh)) input.connectionId = existing.id;
  }
  return input;
}

/**
 * The password to connect with right after saving, when it isn't being
 * saved: then the user isn't asked for the password they just typed.
 */
export function unsavedPassword(form: FormState, engine: EngineInfo): string | undefined {
  return engine.usesPassword && !form.savePassword && form.password ? form.password : undefined;
}

/** The same for the SSH password or key passphrase. */
export function unsavedSshPassword(form: FormState, engine: EngineInfo): string | undefined {
  return toSsh(form, engine) && !form.ssh.savePassword && form.ssh.password ? form.ssh.password : undefined;
}

/** A one-line description of where a connection points, e.g. "postgres@db.example.com:5432/app". */
export function connectionSubtitle(connection: Pick<ConnectionSummary, "options" | "ssh">, engine?: EngineInfo): string {
  const where = destination(connection, engine);
  return connection.ssh ? `${where} · via ${connection.ssh.host}` : where;
}

function destination(connection: Pick<ConnectionSummary, "options">, engine?: EngineInfo): string {
  const o = connection.options;
  const text = (key: string) => (typeof o[key] === "string" || typeof o[key] === "number" ? String(o[key]) : "");
  const host = text("host");
  // A connection string is used instead of the host fields.
  const url = text("url");
  if (url) return url;
  if (!host) {
    // File databases (SQLite): the file's name first, so a long folder is what gets cut off.
    const field = engine?.connectionFields.find((f) => f.kind === "file");
    const path = field ? text(field.key) : "";
    if (!path) return engine?.displayName ?? "";
    const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return cut < 0 ? path : `${path.slice(cut + 1)} · ${path.slice(0, cut) || path.slice(0, 1)}`;
  }
  const user = text("user");
  const port = text("port");
  const database = text("database");
  return `${user ? `${user}@` : ""}${host}${port ? `:${port}` : ""}${database ? `/${database}` : ""}`;
}

/** "orders" for /data/orders.sqlite: a file's name without its folder or extension. */
export function fileTitle(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  return name.replace(/\.[^.]+$/, "") || name;
}

/**
 * Whether saving `patch` changes how the connection connects, which closes
 * its open session (the main process makes the same check). Renaming and
 * recolouring don't.
 */
export function changesConnection(existing: ConnectionSummary, patch: ConnectionPatch): boolean {
  if (patch.password !== undefined || patch.sshPassword !== undefined) return true;
  if (patch.ssh !== undefined && JSON.stringify(patch.ssh) !== JSON.stringify(existing.ssh ?? null)) return true;
  if (patch.engine !== undefined && patch.engine !== existing.engine) return true;
  if (patch.readOnly !== undefined && patch.readOnly !== existing.readOnly) return true;
  return patch.options !== undefined && JSON.stringify(patch.options) !== JSON.stringify(existing.options);
}

/**
 * The database a connection opens first: its own setting, else the engine's
 * default (the placeholder of its "database" field, e.g. "postgres").
 */
export function defaultDatabase(connection: Pick<ConnectionSummary, "options">, engine?: EngineInfo): string | undefined {
  const set = connection.options["database"];
  if (typeof set === "string" && set.trim()) return set.trim();
  const field = engine?.connectionFields.find((f) => f.key === "database");
  return field && "placeholder" in field && field.placeholder ? field.placeholder : undefined;
}
