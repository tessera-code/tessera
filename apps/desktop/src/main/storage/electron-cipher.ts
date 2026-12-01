import { safeStorage } from "electron";
import type { Cipher } from "./secret-store";

/**
 * Electron's `safeStorage`: Keychain on macOS, DPAPI on Windows, and the
 * Secret Service (GNOME Keyring / KWallet) on Linux.
 */
export const electronCipher: Cipher = {
  async isAvailable() {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
    // Without a keyring, Linux falls back to a hard-coded key, which is no
    // better than plain text. Treat that as "not available".
    if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") return false;
    return true;
  },
  encrypt: (plainText) => safeStorage.encryptStringAsync(plainText),
  async decrypt(data) {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(data);
    return { value: result, reEncrypt: shouldReEncrypt };
  },
};
