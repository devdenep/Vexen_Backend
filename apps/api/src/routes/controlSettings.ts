import { getRequestGuildId } from "../services/requestGuildScope.js";
import type { FastifyInstance, FastifyReply } from "fastify";

import {
  addAuditLog,
  getDatabasePool,
  getDatabaseSchema,
  getTicketsDatabaseSchema,
  getVerificationDatabaseSchema
} from "@vexmod/database";

import { environment } from "../config/environment.js";
import { getBotStatus } from "../services/botStatus.js";
import {
  authenticateControlSession,
  type ControlSessionContext
} from "../services/controlSession.js";
import {
  CONTROL_PERMISSION_CATALOG,
  CONTROL_PROFILES,
  hasControlPermission,
  normalizePermissionSelection,
  profilePermissions,
  resolveControlPermissions,
  type ControlPermission
} from "../services/controlPermissions.js";
import {
  bearerSessionToken,
  hashSessionToken
} from "./auth.js";

const THEMES = new Set(["nebula", "crimson", "dark", "light", "custom"]);
const LAST_SECTIONS = new Set([
  "home",
  "statistics",
  "server",
  "members",
  "verification",
  "welcome",
  "inbox",
  "voice",
  "moderation",
  "tickets",
  "embeds",
  "roles",
  "autoroles",
  "cleanup",
  "administration",
  "logs",
  "settings"
]);

const CUSTOM_THEME_STORAGE_KEY = "__vexen_custom_theme";
const CUSTOM_THEMES_STORAGE_KEY = "__vexen_custom_themes";
const ACTIVE_CUSTOM_THEME_STORAGE_KEY = "__vexen_active_custom_theme";
const LANGUAGE_STORAGE_KEY = "__vexen_language";
const LANGUAGES = new Set(["es", "en", "pt", "fr", "de"]);
const MAX_CUSTOM_THEMES = 2;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

type CustomThemeDefinition = {
  name: string;
  background: string;
  surface: string;
  surfaceRaised: string;
  accent: string;
  accentSecondary: string;
  text: string;
  textMuted: string;
  success: string;
  danger: string;
  warning: string;
  glow: number;
};

type CustomThemePreset = {
  id: string;
  baseThemeId: string;
  baseName: string;
  baseSnapshot: CustomThemeDefinition;
  theme: CustomThemeDefinition;
};

const DEFAULT_CUSTOM_THEME: CustomThemeDefinition = {
  name: "Crimson Personal",
  background: "#100608",
  surface: "#220b11",
  surfaceRaised: "#361119",
  accent: "#e2445d",
  accentSecondary: "#8e2344",
  text: "#fff2f4",
  textMuted: "#bd959d",
  success: "#72d6a0",
  danger: "#ff7184",
  warning: "#e9c678",
  glow: 45
};

function safeColor(value: unknown, fallback: string): string {
  const candidate = String(value ?? "").trim();
  return HEX_COLOR.test(candidate) ? candidate.toLowerCase() : fallback;
}

function sanitizeCustomTheme(value: unknown): CustomThemeDefinition {
  const source = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const rawGlow = Number(source.glow ?? DEFAULT_CUSTOM_THEME.glow);
  const glow = Number.isFinite(rawGlow)
    ? Math.max(0, Math.min(100, rawGlow))
    : DEFAULT_CUSTOM_THEME.glow;

  return {
    name: String(source.name ?? DEFAULT_CUSTOM_THEME.name).trim().slice(0, 40) || DEFAULT_CUSTOM_THEME.name,
    background: safeColor(source.background, DEFAULT_CUSTOM_THEME.background),
    surface: safeColor(source.surface, DEFAULT_CUSTOM_THEME.surface),
    surfaceRaised: safeColor(source.surfaceRaised, DEFAULT_CUSTOM_THEME.surfaceRaised),
    accent: safeColor(source.accent, DEFAULT_CUSTOM_THEME.accent),
    accentSecondary: safeColor(source.accentSecondary, DEFAULT_CUSTOM_THEME.accentSecondary),
    text: safeColor(source.text, DEFAULT_CUSTOM_THEME.text),
    textMuted: safeColor(source.textMuted, DEFAULT_CUSTOM_THEME.textMuted),
    success: safeColor(source.success, DEFAULT_CUSTOM_THEME.success),
    danger: safeColor(source.danger, DEFAULT_CUSTOM_THEME.danger),
    warning: safeColor(source.warning, DEFAULT_CUSTOM_THEME.warning),
    glow
  };
}

function safePresetId(value: unknown): string {
  const candidate = String(value ?? "").trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(candidate) ? candidate : "";
}

function sanitizeCustomThemes(value: unknown, legacy?: CustomThemeDefinition | null): CustomThemePreset[] {
  const source = Array.isArray(value) ? value : [];
  const result: CustomThemePreset[] = [];
  for (const item of source.slice(0, MAX_CUSTOM_THEMES)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const id = safePresetId(row.id);
    if (!id || result.some((entry) => entry.id === id)) continue;
    const baseThemeId = THEMES.has(String(row.baseThemeId ?? "")) ? String(row.baseThemeId) : "nebula";
    result.push({
      id,
      baseThemeId,
      baseName: String(row.baseName ?? "Tema base").trim().slice(0, 60) || "Tema base",
      baseSnapshot: sanitizeCustomTheme(row.baseSnapshot),
      theme: sanitizeCustomTheme(row.theme)
    });
  }
  if (!result.length && legacy) {
    result.push({ id: "legacy-custom", baseThemeId: "crimson", baseName: "Crimson Nebula", baseSnapshot: DEFAULT_CUSTOM_THEME, theme: sanitizeCustomTheme(legacy) });
  }
  return result;
}

function safeLanguage(value: unknown): string {
  const candidate = String(value ?? "es").toLowerCase();
  return LANGUAGES.has(candidate) ? candidate : "es";
}

function notificationPreferencesOnly(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, boolean> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if ([CUSTOM_THEME_STORAGE_KEY, CUSTOM_THEMES_STORAGE_KEY, ACTIVE_CUSTOM_THEME_STORAGE_KEY, LANGUAGE_STORAGE_KEY].includes(key)) continue;
    if (key.startsWith("__vexen_")) continue;
    if (typeof item === "boolean") result[key] = item;
  }
  return result;
}

function schemaIdentifier(): string {
  return `"${getDatabaseSchema().replaceAll('"', '""')}"`;
}

function quoteSchema(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function isSnowflake(value: string): boolean {
  return /^\d{16,20}$/.test(value);
}

async function requireContext(
  authorization: string | undefined,
  reply: FastifyReply
): Promise<ControlSessionContext | null> {
  const context = await authenticateControlSession(authorization);
  if (!context) {
    void reply.code(403).send({
      success: false,
      error: "CONTROL_ACCESS_REQUIRED",
      message: "Necesitas una sesión válida de VEXEN CONTROL."
    });
    return null;
  }
  return context;
}

async function requirePermission(
  context: ControlSessionContext,
  permission: ControlPermission,
  reply: FastifyReply
): Promise<boolean> {
  if (await hasControlPermission(context, permission)) return true;
  void reply.code(403).send({
    success: false,
    error: "CONTROL_PERMISSION_REQUIRED",
    permission,
    message: "Tu perfil no tiene permiso para realizar esta acción."
  });
  return false;
}

function permissionCatalog() {
  return CONTROL_PERMISSION_CATALOG.map(([key, section, label]) => ({
    key,
    section,
    label
  }));
}

function profileCatalog() {
  return Object.values(CONTROL_PROFILES).map((profile) => ({
    key: profile.key,
    label: profile.label,
    description: profile.description,
    permissions: profile.permissions
  }));
}

export async function controlSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/control/access/me", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;

    const access = await resolveControlPermissions(context);
    return {
      success: true,
      data: {
        guildId: getRequestGuildId(),
        userId: context.userId,
        isGuildOwner: context.isGuildOwner,
        hasOwnerRole: context.hasOwnerRole,
        profileKey: access.profileKey,
        source: access.source,
        permissions: access.permissions,
        canManageAccess: context.isGuildOwner,
        canManageSessions: context.isGuildOwner
      },
      timestamp: new Date().toISOString()
    };
  });

  app.get("/api/control/preferences", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;

    const database = getDatabasePool();
    const schema = schemaIdentifier();
    const result = await database.query<{
      theme_id: string;
      restore_last_section: boolean;
      last_section: string;
      timezone: string;
      date_format: string;
      notification_preferences: Record<string, unknown>;
    }>(
      `
        SELECT
          theme_id,
          restore_last_section,
          last_section,
          timezone,
          date_format,
          notification_preferences
        FROM ${schema}.control_preferences
        WHERE guild_id = $1 AND user_id = $2
        LIMIT 1
      `,
      [getRequestGuildId(), context.userId]
    );

    const row = result.rows[0];
    const legacyTheme = sanitizeCustomTheme(row?.notification_preferences?.[CUSTOM_THEME_STORAGE_KEY]);
    const customThemes = sanitizeCustomThemes(
      row?.notification_preferences?.[CUSTOM_THEMES_STORAGE_KEY],
      row?.theme_id === "custom" && row?.notification_preferences?.[CUSTOM_THEME_STORAGE_KEY] ? legacyTheme : null
    );
    const requestedActiveId = safePresetId(row?.notification_preferences?.[ACTIVE_CUSTOM_THEME_STORAGE_KEY]);
    const activeCustomThemeId = customThemes.some((item) => item.id === requestedActiveId) ? requestedActiveId : customThemes[0]?.id ?? null;
    const activeCustomTheme = customThemes.find((item) => item.id === activeCustomThemeId)?.theme ?? legacyTheme;
    return {
      success: true,
      data: {
        themeId: row?.theme_id ?? "nebula",
        customTheme: activeCustomTheme,
        customThemes,
        activeCustomThemeId,
        language: safeLanguage(row?.notification_preferences?.[LANGUAGE_STORAGE_KEY]),
        restoreLastSection: row?.restore_last_section ?? true,
        lastSection: row?.last_section ?? "home",
        timezone: row?.timezone ?? "America/Bogota",
        dateFormat: row?.date_format ?? "dd/MM/yyyy",
        notificationPreferences: notificationPreferencesOnly(row?.notification_preferences)
      },
      timestamp: new Date().toISOString()
    };
  });

  app.put<{
    Body: {
      themeId?: string;
      restoreLastSection?: boolean;
      lastSection?: string;
      timezone?: string;
      dateFormat?: string;
      notificationPreferences?: Record<string, boolean>;
      customTheme?: Record<string, unknown>;
      customThemes?: unknown[];
      activeCustomThemeId?: string | null;
      language?: string;
    };
  }>("/api/control/preferences", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;

    const body = request.body ?? {};
    const themeId = THEMES.has(String(body.themeId ?? "").toLowerCase())
      ? String(body.themeId).toLowerCase()
      : "nebula";
    const restoreLastSection = body.restoreLastSection !== false;
    const lastSection = LAST_SECTIONS.has(String(body.lastSection ?? ""))
      ? String(body.lastSection)
      : "home";
    const timezone = String(body.timezone ?? "America/Bogota").trim().slice(0, 80) || "America/Bogota";
    const dateFormat = String(body.dateFormat ?? "dd/MM/yyyy").trim().slice(0, 40) || "dd/MM/yyyy";
    const notificationPreferences = body.notificationPreferences && typeof body.notificationPreferences === "object"
      ? notificationPreferencesOnly(body.notificationPreferences)
      : {};

    const database = getDatabasePool();
    const schema = schemaIdentifier();

    // Reserved UI metadata remains inside the existing JSONB preferences column,
    // so this upgrade does not require a PostgreSQL migration. Older CONTROL builds
    // keep working through the legacy single customTheme value.
    const current = await database.query<{ theme_id: string; notification_preferences: Record<string, unknown> | null }>(
      `
        SELECT theme_id, notification_preferences
        FROM ${schema}.control_preferences
        WHERE guild_id = $1 AND user_id = $2
        LIMIT 1
      `,
      [getRequestGuildId(), context.userId]
    );
    const currentPreferences = current.rows[0]?.notification_preferences ?? {};
    const currentLegacy = sanitizeCustomTheme(currentPreferences[CUSTOM_THEME_STORAGE_KEY]);
    const customThemes = body.customThemes !== undefined
      ? sanitizeCustomThemes(body.customThemes)
      : sanitizeCustomThemes(
          currentPreferences[CUSTOM_THEMES_STORAGE_KEY],
          current.rows[0]?.theme_id === "custom" && currentPreferences[CUSTOM_THEME_STORAGE_KEY] ? currentLegacy : null
        );
    const requestedActiveId = body.activeCustomThemeId !== undefined
      ? safePresetId(body.activeCustomThemeId)
      : safePresetId(currentPreferences[ACTIVE_CUSTOM_THEME_STORAGE_KEY]);
    const activeCustomThemeId = customThemes.some((item) => item.id === requestedActiveId)
      ? requestedActiveId
      : customThemes[0]?.id ?? null;
    const selectedTheme = customThemes.find((item) => item.id === activeCustomThemeId)?.theme;
    const customTheme = selectedTheme ?? (body.customTheme !== undefined ? sanitizeCustomTheme(body.customTheme) : currentLegacy);
    const language = body.language !== undefined ? safeLanguage(body.language) : safeLanguage(currentPreferences[LANGUAGE_STORAGE_KEY]);

    const storedPreferences: Record<string, unknown> = {
      ...notificationPreferences,
      [CUSTOM_THEME_STORAGE_KEY]: customTheme,
      [CUSTOM_THEMES_STORAGE_KEY]: customThemes,
      [ACTIVE_CUSTOM_THEME_STORAGE_KEY]: activeCustomThemeId,
      [LANGUAGE_STORAGE_KEY]: language
    };
    await database.query(
      `
        INSERT INTO ${schema}.control_preferences (
          guild_id, user_id, theme_id, restore_last_section, last_section,
          timezone, date_format, notification_preferences, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())
        ON CONFLICT (guild_id, user_id)
        DO UPDATE SET
          theme_id = EXCLUDED.theme_id,
          restore_last_section = EXCLUDED.restore_last_section,
          last_section = EXCLUDED.last_section,
          timezone = EXCLUDED.timezone,
          date_format = EXCLUDED.date_format,
          notification_preferences = (EXCLUDED.notification_preferences - '_onboarding') ||
            CASE WHEN ${schema}.control_preferences.notification_preferences ? '_onboarding'
              THEN jsonb_build_object('_onboarding', ${schema}.control_preferences.notification_preferences->'_onboarding')
              ELSE '{}'::jsonb END,
          updated_at = NOW()
      `,
      [
        getRequestGuildId(),
        context.userId,
        themeId,
        restoreLastSection,
        lastSection,
        timezone,
        dateFormat,
        JSON.stringify(storedPreferences)
      ]
    );

    return { success: true, timestamp: new Date().toISOString() };
  });

  app.get("/api/control/access", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!context.isGuildOwner) {
      return reply.code(403).send({
        success: false,
        error: "GUILD_OWNER_REQUIRED",
        message: "Solo el propietario real del servidor puede administrar los accesos de CONTROL."
      });
    }

    const database = getDatabasePool();
    const schema = schemaIdentifier();

    const [guild, roles, users] = await Promise.all([
      database.query<{
        owner_id: string | null;
        owner_username: string | null;
        owner_display_name: string | null;
        owner_avatar_url: string | null;
      }>(
        `
          SELECT
            gp.owner_id::TEXT AS owner_id,
            gm.username AS owner_username,
            gm.display_name AS owner_display_name,
            gm.avatar_url AS owner_avatar_url
          FROM ${schema}.guild_profiles gp
          LEFT JOIN ${schema}.guild_members gm
            ON gm.guild_id = gp.guild_id AND gm.user_id = gp.owner_id
          WHERE gp.guild_id = $1
          LIMIT 1
        `,
        [getRequestGuildId()]
      ),
      database.query<{
        role_id: string;
        name: string;
        color: number;
        position: number;
        profile_key: string | null;
        permissions: string[] | null;
      }>(
        `
          SELECT
            gr.role_id::TEXT AS role_id,
            gr.name,
            gr.color,
            gr.position,
            cra.profile_key,
            cra.permissions
          FROM ${schema}.allowed_roles ar
          JOIN ${schema}.guild_roles gr
            ON gr.guild_id = ar.guild_id AND gr.role_id = ar.role_id
          LEFT JOIN ${schema}.control_role_access cra
            ON cra.guild_id = ar.guild_id AND cra.role_id = ar.role_id
          WHERE ar.guild_id = $1
          ORDER BY gr.position DESC
        `,
        [getRequestGuildId()]
      ),
      database.query<{
        user_id: string;
        username: string | null;
        display_name: string | null;
        avatar_url: string | null;
        profile_key: string | null;
        permissions: string[] | null;
      }>(
        `
          SELECT
            au.user_id::TEXT AS user_id,
            gm.username,
            gm.display_name,
            gm.avatar_url,
            cua.profile_key,
            cua.permissions
          FROM ${schema}.allowed_users au
          LEFT JOIN ${schema}.guild_members gm
            ON gm.guild_id = au.guild_id AND gm.user_id = au.user_id
          LEFT JOIN ${schema}.control_user_access cua
            ON cua.guild_id = au.guild_id AND cua.user_id = au.user_id
          WHERE au.guild_id = $1
          ORDER BY COALESCE(gm.display_name, gm.username, au.user_id::TEXT)
        `,
        [getRequestGuildId()]
      )
    ]);

    const owner = guild.rows[0];
    return {
      success: true,
      data: {
        owner: owner ? {
          id: owner.owner_id,
          username: owner.owner_username,
          displayName: owner.owner_display_name,
          avatarUrl: owner.owner_avatar_url
        } : null,
        roles: roles.rows.map((row) => ({
          roleId: row.role_id,
          name: row.name,
          color: row.color,
          position: row.position,
          profileKey: row.profile_key ?? "staff",
          permissions: row.permissions && row.permissions.length > 0
            ? row.permissions
            : profilePermissions(row.profile_key ?? "staff")
        })),
        users: users.rows.map((row) => ({
          userId: row.user_id,
          username: row.username,
          displayName: row.display_name || row.username || row.user_id,
          avatarUrl: row.avatar_url,
          profileKey: row.profile_key ?? "staff",
          permissions: row.permissions && row.permissions.length > 0
            ? row.permissions
            : profilePermissions(row.profile_key ?? "staff")
        })),
        profiles: profileCatalog(),
        permissions: permissionCatalog()
      },
      timestamp: new Date().toISOString()
    };
  });

  app.put<{
    Params: { roleId: string };
    Body: { profileKey?: string; permissions?: string[] };
  }>("/api/control/access/roles/:roleId", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!context.isGuildOwner) return reply.code(403).send({ success: false, error: "GUILD_OWNER_REQUIRED" });

    const roleId = request.params.roleId;
    if (!isSnowflake(roleId)) return reply.code(400).send({ success: false, error: "INVALID_ROLE_ID" });

    const profileKey = String(request.body?.profileKey ?? "staff");
    const permissions = normalizePermissionSelection(profileKey, request.body?.permissions);
    const database = getDatabasePool();
    const schema = schemaIdentifier();

    const role = await database.query(`SELECT 1 FROM ${schema}.guild_roles WHERE guild_id=$1 AND role_id=$2 LIMIT 1`, [getRequestGuildId(), roleId]);
    if ((role.rowCount ?? 0) === 0) return reply.code(404).send({ success: false, error: "ROLE_NOT_FOUND" });

    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ${schema}.allowed_roles (guild_id, role_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [getRequestGuildId(), roleId]
      );
      await client.query(
        `
          INSERT INTO ${schema}.control_role_access (guild_id, role_id, profile_key, permissions, updated_by, updated_at)
          VALUES ($1,$2,$3,$4::TEXT[],$5,NOW())
          ON CONFLICT (guild_id, role_id)
          DO UPDATE SET profile_key=EXCLUDED.profile_key, permissions=EXCLUDED.permissions, updated_by=EXCLUDED.updated_by, updated_at=NOW()
        `,
        [getRequestGuildId(), roleId, profileKey, permissions, context.userId]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    await addAuditLog({
      guildId: getRequestGuildId(),
      actorId: context.userId,
      action: "control_access_role_updated",
      targetType: "role",
      targetId: roleId,
      metadata: { profileKey, permissions }
    });

    return { success: true, timestamp: new Date().toISOString() };
  });

  app.delete<{ Params: { roleId: string } }>("/api/control/access/roles/:roleId", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!context.isGuildOwner) return reply.code(403).send({ success: false, error: "GUILD_OWNER_REQUIRED" });
    const roleId = request.params.roleId;
    const database = getDatabasePool();
    const schema = schemaIdentifier();
    await database.query(`DELETE FROM ${schema}.control_role_access WHERE guild_id=$1 AND role_id=$2`, [getRequestGuildId(), roleId]);
    await database.query(`DELETE FROM ${schema}.allowed_roles WHERE guild_id=$1 AND role_id=$2`, [getRequestGuildId(), roleId]);
    await addAuditLog({ guildId: getRequestGuildId(), actorId: context.userId, action: "control_access_role_removed", targetType: "role", targetId: roleId });
    return { success: true, timestamp: new Date().toISOString() };
  });

  app.put<{
    Params: { userId: string };
    Body: { profileKey?: string; permissions?: string[] };
  }>("/api/control/access/users/:userId", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!context.isGuildOwner) return reply.code(403).send({ success: false, error: "GUILD_OWNER_REQUIRED" });

    const userId = request.params.userId;
    if (!isSnowflake(userId)) return reply.code(400).send({ success: false, error: "INVALID_USER_ID" });
    const profileKey = String(request.body?.profileKey ?? "staff");
    const permissions = normalizePermissionSelection(profileKey, request.body?.permissions);
    const database = getDatabasePool();
    const schema = schemaIdentifier();

    const member = await database.query(`SELECT 1 FROM ${schema}.guild_members WHERE guild_id=$1 AND user_id=$2 AND bot=FALSE LIMIT 1`, [getRequestGuildId(), userId]);
    if ((member.rowCount ?? 0) === 0) return reply.code(404).send({ success: false, error: "MEMBER_NOT_FOUND", message: "El usuario no aparece entre los miembros sincronizados." });

    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO ${schema}.allowed_users (guild_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [getRequestGuildId(), userId]);
      await client.query(
        `
          INSERT INTO ${schema}.control_user_access (guild_id, user_id, profile_key, permissions, updated_by, updated_at)
          VALUES ($1,$2,$3,$4::TEXT[],$5,NOW())
          ON CONFLICT (guild_id, user_id)
          DO UPDATE SET profile_key=EXCLUDED.profile_key, permissions=EXCLUDED.permissions, updated_by=EXCLUDED.updated_by, updated_at=NOW()
        `,
        [getRequestGuildId(), userId, profileKey, permissions, context.userId]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await addAuditLog({ guildId: getRequestGuildId(), actorId: context.userId, action: "control_access_user_updated", targetType: "user", targetId: userId, metadata: { profileKey, permissions } });
    return { success: true, timestamp: new Date().toISOString() };
  });

  app.delete<{ Params: { userId: string } }>("/api/control/access/users/:userId", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!context.isGuildOwner) return reply.code(403).send({ success: false, error: "GUILD_OWNER_REQUIRED" });
    const userId = request.params.userId;
    const database = getDatabasePool();
    const schema = schemaIdentifier();
    await database.query(`DELETE FROM ${schema}.control_user_access WHERE guild_id=$1 AND user_id=$2`, [getRequestGuildId(), userId]);
    await database.query(`DELETE FROM ${schema}.allowed_users WHERE guild_id=$1 AND user_id=$2`, [getRequestGuildId(), userId]);
    await addAuditLog({ guildId: getRequestGuildId(), actorId: context.userId, action: "control_access_user_removed", targetType: "user", targetId: userId });
    return { success: true, timestamp: new Date().toISOString() };
  });

  app.get("/api/control/sessions", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!context.isGuildOwner) return reply.code(403).send({ success: false, error: "GUILD_OWNER_REQUIRED" });

    const database = getDatabasePool();
    const schema = schemaIdentifier();
    const currentToken = bearerSessionToken(request.headers.authorization);
    const currentHash = currentToken ? hashSessionToken(currentToken) : null;
    const result = await database.query<{
      session_token_hash: string;
      user_id: string;
      username: string;
      display_name: string;
      avatar_url: string | null;
      device_label: string | null;
      client_platform: string | null;
      created_at: Date | string;
      last_seen_at: Date | string;
    }>(
      `
        SELECT session_token_hash, user_id::TEXT, username, display_name, avatar_url,
               device_label, client_platform, created_at, last_seen_at
        FROM ${schema}.staff_sessions
        WHERE guild_id=$1 AND revoked_at IS NULL
        ORDER BY last_seen_at DESC
      `,
      [getRequestGuildId()]
    );

    return {
      success: true,
      data: result.rows.map((row) => ({
        sessionId: row.session_token_hash,
        userId: row.user_id,
        username: row.username,
        displayName: row.display_name,
        avatarUrl: row.avatar_url,
        deviceLabel: row.device_label || "VEXEN CONTROL",
        platform: row.client_platform,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        current: currentHash === row.session_token_hash
      })),
      timestamp: new Date().toISOString()
    };
  });

  app.post<{ Params: { sessionId: string } }>("/api/control/sessions/:sessionId/revoke", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!context.isGuildOwner) return reply.code(403).send({ success: false, error: "GUILD_OWNER_REQUIRED" });
    const database = getDatabasePool();
    const schema = schemaIdentifier();
    await database.query(
      `UPDATE ${schema}.staff_sessions SET revoked_at=NOW() WHERE guild_id=$1 AND session_token_hash=$2 AND revoked_at IS NULL`,
      [getRequestGuildId(), request.params.sessionId]
    );
    await addAuditLog({ guildId: getRequestGuildId(), actorId: context.userId, action: "control_session_revoked", targetType: "session" });
    return { success: true, timestamp: new Date().toISOString() };
  });

  app.get<{ Querystring: { limit?: string } }>("/api/control/notifications", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    const access = await resolveControlPermissions(context);
    const limit = Math.min(100, Math.max(1, Number.parseInt(request.query.limit ?? "50", 10) || 50));
    const database = getDatabasePool();
    const schema = schemaIdentifier();
    const result = await database.query<{
      id: string;
      topic: string;
      entity_id: string | null;
      event_type: string;
      title: string;
      body: string;
      target_permission: string | null;
      payload: Record<string, unknown>;
      created_at: Date | string;
      read_at: Date | string | null;
    }>(
      `
        SELECT
          n.id::TEXT, n.topic, n.entity_id, n.event_type, n.title, n.body,
          n.target_permission, n.payload, n.created_at, r.read_at
        FROM ${schema}.control_notifications n
        LEFT JOIN ${schema}.control_notification_reads r
          ON r.notification_id=n.id AND r.user_id=$2
        WHERE n.guild_id=$1
        ORDER BY n.id DESC
        LIMIT $3
      `,
      [getRequestGuildId(), context.userId, limit]
    );
    const permissionSet = new Set(access.permissions);
    const rows = result.rows.filter((row) =>
      !row.target_permission || context.isGuildOwner || permissionSet.has(row.target_permission as ControlPermission)
    );
    return {
      success: true,
      data: rows.map((row) => ({
        id: row.id,
        guildId: getRequestGuildId(),
        topic: row.topic,
        entityId: row.entity_id,
        eventType: row.event_type,
        title: row.title,
        body: row.body,
        payload: row.payload,
        createdAt: row.created_at,
        read: Boolean(row.read_at)
      })),
      timestamp: new Date().toISOString()
    };
  });

  app.post<{ Body: { ids?: string[]; all?: boolean } }>("/api/control/notifications/read", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    const database = getDatabasePool();
    const schema = schemaIdentifier();
    if (request.body?.all) {
      await database.query(
        `
          INSERT INTO ${schema}.control_notification_reads (notification_id, user_id)
          SELECT id, $2 FROM ${schema}.control_notifications WHERE guild_id=$1
          ON CONFLICT (notification_id, user_id) DO UPDATE SET read_at=NOW()
        `,
        [getRequestGuildId(), context.userId]
      );
    } else {
      const ids = (request.body?.ids ?? []).filter((id) => /^\d+$/.test(id)).slice(0, 100);
      if (ids.length > 0) {
        await database.query(
          `
            INSERT INTO ${schema}.control_notification_reads (notification_id, user_id)
            SELECT id, $2 FROM ${schema}.control_notifications
            WHERE guild_id=$1 AND id=ANY($3::BIGINT[])
            ON CONFLICT (notification_id, user_id) DO UPDATE SET read_at=NOW()
          `,
          [getRequestGuildId(), context.userId, ids]
        );
      }
    }
    return { success: true, timestamp: new Date().toISOString() };
  });

  app.get("/api/control/settings/discord", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!(await requirePermission(context, "settings.view", reply))) return;

    const database = getDatabasePool();
    const schema = schemaIdentifier();
    const profile = await database.query<{
      guild_id: string;
      name: string;
      icon_url: string | null;
      owner_id: string | null;
      member_count: number;
      role_count: number;
      channel_count: number;
      updated_at: Date | string;
    }>(
      `SELECT guild_id::TEXT,name,icon_url,owner_id::TEXT,member_count,role_count,channel_count,updated_at FROM ${schema}.guild_profiles WHERE guild_id=$1 LIMIT 1`,
      [getRequestGuildId()]
    );
    const staleChannels = await database.query<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count FROM ${schema}.linked_channels lc LEFT JOIN ${schema}.guild_channels gc ON gc.guild_id=lc.guild_id AND gc.channel_id=lc.channel_id WHERE lc.guild_id=$1 AND gc.channel_id IS NULL`,
      [getRequestGuildId()]
    );
    const staleRoles = await database.query<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count FROM ${schema}.allowed_roles ar LEFT JOIN ${schema}.guild_roles gr ON gr.guild_id=ar.guild_id AND gr.role_id=ar.role_id WHERE ar.guild_id=$1 AND gr.role_id IS NULL`,
      [getRequestGuildId()]
    );
    return {
      success: true,
      data: {
        guild: profile.rows[0] ?? null,
        bot: getBotStatus(),
        references: {
          missingChannels: Number(staleChannels.rows[0]?.count ?? 0),
          missingRoles: Number(staleRoles.rows[0]?.count ?? 0)
        }
      },
      timestamp: new Date().toISOString()
    };
  });

  app.get("/api/control/config-export", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!(await requirePermission(context, "settings.advanced", reply))) return;

    const database = getDatabasePool();
    const core = schemaIdentifier();
    const tickets = quoteSchema(getTicketsDatabaseSchema());
    const verification = quoteSchema(getVerificationDatabaseSchema());
    const guildId = getRequestGuildId();

    const [
      linkedChannels, autoroles, roleAccess, userAccess,
      ticketSettings, ticketCategories, ticketPanel,
      verificationSettings, verificationTransfers, verificationTransferExtras,
      verificationAdditionalRoles, verificationPanel, verificationDirectAccess,
      verificationDirectAccessRoles
    ] = await Promise.all([
      database.query(`SELECT * FROM ${core}.linked_channels WHERE guild_id=$1 ORDER BY channel_type`, [guildId]),
      database.query(`SELECT * FROM ${core}.autoroles WHERE guild_id=$1 ORDER BY created_at`, [guildId]),
      database.query(`SELECT role_id::TEXT AS role_id, profile_key, permissions FROM ${core}.control_role_access WHERE guild_id=$1 ORDER BY role_id`, [guildId]),
      database.query(`SELECT user_id::TEXT AS user_id, profile_key, permissions FROM ${core}.control_user_access WHERE guild_id=$1 ORDER BY user_id`, [guildId]),
      database.query(`SELECT * FROM ${tickets}.settings WHERE guild_id=$1`, [guildId]),
      database.query(`SELECT * FROM ${tickets}.categories WHERE guild_id=$1 ORDER BY category_key`, [guildId]),
      database.query(`SELECT * FROM ${tickets}.panel_config WHERE guild_id=$1`, [guildId]),
      database.query(`SELECT * FROM ${verification}.settings WHERE guild_id=$1`, [guildId]),
      database.query(`SELECT * FROM ${verification}.role_transfers WHERE guild_id=$1 ORDER BY onboarding_role_id`, [guildId]),
      database.query(`SELECT * FROM ${verification}.role_transfer_extras WHERE guild_id=$1 ORDER BY onboarding_role_id, extra_role_id`, [guildId]),
      database.query(`SELECT * FROM ${verification}.additional_roles WHERE guild_id=$1 ORDER BY role_id`, [guildId]),
      database.query(`SELECT * FROM ${verification}.panel_config WHERE guild_id=$1`, [guildId]),
      database.query(`SELECT * FROM ${verification}.direct_access WHERE guild_id=$1 ORDER BY user_id`, [guildId]),
      database.query(`SELECT * FROM ${verification}.direct_access_roles WHERE guild_id=$1 ORDER BY user_id, role_id`, [guildId])
    ]);

    await addAuditLog({
      guildId,
      actorId: context.userId,
      action: "control_configuration_exported",
      targetType: "configuration"
    });

    return {
      success: true,
      data: {
        format: "vexen-control-config",
        version: 1,
        guildId,
        exportedAt: new Date().toISOString(),
        core: {
          linkedChannels: linkedChannels.rows,
          autoroles: autoroles.rows,
          roleAccess: roleAccess.rows,
          userAccess: userAccess.rows
        },
        tickets: {
          settings: ticketSettings.rows,
          categories: ticketCategories.rows,
          panel: ticketPanel.rows
        },
        verification: {
          settings: verificationSettings.rows,
          transfers: verificationTransfers.rows,
          transferExtras: verificationTransferExtras.rows,
          additionalRoles: verificationAdditionalRoles.rows,
          panel: verificationPanel.rows,
          directAccess: verificationDirectAccess.rows,
          directAccessRoles: verificationDirectAccessRoles.rows
        }
      },
      timestamp: new Date().toISOString()
    };
  });

  app.get("/api/control/diagnostics", async (request, reply) => {
    const context = await requireContext(request.headers.authorization, reply);
    if (!context) return;
    if (!(await requirePermission(context, "settings.advanced", reply))) return;

    const database = getDatabasePool();
    const schema = schemaIdentifier();
    const tickets = quoteSchema(getTicketsDatabaseSchema());
    const verification = quoteSchema(getVerificationDatabaseSchema());
    const started = Date.now();
    await database.query("SELECT 1");
    const dbLatency = Date.now() - started;

    const [coreQueue, ticketQueue, verificationQueue] = await Promise.all([
      database.query<{ status: string; count: string }>(
        `SELECT status, COUNT(*)::TEXT AS count FROM ${schema}.server_admin_actions WHERE status IN ('pending','processing','failed') GROUP BY status`
      ),
      database.query<{ status: string; count: string }>(
        `SELECT status, COUNT(*)::TEXT AS count FROM ${tickets}.actions WHERE status IN ('pending','processing','failed') GROUP BY status`
      ),
      database.query<{ status: string; count: string }>(
        `SELECT status, COUNT(*)::TEXT AS count FROM ${verification}.actions WHERE status IN ('pending','processing','failed') GROUP BY status`
      )
    ]);

    const totals = { pending: 0, processing: 0, failed: 0 };
    for (const row of [...coreQueue.rows, ...ticketQueue.rows, ...verificationQueue.rows]) {
      const key = row.status as keyof typeof totals;
      if (key in totals) totals[key] += Number(row.count);
    }

    return {
      success: true,
      data: {
        api: { online: true },
        database: { online: true, latencyMs: dbLatency },
        bot: getBotStatus(),
        sse: { online: true, transport: "control_events" },
        actionQueue: { online: true, ...totals },
        schemas: {
          core: getDatabaseSchema(),
          tickets: getTicketsDatabaseSchema(),
          verification: getVerificationDatabaseSchema()
        }
      },
      timestamp: new Date().toISOString()
    };
  });
}
