import { join } from "node:path";
import { rm } from "node:fs/promises";
import { TesseraError } from "@tessera/core";
import { findLicenceKey, LicenceError, TRUSTED_KEYS, verifyLicence, type TrustedKey } from "@tessera/licensing";
import type { LicenceStatus } from "../../shared/ipc";
import { readFileIfExists, writeFileAtomic } from "../storage/files";

export const LICENCE_FILE = "licence.txt";

export interface LicenceServiceOptions {
  /** The user's data folder. */
  dir: string;
  /** The keys licences must be signed with; the built-in ones unless a test gives others. */
  keys?: readonly TrustedKey[];
}

/**
 * The licence the user entered, kept as text in licence.txt in the data folder and checked
 * offline against the built-in public keys (see @tessera/licensing). A licence never expires.
 * A saved licence that no longer verifies, e.g. edited by hand, shows as invalid and unlocks
 * nothing.
 */
export class LicenceService {
  private constructor(
    private readonly path: string,
    private readonly keys: readonly TrustedKey[],
    private current: LicenceStatus,
  ) {}

  static async open({ dir, keys = TRUSTED_KEYS }: LicenceServiceOptions): Promise<LicenceService> {
    const path = join(dir, LICENCE_FILE);
    const text = await readFileIfExists(path);
    return new LicenceService(path, keys, text === undefined ? { state: "none" } : check(text, keys).status);
  }

  status(): LicenceStatus {
    return this.current;
  }

  /** Whether paid features are unlocked. */
  isLicensed(): boolean {
    return this.current.state === "valid";
  }

  /** Checks a pasted licence key and, if it's valid, saves it. Throws `invalid-input` saying what's wrong. */
  async install(text: string): Promise<LicenceStatus> {
    const { status, key } = check(text, this.keys);
    if (status.state === "invalid") throw new TesseraError("invalid-input", status.message);
    if (key) await writeFileAtomic(this.path, `${key}\n`);
    this.current = status;
    return status;
  }

  /** Forgets the licence, e.g. to move it to another computer. */
  async remove(): Promise<LicenceStatus> {
    await rm(this.path, { force: true });
    this.current = { state: "none" };
    return this.current;
  }
}

/** The licence's status, and for a valid one the bare key to save (without the text around it). */
function check(text: string, keys: readonly TrustedKey[]): { status: LicenceStatus; key?: string } {
  try {
    const licence = verifyLicence(text, keys);
    const key = findLicenceKey(text);
    return {
      status: { state: "valid", id: licence.id, email: licence.email, ...(licence.name ? { name: licence.name } : {}), issuedAt: licence.issuedAt },
      key,
    };
  } catch (err) {
    if (err instanceof LicenceError) return { status: { state: "invalid", message: err.message } };
    throw err;
  }
}
