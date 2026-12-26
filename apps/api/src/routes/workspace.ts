import type { FastifyInstance } from "fastify";
import { addAuditLog, getDatabasePool, getDatabaseSchema, getGuildLicenseState } from "@vexmod/database";
import { environment } from "../config/environment.js";
import { authenticateControlSession } from "../services/controlSession.js";
import { getGuildBotPresence } from "../services/botStatus.js";
import { canManageGuild } from "../services/guildContext.js";
function schema(): string { return `"${getDatabaseSchema().replaceAll('"', '""')}"`; }
function safeUrl(value: string): string | null {
    try {
        const url = new URL(value);
        return url.protocol === "https:" ? url.toString() : null;
    }
    catch {
        return null;
    }
}
export function getProductLinks() {
    return { purchase: safeUrl(environment.purchaseUrl), control: safeUrl(environment.controlUrl),
        support: safeUrl(environment.supportUrl), guide: safeUrl(environment.guideUrl),
        info: safeUrl(environment.infoUrl), privacy: safeUrl(environment.privacyUrl),
        terms: safeUrl(environment.termsUrl), botInvite: safeUrl(environment.botInviteUrl) };
}
export async function workspaceRoutes(app: FastifyInstance): Promise<void> {
    app.get("/api/control/workspace", async (req, reply) => {
        const c = await authenticateControlSession(req.headers.authorization);
        if (!c)
            return reply.code(401).send({ success: false, error: "UNAUTHORIZED" });
        const db = getDatabasePool(), s = schema();
        const [profile, preference, admin] = await Promise.all([
            db.query(`SELECT name, icon_url, owner_id::TEXT, updated_at FROM ${s}.guild_profiles WHERE guild_id=$1`, [c.guildId]),
            db.query(`SELECT notification_preferences->'_onboarding' AS onboarding FROM ${s}.control_preferences WHERE guild_id=$1 AND user_id=$2`, [c.guildId, c.userId]),
            db.query(`SELECT state, updated_at FROM ${s}.guild_admin_state WHERE guild_id=$1`, [c.guildId])
        ]);
        const bot = getGuildBotPresence(c.guildId);
        const member = bot.botUserId ? await db.query<{
            role_ids: string[];
        }>(`SELECT role_ids::TEXT[] FROM ${s}.guild_members WHERE guild_id=$1 AND user_id=$2`, [c.guildId, bot.botUserId]) : null;
        const roles = (admin.rows[0]?.state?.roles ?? []) as Array<{
            id: string;
            position: number;
            permissions: string;
        }>;
        const botRoles = roles.filter(r => r.id === c.guildId || member?.rows[0]?.role_ids.includes(r.id));
        let bits = 0n;
        for (const role of botRoles) {
            try {
                bits |= BigInt(role.permissions);
            }
            catch { }
        }
        const has = (bit: bigint) => Boolean(bits & 8n) || Boolean(bits & bit);
        return { success: true, data: { guildId: c.guildId, name: profile.rows[0]?.name ?? c.guildId,
                iconUrl: profile.rows[0]?.icon_url ?? null, ownerId: profile.rows[0]?.owner_id ?? null,
                synchronizedAt: profile.rows[0]?.updated_at ?? null, license: await getGuildLicenseState(c.guildId),
                bot, canManageGuild: await canManageGuild(c.guildId, c.userId), links: getProductLinks(),
                legalVersion: process.env.VEXEN_LEGAL_VERSION?.trim() || null,
                onboarding: preference.rows[0]?.onboarding ?? null,
                diagnostics: { snapshotAt: admin.rows[0]?.updated_at ?? null, roleDataAvailable: Boolean(member?.rows[0] && roles.length),
                    botTopRolePosition: botRoles.length ? Math.max(...botRoles.map(r => r.position)) : null,
                    manageChannels: has(16n), manageRoles: has(1n << 28n), viewAuditLog: has(128n),
                    sendMessages: has(2048n), viewChannels: has(1024n) }
            } };
    });
    app.put<{
        Body: {
            legalVersion?: string;
            acceptLegal?: boolean;
            complete?: boolean;
        };
    }>("/api/control/onboarding", async (req, reply) => {
        const c = await authenticateControlSession(req.headers.authorization);
        if (!c)
            return reply.code(401).send({ success: false, error: "UNAUTHORIZED" });
        const version = process.env.VEXEN_LEGAL_VERSION?.trim();
        const links = getProductLinks();
        if (!version || !links.privacy || !links.terms || req.body?.legalVersion !== version || req.body.acceptLegal !== true) {
            return reply.code(400).send({ success: false, error: "LEGAL_ACCEPTANCE_REQUIRED", message: "Configura y acepta la versión vigente de los documentos legales." });
        }
        if (req.body.complete !== true)
            return reply.code(400).send({ success: false, error: "COMPLETION_REQUIRED" });
        const license = await getGuildLicenseState(c.guildId);
        const bot = getGuildBotPresence(c.guildId);
        if (!license.active || !bot.installed)
            return reply.code(409).send({ success: false, error: "GUILD_NOT_READY" });
        const state = { version: 1, legalVersion: version, acceptedAt: new Date().toISOString(), completedAt: new Date().toISOString(), userId: c.userId, guildId: c.guildId };
        const db = getDatabasePool(), s = schema();
        await db.query(`INSERT INTO ${s}.control_preferences(guild_id,user_id,notification_preferences) VALUES($1,$2,jsonb_build_object('_onboarding',$3::jsonb)) ON CONFLICT(guild_id,user_id) DO UPDATE SET notification_preferences=COALESCE(${s}.control_preferences.notification_preferences,'{}'::jsonb)||EXCLUDED.notification_preferences,updated_at=NOW()`, [c.guildId, c.userId, JSON.stringify(state)]);
        await addAuditLog({ guildId: c.guildId, actorId: c.userId, action: "control_onboarding_completed", targetType: "legal_acceptance", targetId: c.userId, metadata: state });
        return { success: true, data: state };
    });
}
