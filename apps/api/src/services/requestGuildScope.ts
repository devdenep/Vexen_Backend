import { AsyncLocalStorage } from "node:async_hooks";
/** Per-request scope only. Never fall back to MAIN_GUILD_ID for a customer action. */
export type RequestGuildScope = {
    guildId: string | null;
    userId: string | null;
};
export const requestGuildScope = new AsyncLocalStorage<RequestGuildScope>();
export function getRequestGuildId(): string {
    const guildId = requestGuildScope.getStore()?.guildId;
    if (!guildId)
        throw Object.assign(new Error("Se requiere una sesión de servidor."), {
            statusCode: 401, code: "GUILD_SESSION_REQUIRED"
        });
    return guildId;
}
export function assertRequestedGuild(value: unknown, guildId: string): boolean {
    return value === undefined || value === null || value === "" || value === guildId;
}
