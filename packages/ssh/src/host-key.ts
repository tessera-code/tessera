import { createHash } from "node:crypto";
import type { HostKeyInfo } from "@tessera/core";

/** A host key as the SSH server sent it, with what's shown to the user. */
export interface HostKey extends HostKeyInfo {
  /** The key itself (the SSH wire format, base64), for remembering it exactly. */
  key: string;
}

/**
 * Describes the raw host key `blob` that `host:port` offered: its algorithm
 * (the blob starts with it as a length-prefixed string) and its fingerprint
 * as OpenSSH prints it, so the user can compare it with `ssh-keygen -lf`.
 */
export function hostKeyOf(host: string, port: number, blob: Buffer): HostKey {
  const length = blob.length >= 4 ? blob.readUInt32BE(0) : 0;
  const type = length > 0 && length <= 64 && blob.length >= 4 + length ? blob.subarray(4, 4 + length).toString("latin1") : "unknown";
  return { host, port, type, fingerprint: fingerprintOf(blob), key: blob.toString("base64") };
}

/** SHA256:<base64 without padding>, as `ssh-keygen -l` shows it. */
export function fingerprintOf(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}
