import { randomBytes } from "node:crypto";
import { getDatabasePool, getDatabaseSchema } from "@vexmod/database";
import { authStorage } from "./authStorage.js";
import { bearerSessionToken, hashSessionToken, isPortalToken, PORTAL_TOKEN_PREFIX } from "./sessionTokens.js";
export type AccountIdentity = {id: string; username: string; displayName: string; avatarUrl: string | null};
export type AccountSession = {userId: string; username: string; displayName: string; avatarUrl: string | null; guildId: string | null; kind: "portal" | "control"; sessionHash: string};
type PortalRecord = {identity: AccountIdentity; createdAt: number; expiresAt: number; revoked: boolean};
const PORTAL_SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
function schema() { return `"${getDatabaseSchema().replaceAll('"', '""')}"`; }
export async function createPortalSession(identity: AccountIdentity): Promise<string> {
  const token = PORTAL_TOKEN_PREFIX + randomBytes(48).toString("base64url");
  const record: PortalRecord = {identity, createdAt: Date.now(), expiresAt: Date.now() + PORTAL_SESSION_TTL, revoked: false};
  await authStorage().put("portal-session", hashSessionToken(token), record);
  return token;
}
export async function findAccountByHash(sessionHash: string, kind: "portal" | "control"): Promise<AccountSession | null> {
  if (!/^[a-f0-9]{64}$/.test(sessionHash)) return null;
  if (kind === "portal") {
    const record = await authStorage().get<PortalRecord>("portal-session", sessionHash);
    if (!record || record.revoked || record.expiresAt <= Date.now() || !/^\d{16,20}$/.test(record.identity.id)) return null;
    return {userId: record.identity.id, username: record.identity.username, displayName: record.identity.displayName, avatarUrl: record.identity.avatarUrl, guildId: null, kind, sessionHash};
  }
  const result = await getDatabasePool().query<{guild_id:string; user_id:string; username:string; display_name:string; avatar_url:string|null}>(
    `SELECT guild_id::TEXT,user_id::TEXT,username,display_name,avatar_url FROM ${schema()}.staff_sessions WHERE session_token_hash=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>NOW()) LIMIT 1`, [sessionHash]);
  const row = result.rows[0];
  return row ? {userId: row.user_id, username: row.username, displayName: row.display_name, avatarUrl: row.avatar_url, guildId: row.guild_id, kind, sessionHash} : null;
}
export async function authenticateAccountSession(authorization: string | undefined): Promise<AccountSession | null> {
  const token = bearerSessionToken(authorization);
  if (!token) return null;
  return findAccountByHash(hashSessionToken(token), isPortalToken(token) ? "portal" : "control");
}
export async function revokeAccountSession(authorization: string | undefined): Promise<boolean> {
  const token = bearerSessionToken(authorization);
  if (!token) return false;
  const hash = hashSessionToken(token);
  if (isPortalToken(token)) {
    const record = await authStorage().get<PortalRecord>("portal-session", hash);
    if (!record || record.revoked) return false;
    await authStorage().put("portal-session", hash, {...record, revoked: true});
    return true;
  }
  const r = await getDatabasePool().query(`UPDATE ${schema()}.staff_sessions SET revoked_at=NOW() WHERE session_token_hash=$1 AND revoked_at IS NULL`, [hash]);
  return (r.rowCount ?? 0) > 0;
}
