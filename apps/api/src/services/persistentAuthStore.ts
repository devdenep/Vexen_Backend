import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/** Single-API-instance storage. Opaque records are encrypted and bound to their type/key.
 * No Discord credential is sent to the renderer or written to project source/.env.
 * Production replicas require a shared transactional adapter, not independent local disks.
 */
export class PersistentAuthStore {
  private readonly key: Buffer;
  private readonly namespace: string;
  constructor(private readonly directory: string, secret: string, namespace: string) {
    if (!secret || !path.isAbsolute(directory)) throw new Error("AUTH_STORAGE_CONFIG_INVALID");
    this.namespace = namespace;
    this.key = Buffer.from(hkdfSync("sha256", secret, namespace, "VEXEN CONTROL auth vault v1", 32));
  }
  private location(kind: string, id: string): { file: string; aad: Buffer } {
    if (!/^[a-z-]{1,40}$/.test(kind) || !id || id.length > 256) throw new Error("AUTH_RECORD_INVALID");
    const key = createHmac("sha256", this.key).update(`${kind}\0${id}`).digest("hex");
    return { file: path.join(this.directory, `${kind}-${key}.json`), aad: Buffer.from(`${this.namespace}\0${kind}\0${id}`) };
  }
  async get<T>(kind: string, id: string): Promise<T | null> {
    const {file, aad} = this.location(kind, id);
    let raw: string;
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2_000_000) throw new Error("AUTH_STORAGE_INVALID");
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("AUTH_STORAGE_READ_FAILED");
    }
    try {
      const record = JSON.parse(raw) as {version: number; iv: string; tag: string; data: string};
      if (record.version !== 1) throw new Error("VERSION");
      const iv = Buffer.from(record.iv, "base64"), tag = Buffer.from(record.tag, "base64");
      if (iv.length !== 12 || tag.length !== 16) throw new Error("ENVELOPE");
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAAD(aad); decipher.setAuthTag(tag);
      const clear = Buffer.concat([decipher.update(Buffer.from(record.data, "base64")), decipher.final()]);
      return JSON.parse(clear.toString("utf8")) as T;
    } catch { throw new Error("AUTH_STORAGE_UNREADABLE_RECONNECT_REQUIRED"); }
  }
  async put<T>(kind: string, id: string, value: T): Promise<void> {
    const {file, aad} = this.location(kind, id);
    await mkdir(this.directory, {recursive: true, mode: 0o700});
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("AUTH_STORAGE_DIRECTORY_INVALID");
    const clear = Buffer.from(JSON.stringify(value));
    if (clear.length > 1_500_000) throw new Error("AUTH_RECORD_TOO_LARGE");
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(aad);
    const data = Buffer.concat([cipher.update(clear), cipher.final()]);
    const record = JSON.stringify({version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64")});
    const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    await writeFile(temporary, record, {flag: "wx", mode: 0o600});
    // Atomic credential rotation: a failed replacement must never truncate the old refresh token.
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, file); return; }
      catch (error) {
        if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new Error("AUTH_STORAGE_WRITE_FAILED");
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
  }
}
