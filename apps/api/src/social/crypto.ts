import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { socialRuntime } from "./config.js";

function key(): Buffer {
  if (socialRuntime.tokenEncryptionKey.length < 32) {
    throw Object.assign(new Error("SOCIAL_TOKEN_ENCRYPTION_KEY debe tener al menos 32 caracteres."), { statusCode: 503, code: "SOCIAL_ENCRYPTION_NOT_CONFIGURED" });
  }
  return createHash("sha256").update(socialRuntime.tokenEncryptionKey, "utf8").digest();
}

export function encryptSocialSecret(value: string): string {
  if (!value) return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptSocialSecret(value: string | null | undefined): string {
  if (!value) return "";
  const [version, ivRaw, tagRaw, dataRaw] = value.split(":");
  if (version !== "v1" || !ivRaw || !tagRaw || !dataRaw) throw new Error("Token social cifrado inválido.");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(ivRaw, "base64url"));
  decipher.setAuthTag(Buffer.from(tagRaw, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataRaw, "base64url")), decipher.final()]).toString("utf8");
}
