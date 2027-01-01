/**
 * Proxy passwords are encrypted with the OS key (Windows DPAPI via Electron safeStorage).
 * Fail closed: when encryption is unavailable we refuse to store a password instead of writing it plain.
 */
import { StudioError } from "../../../src/studio/api";

export interface Vault {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(blob: Uint8Array): string;
}

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(blob: Buffer): string;
}

export function safeStorageVault(ss: SafeStorageLike): Vault {
  const available = () => {
    try {
      return ss.isEncryptionAvailable();
    } catch {
      return false;
    }
  };
  return {
    available,
    encrypt(plain) {
      if (!available()) throw new StudioError(process.platform === "darwin"
        ? "Máy này chưa bật mã hoá nên em không lưu mật khẩu proxy"
        : "Máy này chưa bật mã hoá của Windows nên em không lưu mật khẩu proxy", "vault");
      return ss.encryptString(plain);
    },
    decrypt(blob) {
      if (!available()) throw new StudioError("Không giải mã được mật khẩu proxy trên máy này", "vault");
      return ss.decryptString(Buffer.from(blob));
    },
  };
}
