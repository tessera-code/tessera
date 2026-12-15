// Makes a new licence signing key pair. Run it on your own computer: `pnpm --filter @tessera/licence-service keygen`.
//
// - The PUBLIC key goes into packages/licensing/src/keys.ts (TRUSTED_KEYS), in a pull request.
// - The PRIVATE key goes ONLY into the licence service's secret store (the LICENCE_PRIVATE_KEY
//   setting). Never commit it, never paste it into an issue or chat, and don't keep it in a file
//   inside this repository. Anyone who has it can make licence keys.
import { generateKeyPairSync } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keyId = `k${new Date().toISOString().slice(0, 7)}`;
const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString().trim();

console.log(`Key id (LICENCE_KEY_ID): ${keyId}\n`);
console.log("Add to TRUSTED_KEYS in packages/licensing/src/keys.ts:");
console.log(`  { id: "${keyId}", publicKey: "${publicKey.export({ format: "jwk" }).x}" },\n`);
console.log("Private key, for the LICENCE_PRIVATE_KEY secret only (one line, \\n for line breaks):");
console.log(pem.replace(/\n/g, "\\n"));
