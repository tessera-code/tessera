import { TesseraError } from "@tessera/core";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { fileStamp, readFileIfExists, writeFileAtomic } from "./files";

export const SECRETS_FILE = "secrets.json";

/** Encrypts secrets with a key held by the OS. In the app this is Electron's `safeStorage`. */
export interface Cipher {
  isAvailable(): Promise<boolean>;
  encrypt(plainText: string): Promise<Buffer>;
  /** `reEncrypt` is true when the OS rotated its key and the value should be stored again. */
  decrypt(data: Buffer): Promise<{ value: string; reEncrypt: boolean }>;
}

/** Thrown when a password is given but the OS offers no secure storage. */
export class SecretStorageUnavailableError extends TesseraError {
  constructor() {
    super(
      "secrets-unavailable",
      "Passwords can't be saved on this computer because no secure system keychain is available. " +
        "Leave the password empty; Tessera will ask for it when connecting.",
    );
    this.name = "SecretStorageUnavailableError";
  }
}

const secretsFileSchema = z.object({
  version: z.literal(1),
  /** Reference -> base64 of the OS-encrypted bytes. Never plain text. */
  entries: z.record(z.string(), z.string()),
});

export interface SecretStoreOptions {
  dir: string;
  cipher: Cipher;
  now?: () => Date;
}

/**
 * Stores passwords encrypted by the OS keychain in `secrets.json`, separate
 * from the settings so the settings file never holds a secret. A damaged
 * file is set aside; the passwords in it are lost and have to be re-entered.
 */
export class SecretStore {
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private readonly cipher: Cipher,
    private entries: Record<string, string>,
    readonly available: boolean,
    readonly warning: string | undefined,
  ) {}

  static async open({ dir, cipher, now = () => new Date() }: SecretStoreOptions): Promise<SecretStore> {
    const path = join(dir, SECRETS_FILE);
    const available = await cipher.isAvailable();
    const text = await readFileIfExists(path);
    if (text === undefined) return new SecretStore(path, cipher, {}, available, undefined);

    let parsed;
    try {
      parsed = secretsFileSchema.safeParse(JSON.parse(text));
    } catch {
      parsed = undefined;
    }
    if (!parsed?.success) {
      const damaged = `secrets.damaged-${fileStamp(now())}.json`;
      await rename(path, join(dir, damaged));
      return new SecretStore(
        path,
        cipher,
        {},
        available,
        "Saved passwords could not be read and have been set aside. Enter them again in each connection's settings.",
      );
    }
    return new SecretStore(path, cipher, parsed.data.entries, available, undefined);
  }

  has(ref: string): boolean {
    return Object.hasOwn(this.entries, ref);
  }

  async get(ref: string): Promise<string | undefined> {
    const stored = this.entries[ref];
    if (stored === undefined || !this.available) return undefined;
    const { value, reEncrypt } = await this.cipher.decrypt(Buffer.from(stored, "base64"));
    if (reEncrypt) await this.set(ref, value);
    return value;
  }

  set(ref: string, value: string): Promise<void> {
    return this.change(async (entries) => {
      if (!this.available) throw new SecretStorageUnavailableError();
      entries[ref] = (await this.cipher.encrypt(value)).toString("base64");
    });
  }

  delete(ref: string): Promise<void> {
    return this.change(async (entries) => {
      delete entries[ref];
    });
  }

  /** Removes secrets no connection refers to any more, e.g. after a crash mid-delete. */
  prune(keep: ReadonlySet<string>): Promise<void> {
    return this.change(async (entries) => {
      for (const ref of Object.keys(entries)) if (!keep.has(ref)) delete entries[ref];
    });
  }

  private change(apply: (entries: Record<string, string>) => Promise<void>): Promise<void> {
    const run = async (): Promise<void> => {
      const next = { ...this.entries };
      await apply(next);
      if (sameKeysAndValues(next, this.entries)) return;
      await writeFileAtomic(this.path, `${JSON.stringify({ version: 1, entries: next }, null, 2)}\n`);
      this.entries = next;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function sameKeysAndValues(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => b[k] === a[k]);
}
