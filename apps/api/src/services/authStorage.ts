import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { environment } from "../config/environment.js";
import { PersistentAuthStore } from "./persistentAuthStore.js";
let instance: PersistentAuthStore | undefined;
/** No directory or file is created until an authenticated login stores a record. */
export function authStorage(): PersistentAuthStore {
  if (!instance) {
    const namespace = [environment.discordClientId, environment.nodeEnv, environment.discordRedirectUri].join("|");
    const key = createHash("sha256").update(namespace).digest("hex").slice(0, 24);
    const directory = process.env.VEXEN_AUTH_STORAGE_DIR?.trim() || path.join(homedir(), ".vexen-control", "api-auth", key);
    instance = new PersistentAuthStore(path.resolve(directory), environment.sessionSecret, namespace);
  }
  return instance;
}
