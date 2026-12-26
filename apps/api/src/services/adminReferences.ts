export type AdminReferenceState = {
    guild: {
        id: string;
    };
    channels: Array<{
        id: string;
        type: number;
    }>;
    roles: Array<{
        id: string;
    }>;
};
export function validateAdminReferences(action: string, payload: Record<string, unknown>, guildId: string, state: AdminReferenceState): string | null {
    if (state.guild.id !== guildId)
        return "GUILD_SCOPE_MISMATCH";
    if (payload.guildId !== undefined && payload.guildId !== guildId)
        return "GUILD_SCOPE_MISMATCH";
    const channels = new Map(state.channels.map(c => [String(c.id), c])), roles = new Set(state.roles.map(r => String(r.id)));
    const channel = (id: unknown, category = false) => id === null || id === undefined || id === "" || typeof id === "string" && channels.has(id) && (!category || channels.get(id)?.type === 4);
    const overwrite = (items: unknown) => { if (items === undefined)
        return true; if (!Array.isArray(items) || items.length > 100)
        return false; const seen = new Set<string>(); return items.every(o => { if (!o || typeof o !== "object")
        return false; const id = String(o.id ?? ""), type = Number(o.type), key = `${type}:${id}`; if (!/^[1-9]\d{16,19}$/.test(id) || ![0, 1].includes(type) || seen.has(key) || (type === 0 && !roles.has(id)))
        return false; seen.add(key); try {
        const a = BigInt(String(o.allow)), d = BigInt(String(o.deny));
        return a >= 0n && d >= 0n && a < (1n << 64n) && d < (1n << 64n) && (a & d) === 0n;
    }
    catch {
        return false;
    } }); };
    const creation = (p: Record<string, unknown>) => channel(p.parentId, true) && channel(p.copyPermissionsFrom) && overwrite(p.permissionOverwrites);
    if (action.startsWith("create_category_and_")) {
        if (!payload.category || typeof payload.category !== "object" || !creation(payload.category as Record<string, unknown>))
            return "INVALID_CATEGORY_REFERENCE";
        if (action === "create_category_and_channel" && (!payload.channel || typeof payload.channel !== "object" || !creation(payload.channel as Record<string, unknown>)))
            return "INVALID_CHANNEL_REFERENCE";
    }
    if ((action === "create_channel" || action === "create_category") && !creation(payload))
        return "INVALID_CREATION_REFERENCE";
    if (["update_channels", "delete_channels", "create_category_and_move_channels"].includes(action)) {
        if (!Array.isArray(payload.channelIds) || !payload.channelIds.length || payload.channelIds.length > 200 || payload.channelIds.some(id => typeof id !== "string" || !channels.has(id)))
            return "CHANNEL_NOT_IN_GUILD";
        const changes = payload.changes as Record<string, unknown> | undefined;
        if (changes && !channel(changes.parentId, true))
            return "CATEGORY_NOT_IN_GUILD";
    }
    if (action === "set_channel_overwrites" && (!payload.channelId || !channel(payload.channelId) || !overwrite(payload.overwrites)))
        return "INVALID_CHANNEL_PERMISSIONS";
    if (["update_roles", "delete_roles"].includes(action) && (!Array.isArray(payload.roleIds) || !payload.roleIds.length || payload.roleIds.some(id => typeof id !== "string" || !roles.has(id))))
        return "ROLE_NOT_IN_GUILD";
    if (action === "update_guild" && ["afkChannelId", "systemChannelId", "rulesChannelId", "publicUpdatesChannelId", "safetyAlertsChannelId"].some(key => !channel(payload[key])))
        return "CHANNEL_NOT_IN_GUILD";
    return null;
}
