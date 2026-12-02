// Contact PII encryption (spec §21, §26): AES-256-GCM, key from env, never logged.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export class Vault {
  private key: Buffer;
  constructor(keyMaterial: string) {
    if (!keyMaterial) throw new Error("ENCRYPTION_KEY is required");
    this.key = createHash("sha256").update(keyMaterial).digest(); // 32 bytes
  }
  seal(data: object): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(data), "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  }
  /** Raw bytes (backups). Same format: iv(12) | tag(16) | ciphertext. */
  sealBytes(data: Uint8Array): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  }
  openBytes(blob: Uint8Array): Buffer {
    const b = Buffer.from(blob);
    const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]);
  }
  open<T>(blob: Uint8Array): T {
    const b = Buffer.from(blob);
    const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
  }
}

export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
