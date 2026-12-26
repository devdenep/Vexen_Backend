import type { FastifyInstance } from "fastify";
import { getGuildLicenseState } from "@vexmod/database";
import { bearerSessionToken, findStaffSession } from "../routes/auth.js";
import { isPortalToken } from "./sessionTokens.js";
import { environment } from "../config/environment.js";
import { requestGuildScope, assertRequestedGuild } from "./requestGuildScope.js";
/** Existing route-level CONTROL permissions remain authoritative after this scope guard. */
export function installRequestGuildGuard(app: FastifyInstance): void {
    app.addHook("onRequest", (_request, _reply, done) => {
        requestGuildScope.run({ guildId: null, userId: null }, done);
    });
    app.addHook("preHandler", async (request, reply) => {
        const pathname = request.url.split("?")[0] ?? "";
        // The bot transport retains its existing secret-based guards. It is not a staff session.
        if (request.headers.authorization === `Bearer ${environment.botHeartbeatSecret}`)
            return;
        const token = bearerSessionToken(request.headers.authorization);
        if (!token || pathname.startsWith("/api/auth/"))
            return;
        if (isPortalToken(token)) {
            // Portal identity can never establish a guild scope, even with a forged body/query.
            const allowed = pathname === "/api/control/account" || pathname === "/api/control/guilds" ||
                ["/api/control/guilds/eligible", "/api/control/guilds/discovery", "/api/control/guilds/connect"].includes(pathname) ||
                /^\/api\/control\/guilds\/[0-9]{16,20}\/(select|context)$/.test(pathname) ||
                /^\/api\/licenses\/[0-9]{16,20}(\/requests)?$/.test(pathname);
            if (!allowed) return reply.code(403).send({success:false,error:"GUILD_SESSION_REQUIRED",message:"Selecciona un servidor con acceso a CONTROL para usar esta función."});
            return; // Every allowed route authenticates the opaque portal token itself.
        }
        const session = await findStaffSession(token);
        if (!session)
            return; // Every private route still rejects a missing/invalid staff session.
        const scope = requestGuildScope.getStore();
        if (!scope)
            throw new Error("REQUEST_SCOPE_NOT_INITIALIZED");
        scope.guildId = session.guild_id;
        scope.userId = session.user_id;
        const selfService = pathname === "/api/control/account" || pathname === "/api/control/workspace" ||
            pathname.startsWith("/api/control/guilds") || pathname.startsWith("/api/licenses/") ||
            pathname.startsWith("/api/support/") || pathname === "/api/control/onboarding";
        const query = request.query as Record<string, unknown> | undefined;
        const body = request.body as Record<string, unknown> | undefined;
        if (!selfService && (!assertRequestedGuild(query?.guildId, scope.guildId) ||
            !assertRequestedGuild(body?.guildId, scope.guildId))) {
            return reply.code(403).send({ success: false, error: "GUILD_SCOPE_MISMATCH" });
        }
        const publicStatus = ["/health", "/api/health", "/api/status", "/api/bot/status", "/api/app/version"].includes(pathname);
        if (!selfService && !publicStatus) {
            const license = await getGuildLicenseState(scope.guildId);
            if (!license.active)
                return reply.code(403).send({ success: false, error: "LICENSE_INACTIVE",
                    message: "Este servidor no dispone de una licencia activa de VEXEN." });
        }
    });
}
