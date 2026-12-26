import { randomBytes } from "node:crypto";
import { environment } from "../config/environment.js";
import { authStorage } from "./authStorage.js";
export type DiscordDiscoveryGuild = {id: string; name: string; icon: string | null; owner: boolean; permissions: string};
export type DiscoveryTheme = "dark" | "light" | "nebula" | "crimson";
type Pending = {userId: string; sessionHash: string; sessionKind?: "portal" | "control"; theme?: DiscoveryTheme; expiresAt: number};
type Grant = {revision: string; accessToken: string; refreshToken: string | null; expiresAt: number; scope: string; revoked: boolean; updatedAt: number};
type Cache = {revision: string; checkedAt: number; guilds: DiscordDiscoveryGuild[]};
const pending = new Map<string, Pending>();
const cache = new Map<string, Cache>();
const flights = new Map<string, Promise<DiscordDiscoveryGuild[] | null>>();
const refreshFlights = new Map<string, Promise<Grant>>();
const backoff = new Map<string, number>();
const mutations = new Map<string, Promise<unknown>>();
async function mutateGrant<T>(userId: string, action: () => Promise<T>): Promise<T> {
  const before = mutations.get(userId) ?? Promise.resolve();
  const next = before.catch(() => undefined).then(action);
  mutations.set(userId, next);
  try { return await next; } finally { if (mutations.get(userId) === next) mutations.delete(userId); }
}
const CACHE_TTL = 60_000;
export class GuildDiscoveryError extends Error {
  constructor(public readonly code: string, message: string, public readonly statusCode = 409, public readonly retryAfterSeconds = 0) { super(message); this.name = "GuildDiscoveryError"; }
}
function reconnect() { return new GuildDiscoveryError("DISCORD_RECONNECT_REQUIRED", "Vuelve a autorizar tu cuenta de Discord para actualizar los servidores."); }
function cleanup(): void { for (const [key, p] of pending) if (p.expiresAt <= Date.now()) pending.delete(key); for (const [key, c] of cache) if (Date.now() - c.checkedAt > 5 * CACHE_TTL) cache.delete(key); for (const [key, until] of backoff) if (until <= Date.now()) backoff.delete(key); }
export function normalizeDiscoveryTheme(value: unknown): DiscoveryTheme { return value === "light" || value === "dark" || value === "crimson" ? value : "nebula"; }
export function mayManageDiscordGuild(g: Pick<DiscordDiscoveryGuild, "owner" | "permissions">): boolean { if (g.owner === true) return true; try { return Boolean(BigInt(g.permissions) & (8n | 32n)); } catch { return false; } }
async function readGrant(userId: string): Promise<Grant | null> {
  try { return await authStorage().get<Grant>("discord-grant", userId); }
  catch (e) { if (e instanceof Error && e.message.includes("UNREADABLE")) throw reconnect(); throw e; }
}
export async function discoveryStatus(userId: string) {
  cleanup();
  try {
    const grant = await readGrant(userId);
    const connected = Boolean(grant && !grant.revoked && (grant.expiresAt > Date.now() || grant.refreshToken));
    return {connected, needsReconnect: !connected, automatic: connected, checkedAt: cache.get(userId)?.checkedAt ?? null, retryAfterSeconds: Math.max(0, Math.ceil(((backoff.get(userId) ?? 0) - Date.now()) / 1000))};
  } catch (e) { if (e instanceof GuildDiscoveryError) return {connected: false, needsReconnect: true, automatic: false, checkedAt: null, retryAfterSeconds: 0}; throw e; }
}
export function beginGuildDiscovery(userId: string, sessionHash: string, sessionKind: "portal" | "control" = "control", theme?: unknown) {
  cleanup(); if (pending.size >= 1000) throw new GuildDiscoveryError("DISCORD_CONNECT_BUSY", "Hay demasiadas solicitudes de conexión. Inténtalo más tarde.", 429);
  const state = randomBytes(32).toString("base64url");
  pending.set(state, {userId, sessionHash, sessionKind, theme: normalizeDiscoveryTheme(theme), expiresAt: Date.now() + 10 * 60_000});
  const u = new URL("https://discord.com/oauth2/authorize");
  // Consent is requested by Discord only when needed; never force it on every visit.
  u.search = new URLSearchParams({client_id: environment.discordClientId, redirect_uri: environment.discordRedirectUri, response_type: "code", scope: "identify guilds", state}).toString();
  return {authorizationUrl: u.href};
}
export function takeGuildDiscovery(state: string | undefined): Pending | null { cleanup(); if (!state) return null; const p = pending.get(state) ?? null; pending.delete(state); return p; }
export async function storeGuildGrant(userId: string, token: {access_token: string; scope: string; expires_in: number; refresh_token?: string; token_type?: string}): Promise<void> {
  if (!/^\d{16,20}$/.test(userId) || !token.scope?.split(/\s+/).includes("guilds") || typeof token.access_token !== "string" || !token.access_token || !Number.isFinite(token.expires_in) || token.expires_in <= 0 || (token.token_type && token.token_type.toLowerCase() !== "bearer")) throw reconnect();
  const grant: Grant = {revision: randomBytes(16).toString("hex"), accessToken: token.access_token, refreshToken: token.refresh_token || null, expiresAt: Date.now() + token.expires_in * 1000, scope: token.scope, revoked: false, updatedAt: Date.now()};
  await mutateGrant(userId, () => authStorage().put("discord-grant", userId, grant));
  cache.delete(userId); backoff.delete(userId);
  // Synchronization is done on opening the list. A transient Discord outage cannot undo login.
}
async function invalidate(userId: string, grant: Grant): Promise<void> {
  await mutateGrant(userId, async () => {
    const current = await readGrant(userId);
    if (current?.revision === grant.revision) await authStorage().put("discord-grant", userId, {...grant, revision: randomBytes(16).toString("hex"), accessToken: "", refreshToken: null, revoked: true});
  });
  cache.delete(userId);
}
async function rateLimit(userId: string, response: Response): Promise<never> {
  let seconds = Number(response.headers?.get("retry-after"));
  if (!Number.isFinite(seconds) || seconds <= 0) { try { const body = await response.json() as {retry_after?: number}; seconds = Number(body.retry_after); } catch { seconds = 60; } }
  seconds = Math.min(3600, Math.max(1, Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60));
  backoff.set(userId, Date.now() + seconds * 1000);
  throw new GuildDiscoveryError("DISCORD_RATE_LIMITED", "Discord ha limitado las consultas. La actualización se retomará automáticamente.", 429, seconds);
}
function checkBackoff(userId: string) { const remaining = Math.ceil(((backoff.get(userId) ?? 0) - Date.now()) / 1000); if (remaining > 0) throw new GuildDiscoveryError("DISCORD_RATE_LIMITED", "Espera antes de volver a consultar Discord.", 429, remaining); }
async function refreshGrant(userId: string, grant: Grant): Promise<Grant> {
  const flight = refreshFlights.get(userId); if (flight) return flight;
  const run = (async () => {
    checkBackoff(userId);
    if (!grant.refreshToken) { await invalidate(userId, grant); throw reconnect(); }
    const response = await fetch("https://discord.com/api/v10/oauth2/token", {method: "POST", headers: {"Content-Type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({client_id: environment.discordClientId, client_secret: environment.discordClientSecret, grant_type: "refresh_token", refresh_token: grant.refreshToken}), signal: AbortSignal.timeout(10_000)});
    if (response.status === 429) return rateLimit(userId, response);
    if (!response.ok) {
      if (response.status === 400 || response.status === 401 || response.status === 403) { await invalidate(userId, grant); throw reconnect(); }
      throw new GuildDiscoveryError("DISCORD_TEMPORARILY_UNAVAILABLE", "Discord no respondió. Tu conexión se conserva; vuelve a intentarlo.", 503);
    }
    const token = await response.json() as {access_token?: string; refresh_token?: string; scope?: string; expires_in?: number; token_type?: string};
    if (!token.access_token || typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 0 || !(token.scope ?? grant.scope).split(/\s+/).includes("guilds") || (token.token_type && token.token_type.toLowerCase() !== "bearer")) { await invalidate(userId, grant); throw reconnect(); }
    // A late refresh must not replace a newer login / grant or revive a disconnected account.
    return mutateGrant(userId, async () => {
      const current = await readGrant(userId);
      if (current?.revision !== grant.revision || current.revoked) throw new GuildDiscoveryError("DISCORD_CONNECTION_CHANGED", "La conexión de Discord cambió. Actualiza de nuevo.");
      const updated: Grant = {...grant, revision: randomBytes(16).toString("hex"), accessToken: token.access_token!, refreshToken: token.refresh_token || grant.refreshToken, scope: token.scope ?? grant.scope, expiresAt: Date.now() + token.expires_in! * 1000, updatedAt: Date.now()};
      await authStorage().put("discord-grant", userId, updated);
      cache.delete(userId); return updated;
    });
  })();
  refreshFlights.set(userId, run);
  try { return await run; } finally { if (refreshFlights.get(userId) === run) refreshFlights.delete(userId); }
}
export async function discoverGuilds(userId: string, force = false): Promise<DiscordDiscoveryGuild[] | null> {
  cleanup();
  const flight = flights.get(userId); if (flight) return flight;
  const run = (async () => {
    let grant = await readGrant(userId);
    if (!grant) return null;
    if (grant.revoked) throw reconnect();
    checkBackoff(userId);
    if (grant.expiresAt - Date.now() < 60_000) grant = await refreshGrant(userId, grant);
    const cached = cache.get(userId);
    if (!force && cached?.revision === grant.revision && Date.now() - cached.checkedAt < CACHE_TTL) return cached.guilds;
    const result: DiscordDiscoveryGuild[] = [];
    let after = "", refreshedAfter401 = false;
    for (let page = 0; page < 20; page++) {
      const params = new URLSearchParams({limit: "200"}); if (after) params.set("after", after);
      let response = await fetch(`https://discord.com/api/v10/users/@me/guilds?${params}`, {headers: {Authorization: `Bearer ${grant.accessToken}`}, signal: AbortSignal.timeout(10_000)});
      if (response.status === 401 && !refreshedAfter401) {
        grant = await refreshGrant(userId, grant); refreshedAfter401 = true;
        response = await fetch(`https://discord.com/api/v10/users/@me/guilds?${params}`, {headers: {Authorization: `Bearer ${grant.accessToken}`}, signal: AbortSignal.timeout(10_000)});
      }
      if (response.status === 429) return rateLimit(userId, response);
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) { await invalidate(userId, grant); throw reconnect(); }
        throw new GuildDiscoveryError("DISCORD_TEMPORARILY_UNAVAILABLE", "No se pudo actualizar Discord. Reintentaremos sin pedir otra autorización.", 503);
      }
      const raw: unknown = await response.json();
      if (!Array.isArray(raw)) throw new GuildDiscoveryError("DISCORD_INVALID_RESPONSE", "Discord devolvió una respuesta incompleta.", 502);
      const rows = raw.filter((g): g is DiscordDiscoveryGuild => g && typeof g.id === "string" && /^\d{16,20}$/.test(g.id) && typeof g.name === "string" && typeof g.permissions === "string");
      if (rows.length !== raw.length) throw new GuildDiscoveryError("DISCORD_INVALID_RESPONSE", "Discord devolvió una respuesta incompleta.", 502);
      result.push(...rows.map(g => ({id: g.id, name: g.name, icon: typeof g.icon === "string" ? g.icon : null, owner: g.owner === true, permissions: g.permissions})));
      if (raw.length < 200) break;
      const next = rows.at(-1)?.id; if (!next || next === after || page === 19) throw new GuildDiscoveryError("DISCORD_LIST_INCOMPLETE", "No se pudo completar la lista de servidores.", 502);
      after = next;
    }
    if ((await readGrant(userId))?.revision !== grant.revision) throw new GuildDiscoveryError("DISCORD_CONNECTION_CHANGED", "Tu conexión cambió. Actualiza de nuevo.");
    const guilds = [...new Map(result.map(g => [g.id, g])).values()];
    cache.set(userId, {revision: grant.revision, checkedAt: Date.now(), guilds});
    return guilds;
  })();
  flights.set(userId, run);
  try { return await run; } finally { if (flights.get(userId) === run) flights.delete(userId); }
}
