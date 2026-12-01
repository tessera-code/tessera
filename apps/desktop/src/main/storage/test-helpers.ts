import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cipher } from "./secret-store";

/** A throwaway folder per test. */
export async function tempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "tessera-test-"));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Stand-in for safeStorage: reversible, and never leaves the plain text visible. */
export function fakeCipher(options: { available?: boolean; reEncrypt?: boolean } = {}): Cipher & { encryptCalls: number } {
  const cipher = {
    encryptCalls: 0,
    isAvailable: async () => options.available ?? true,
    async encrypt(plainText: string) {
      cipher.encryptCalls++;
      return Buffer.from([...Buffer.from(plainText, "utf8")].map((b) => b ^ 0x5a));
    },
    async decrypt(data: Buffer) {
      return {
        value: Buffer.from([...data].map((b) => b ^ 0x5a)).toString("utf8"),
        reEncrypt: options.reEncrypt ?? false,
      };
    },
  };
  return cipher;
}
