import { getDatabasePool, getDatabaseSchema } from "@vexmod/database";
import type { PoolClient } from "pg";
import { socialRuntime } from "./config.js";
import { socialWakeups } from "./signals.js";
import { SOCIAL_PROVIDER_DEFINITIONS, assertSocialEvent, assertSocialProvider, defaultSocialTemplate, type SocialEventType, type SocialProviderKey } from "./catalog.js";
import type { NormalizedSocialEvent, SocialEventConfig, SocialGuildAccount, SocialIdentity, SocialPollIdentity } from "./types.js";

function schemaIdentifier(): string {
  return `"${getDatabaseSchema().replaceAll('"', '""')}"`;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}
function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : null;
}

export async function socialSchemaReady(): Promise<boolean> {
  const db = getDatabasePool();
  const schema = getDatabaseSchema();
  const result = await db.query<{ present: boolean }>(
    "SELECT bool_and(to_regclass(name) IS NOT NULL) AS present FROM unnest($1::TEXT[]) AS name",
    [["social_identities", "social_guild_accounts", "social_templates", "social_event_configs",
      "social_event_destinations", "social_subscriptions", "social_provider_state", "social_provider_seen",
      "social_events", "social_deliveries", "social_oauth_sessions", "social_worker_state"].map(t => `${schema}.${t}`)]
  );
  return Boolean(result.rows[0]?.present);
}

export async function requireSocialSchema(): Promise<void> {
  if (!(await socialSchemaReady())) {
    const error = new Error("El esquema de Redes sociales todavía no está instalado.") as Error & { statusCode?: number; code?: string };
    error.statusCode = 503;
    error.code = "SOCIAL_SCHEMA_NOT_READY";
    throw error;
  }
}

function serializeIdentity(row: Record<string, any>): SocialIdentity {
  return {
    identityId: String(row.identity_id),
    provider: assertSocialProvider(String(row.provider)),
    externalAccountId: String(row.external_account_id),
    handle: row.handle == null ? null : String(row.handle),
    displayName: String(row.display_name || row.handle || row.external_account_id),
    profileUrl: row.profile_url == null ? null : String(row.profile_url),
    avatarUrl: row.avatar_url == null ? null : String(row.avatar_url),
    connectionMode: row.connection_mode,
    status: row.status,
    tokenExpiresAt: iso(row.token_expires_at),
    scopes: asStringArray(row.scopes),
    metadata: asObject(row.identity_metadata ?? row.metadata)
  };
}

export async function listGuildSocialAccounts(guildId: string): Promise<SocialGuildAccount[]> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const rows = await db.query<Record<string, any>>(`
    SELECT
      ga.guild_account_id::TEXT,
      ga.guild_id::TEXT,
      ga.enabled,
      ga.label,
      ga.created_at,
      ga.updated_at,
      i.identity_id::TEXT,
      i.provider,
      i.external_account_id,
      i.handle,
      i.display_name,
      i.profile_url,
      i.avatar_url,
      i.connection_mode,
      i.status,
      i.token_expires_at,
      i.scopes,
      i.metadata AS identity_metadata
    FROM ${schema}.social_guild_accounts ga
    JOIN ${schema}.social_identities i ON i.identity_id=ga.identity_id
    WHERE ga.guild_id=$1
    ORDER BY i.provider, LOWER(i.display_name), ga.guild_account_id
  `, [guildId]);

  const configRows = await db.query<Record<string, any>>(`
    SELECT
      ec.event_config_id::TEXT,
      ec.guild_account_id::TEXT,
      ec.event_type,
      ec.enabled,
      ec.cooldown_seconds,
      ec.template_payload,
      d.destination_id::TEXT,
      d.channel_id::TEXT,
      d.enabled AS destination_enabled,
      d.template_override,
      d.mention_role_ids::TEXT[] AS mention_role_ids,
      d.mention_user_ids::TEXT[] AS mention_user_ids,
      d.mention_everyone,
      d.mention_here,
      gc.name AS channel_name
    FROM ${schema}.social_event_configs ec
    LEFT JOIN ${schema}.social_event_destinations d ON d.event_config_id=ec.event_config_id
    LEFT JOIN ${schema}.social_guild_accounts ga ON ga.guild_account_id=ec.guild_account_id
    LEFT JOIN ${schema}.guild_channels gc ON gc.guild_id=ga.guild_id AND gc.channel_id=d.channel_id
    WHERE ga.guild_id=$1
    ORDER BY ec.event_config_id, d.destination_id
  `, [guildId]);

  const configs = new Map<string, SocialEventConfig>();
  for (const row of configRows.rows) {
    const key = String(row.event_config_id);
    let config = configs.get(key);
    if (!config) {
      config = {
        eventConfigId: key,
        guildAccountId: String(row.guild_account_id),
        eventType: assertSocialEvent(String(row.event_type)),
        enabled: Boolean(row.enabled),
        cooldownSeconds: Number(row.cooldown_seconds || 0),
        templatePayload: row.template_payload ? asObject(row.template_payload) : null,
        destinations: []
      };
      configs.set(key, config);
    }
    if (row.destination_id) {
      config.destinations.push({
        destinationId: String(row.destination_id),
        eventConfigId: key,
        channelId: String(row.channel_id),
        channelName: row.channel_name == null ? null : String(row.channel_name),
        enabled: Boolean(row.destination_enabled),
        templateOverride: row.template_override ? asObject(row.template_override) : null,
        mentionRoleIds: asStringArray(row.mention_role_ids),
        mentionUserIds: asStringArray(row.mention_user_ids),
        mentionEveryone: Boolean(row.mention_everyone),
        mentionHere: Boolean(row.mention_here)
      });
    }
  }

  const byAccount = new Map<string, SocialEventConfig[]>();
  for (const config of configs.values()) {
    const list = byAccount.get(config.guildAccountId) ?? [];
    list.push(config);
    byAccount.set(config.guildAccountId, list);
  }

  return rows.rows.map((row) => ({
    guildAccountId: String(row.guild_account_id),
    guildId: String(row.guild_id),
    enabled: Boolean(row.enabled),
    label: row.label == null ? null : String(row.label),
    identity: serializeIdentity(row),
    events: byAccount.get(String(row.guild_account_id)) ?? [],
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString()
  }));
}

export async function upsertIdentityAndAssignGuild(input: {
  guildId: string;
  actorId: string;
  provider: SocialProviderKey;
  externalAccountId: string;
  handle?: string | null;
  displayName: string;
  profileUrl?: string | null;
  avatarUrl?: string | null;
  connectionMode: "oauth" | "app_credentials" | "api_key";
  accessTokenEncrypted?: string | null;
  refreshTokenEncrypted?: string | null;
  tokenExpiresAt?: Date | null;
  scopes?: string[];
  metadata?: Record<string, unknown>;
}): Promise<string> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const identity = await client.query<{ identity_id: string }>(`
      INSERT INTO ${schema}.social_identities (
        provider, external_account_id, handle, display_name, profile_url, avatar_url,
        connection_mode, status, access_token_encrypted, refresh_token_encrypted,
        token_expires_at, scopes, metadata, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,'connected',$8,$9,$10,$11::TEXT[],$12::jsonb,NOW())
      ON CONFLICT(provider, external_account_id) DO UPDATE SET
        handle=EXCLUDED.handle,
        display_name=EXCLUDED.display_name,
        profile_url=EXCLUDED.profile_url,
        avatar_url=EXCLUDED.avatar_url,
        connection_mode=EXCLUDED.connection_mode,
        status='connected',
        access_token_encrypted=COALESCE(EXCLUDED.access_token_encrypted, ${schema}.social_identities.access_token_encrypted),
        refresh_token_encrypted=COALESCE(EXCLUDED.refresh_token_encrypted, ${schema}.social_identities.refresh_token_encrypted),
        token_expires_at=COALESCE(EXCLUDED.token_expires_at, ${schema}.social_identities.token_expires_at),
        scopes=CASE WHEN cardinality(EXCLUDED.scopes)>0 THEN EXCLUDED.scopes ELSE ${schema}.social_identities.scopes END,
        metadata=${schema}.social_identities.metadata || EXCLUDED.metadata,
        updated_at=NOW()
      RETURNING identity_id::TEXT
    `, [
      input.provider,
      input.externalAccountId,
      input.handle ?? null,
      input.displayName,
      input.profileUrl ?? null,
      input.avatarUrl ?? null,
      input.connectionMode,
      input.accessTokenEncrypted ?? null,
      input.refreshTokenEncrypted ?? null,
      input.tokenExpiresAt ?? null,
      input.scopes ?? [],
      JSON.stringify(input.metadata ?? {})
    ]);
    const identityId = identity.rows[0]!.identity_id;
    const assignment = await client.query<{ guild_account_id: string }>(`
      INSERT INTO ${schema}.social_guild_accounts(guild_id,identity_id,connected_by,enabled,updated_at)
      VALUES($1,$2,$3,TRUE,NOW())
      ON CONFLICT(guild_id,identity_id) DO UPDATE SET enabled=TRUE, updated_at=NOW()
      RETURNING guild_account_id::TEXT
    `, [input.guildId, identityId, input.actorId]);
    const guildAccountId = assignment.rows[0]!.guild_account_id;

    const definition = SOCIAL_PROVIDER_DEFINITIONS[input.provider];
    for (const event of definition.events) {
      const template = defaultSocialTemplate(input.provider, event);
      await client.query(`
        INSERT INTO ${schema}.social_event_configs(guild_account_id,event_type,enabled,cooldown_seconds,template_payload,updated_by)
        VALUES($1,$2,FALSE,$3,$4::jsonb,$5)
        ON CONFLICT(guild_account_id,event_type) DO NOTHING
      `, [guildAccountId, event.key, event.defaultCooldownSeconds, JSON.stringify(template), input.actorId]);
    }
    await client.query(`
      INSERT INTO ${schema}.social_provider_state(identity_id,state,next_check_at,updated_at)
      VALUES($1,'{}'::jsonb,NOW(),NOW())
      ON CONFLICT(identity_id) DO UPDATE SET next_check_at=NOW(), wake_requested=TRUE, updated_at=NOW()
    `, [identityId]);
    await client.query("COMMIT");
    return guildAccountId;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function updateGuildSocialAccount(guildId: string, guildAccountId: string, values: { enabled?: boolean; label?: string | null }): Promise<void> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const result = await db.query(`
    UPDATE ${schema}.social_guild_accounts
    SET enabled=COALESCE($3,enabled), label=CASE WHEN $4::BOOLEAN THEN $5 ELSE label END, updated_at=NOW()
    WHERE guild_id=$1 AND guild_account_id=$2
  `, [guildId, guildAccountId, values.enabled ?? null, Object.prototype.hasOwnProperty.call(values, "label"), values.label ?? null]);
  if (result.rowCount !== 1) throw Object.assign(new Error("Cuenta social no encontrada."), { statusCode: 404, code: "SOCIAL_ACCOUNT_NOT_FOUND" });
}

export async function removeGuildSocialAccount(guildId: string, guildAccountId: string): Promise<void> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const row = await client.query<{ identity_id: string }>(`
      DELETE FROM ${schema}.social_guild_accounts
      WHERE guild_id=$1 AND guild_account_id=$2
      RETURNING identity_id::TEXT
    `, [guildId, guildAccountId]);
    if (!row.rows[0]) throw Object.assign(new Error("Cuenta social no encontrada."), { statusCode: 404, code: "SOCIAL_ACCOUNT_NOT_FOUND" });
    await client.query(`
      DELETE FROM ${schema}.social_identities i
      WHERE i.identity_id=$1
        AND NOT EXISTS(SELECT 1 FROM ${schema}.social_guild_accounts ga WHERE ga.identity_id=i.identity_id)
    `, [row.rows[0].identity_id]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function saveEventConfig(input: {
  guildId: string;
  guildAccountId: string;
  eventType: SocialEventType;
  actorId: string;
  enabled?: boolean;
  cooldownSeconds?: number;
  templatePayload?: Record<string, unknown> | null;
}): Promise<void> {
  await requireSocialSchema();
  const schema = schemaIdentifier();
  const db = getDatabasePool();
  const allowed = await db.query(`SELECT 1 FROM ${schema}.social_guild_accounts WHERE guild_id=$1 AND guild_account_id=$2`, [input.guildId, input.guildAccountId]);
  if (!allowed.rows[0]) throw Object.assign(new Error("Cuenta social no encontrada."), { statusCode: 404, code: "SOCIAL_ACCOUNT_NOT_FOUND" });
  await db.query(`
    INSERT INTO ${schema}.social_event_configs(guild_account_id,event_type,enabled,cooldown_seconds,template_payload,updated_by,updated_at)
    VALUES($1,$2,COALESCE($3,FALSE),COALESCE($4,0),$5::jsonb,$6,NOW())
    ON CONFLICT(guild_account_id,event_type) DO UPDATE SET
      enabled=COALESCE($3,${schema}.social_event_configs.enabled),
      cooldown_seconds=COALESCE($4,${schema}.social_event_configs.cooldown_seconds),
      template_payload=CASE WHEN $7::BOOLEAN THEN $5::jsonb ELSE ${schema}.social_event_configs.template_payload END,
      updated_by=$6,
      updated_at=NOW()
  `, [input.guildAccountId, input.eventType, input.enabled ?? null, input.cooldownSeconds ?? null, JSON.stringify(input.templatePayload ?? {}), input.actorId, Object.prototype.hasOwnProperty.call(input, "templatePayload")]);
}

export async function addDestination(input: {
  guildId: string;
  guildAccountId: string;
  eventType: SocialEventType;
  channelId: string;
}): Promise<void> {
  await requireSocialSchema();
  const schema = schemaIdentifier();
  const db = getDatabasePool();
  const valid = await db.query(`SELECT 1 FROM ${schema}.guild_channels WHERE guild_id=$1 AND channel_id=$2 AND channel_type IN (0,5)`, [input.guildId, input.channelId]);
  if (!valid.rows[0]) throw Object.assign(new Error("Ese canal no pertenece al servidor o no admite mensajes."), { statusCode: 400, code: "CHANNEL_NOT_AVAILABLE" });
  const config = await db.query<{ event_config_id: string }>(`
    SELECT ec.event_config_id::TEXT
    FROM ${schema}.social_event_configs ec
    JOIN ${schema}.social_guild_accounts ga ON ga.guild_account_id=ec.guild_account_id
    WHERE ga.guild_id=$1 AND ga.guild_account_id=$2 AND ec.event_type=$3
  `, [input.guildId, input.guildAccountId, input.eventType]);
  if (!config.rows[0]) throw Object.assign(new Error("Evento social no encontrado."), { statusCode: 404, code: "SOCIAL_EVENT_CONFIG_NOT_FOUND" });
  await db.query(`
    INSERT INTO ${schema}.social_event_destinations(event_config_id,channel_id,enabled,updated_at)
    VALUES($1,$2,TRUE,NOW())
    ON CONFLICT(event_config_id,channel_id) DO UPDATE SET enabled=TRUE,updated_at=NOW()
  `, [config.rows[0].event_config_id, input.channelId]);
}

export async function updateDestination(input: {
  guildId: string;
  destinationId: string;
  enabled?: boolean;
  templateOverride?: Record<string, unknown> | null;
  mentionRoleIds?: string[];
  mentionUserIds?: string[];
  mentionEveryone?: boolean;
  mentionHere?: boolean;
}): Promise<void> {
  await requireSocialSchema();
  const schema = schemaIdentifier();
  const db = getDatabasePool();
  const result = await db.query(`
    UPDATE ${schema}.social_event_destinations d SET
      enabled=COALESCE($3,d.enabled),
      template_override=CASE WHEN $4::BOOLEAN THEN $5::jsonb ELSE d.template_override END,
      mention_role_ids=COALESCE($6::BIGINT[],d.mention_role_ids),
      mention_user_ids=COALESCE($7::BIGINT[],d.mention_user_ids),
      mention_everyone=COALESCE($8,d.mention_everyone),
      mention_here=COALESCE($9,d.mention_here),
      updated_at=NOW()
    FROM ${schema}.social_event_configs ec
    JOIN ${schema}.social_guild_accounts ga ON ga.guild_account_id=ec.guild_account_id
    WHERE d.destination_id=$2 AND d.event_config_id=ec.event_config_id AND ga.guild_id=$1
  `, [input.guildId, input.destinationId, input.enabled ?? null, Object.prototype.hasOwnProperty.call(input,"templateOverride"), JSON.stringify(input.templateOverride ?? {}), input.mentionRoleIds ?? null, input.mentionUserIds ?? null, input.mentionEveryone ?? null, input.mentionHere ?? null]);
  if (result.rowCount !== 1) throw Object.assign(new Error("Destino no encontrado."), { statusCode: 404, code: "SOCIAL_DESTINATION_NOT_FOUND" });
}

export async function removeDestination(guildId: string, destinationId: string): Promise<void> {
  await requireSocialSchema();
  const schema = schemaIdentifier();
  const db = getDatabasePool();
  const result = await db.query(`
    DELETE FROM ${schema}.social_event_destinations d
    USING ${schema}.social_event_configs ec, ${schema}.social_guild_accounts ga
    WHERE d.destination_id=$2 AND d.event_config_id=ec.event_config_id AND ec.guild_account_id=ga.guild_account_id AND ga.guild_id=$1
  `, [guildId, destinationId]);
  if (result.rowCount !== 1) throw Object.assign(new Error("Destino no encontrado."), { statusCode: 404, code: "SOCIAL_DESTINATION_NOT_FOUND" });
}

export async function listPollIdentities(): Promise<SocialPollIdentity[]> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const rows = await db.query<Record<string, any>>(`
    SELECT DISTINCT
      i.identity_id::TEXT, i.provider, i.external_account_id, i.handle, i.display_name,
      i.profile_url, i.avatar_url, i.connection_mode, i.status, i.token_expires_at,
      i.scopes, i.metadata AS identity_metadata,
      i.access_token_encrypted, i.refresh_token_encrypted
    FROM ${schema}.social_identities i
    JOIN ${schema}.social_guild_accounts ga ON ga.identity_id=i.identity_id AND ga.enabled=TRUE
    JOIN ${schema}.social_event_configs ec ON ec.guild_account_id=ga.guild_account_id AND ec.enabled=TRUE
    LEFT JOIN ${schema}.social_provider_state ps ON ps.identity_id=i.identity_id
    WHERE i.status IN ('connected','attention')
      AND (ps.next_check_at IS NULL OR ps.next_check_at <= NOW() OR ps.wake_requested=TRUE)
      AND EXISTS(SELECT 1 FROM ${schema}.social_event_destinations d WHERE d.event_config_id=ec.event_config_id AND d.enabled=TRUE)
    ORDER BY i.identity_id::TEXT
  `);
  return rows.rows.map((row) => ({
    ...serializeIdentity(row),
    accessTokenEncrypted: row.access_token_encrypted == null ? null : String(row.access_token_encrypted),
    refreshTokenEncrypted: row.refresh_token_encrypted == null ? null : String(row.refresh_token_encrypted)
  }));
}


export async function listWebhookEligibleIdentities(
  provider: SocialProviderKey,
  eventTypes: SocialEventType[]
): Promise<SocialPollIdentity[]> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const rows = await db.query<Record<string, any>>(`
    SELECT DISTINCT
      i.identity_id::TEXT, i.provider, i.external_account_id, i.handle, i.display_name,
      i.profile_url, i.avatar_url, i.connection_mode, i.status, i.token_expires_at,
      i.scopes, i.metadata AS identity_metadata,
      i.access_token_encrypted, i.refresh_token_encrypted
    FROM ${schema}.social_identities i
    JOIN ${schema}.social_guild_accounts ga ON ga.identity_id=i.identity_id AND ga.enabled=TRUE
    JOIN ${schema}.social_event_configs ec ON ec.guild_account_id=ga.guild_account_id AND ec.enabled=TRUE
    WHERE i.provider=$1
      AND ec.event_type=ANY($2::TEXT[])
      AND i.status IN ('connected','attention')
      AND EXISTS(
        SELECT 1 FROM ${schema}.social_event_destinations d
        WHERE d.event_config_id=ec.event_config_id AND d.enabled=TRUE
      )
    ORDER BY i.identity_id::TEXT
  `, [provider, eventTypes]);
  return rows.rows.map((row) => ({
    ...serializeIdentity(row),
    accessTokenEncrypted: row.access_token_encrypted == null ? null : String(row.access_token_encrypted),
    refreshTokenEncrypted: row.refresh_token_encrypted == null ? null : String(row.refresh_token_encrypted)
  }));
}

export async function findSocialIdentityByExternal(
  provider: SocialProviderKey,
  externalAccountId: string
): Promise<SocialPollIdentity | null> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const row = (await db.query<Record<string, any>>(`
    SELECT
      i.identity_id::TEXT, i.provider, i.external_account_id, i.handle, i.display_name,
      i.profile_url, i.avatar_url, i.connection_mode, i.status, i.token_expires_at,
      i.scopes, i.metadata AS identity_metadata,
      i.access_token_encrypted, i.refresh_token_encrypted
    FROM ${schema}.social_identities i
    WHERE i.provider=$1 AND i.external_account_id=$2
    LIMIT 1
  `, [provider, externalAccountId])).rows[0];
  if (!row) return null;
  return {
    ...serializeIdentity(row),
    accessTokenEncrypted: row.access_token_encrypted == null ? null : String(row.access_token_encrypted),
    refreshTokenEncrypted: row.refresh_token_encrypted == null ? null : String(row.refresh_token_encrypted)
  };
}

export async function wakeSocialIdentity(
  provider: SocialProviderKey,
  externalAccountId: string
): Promise<boolean> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const result = await db.query(`
    INSERT INTO ${schema}.social_provider_state(
      identity_id,state,failure_count,next_check_at,last_success_at,last_error,wake_requested,updated_at
    )
    SELECT identity_id,'{}'::jsonb,0,NOW(),NULL,NULL,TRUE,NOW()
    FROM ${schema}.social_identities
    WHERE provider=$1 AND external_account_id=$2
    ON CONFLICT(identity_id) DO UPDATE SET
      next_check_at=NOW(), wake_requested=TRUE, updated_at=NOW()
  `, [provider, externalAccountId]);
  if ((result.rowCount ?? 0) > 0) socialWakeups.emit("wake");
  return (result.rowCount ?? 0) > 0;
}

export async function markSocialIdentityAttention(
  provider: SocialProviderKey,
  externalAccountId: string,
  error: string
): Promise<void> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  await db.query(`
    UPDATE ${schema}.social_identities
    SET status='attention', metadata=metadata || $3::jsonb, updated_at=NOW()
    WHERE provider=$1 AND external_account_id=$2
  `, [provider, externalAccountId, JSON.stringify({ lastSubscriptionError: error.slice(0,500) })]);
}

export type SocialSubscriptionState = {
  identityId: string;
  kind: string;
  externalSubscriptionId: string | null;
  status: string;
  callbackUrl: string | null;
  leaseExpiresAt: string | null;
  metadata: Record<string, unknown>;
  lastError: string | null;
  updatedAt: string | null;
};

export async function getSocialSubscriptionState(
  identityId: string,
  kind: string
): Promise<SocialSubscriptionState | null> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const row = (await db.query<Record<string, any>>(`
    SELECT identity_id::TEXT,kind,external_subscription_id,status,callback_url,lease_expires_at,metadata,last_error,updated_at
    FROM ${schema}.social_subscriptions
    WHERE identity_id=$1 AND kind=$2
    LIMIT 1
  `, [identityId, kind])).rows[0];
  if (!row) return null;
  return {
    identityId: String(row.identity_id),
    kind: String(row.kind),
    externalSubscriptionId: row.external_subscription_id == null ? null : String(row.external_subscription_id),
    status: String(row.status),
    callbackUrl: row.callback_url == null ? null : String(row.callback_url),
    leaseExpiresAt: iso(row.lease_expires_at),
    metadata: asObject(row.metadata),
    lastError: row.last_error == null ? null : String(row.last_error),
    updatedAt: iso(row.updated_at)
  };
}

export async function upsertSocialSubscriptionState(input: {
  identityId: string;
  kind: string;
  externalSubscriptionId?: string | null;
  status: string;
  callbackUrl?: string | null;
  leaseExpiresAt?: Date | null;
  metadata?: Record<string, unknown>;
  lastError?: string | null;
}): Promise<void> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  await db.query(`
    INSERT INTO ${schema}.social_subscriptions(
      identity_id,kind,external_subscription_id,status,callback_url,lease_expires_at,metadata,last_error,updated_at
    ) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,NOW())
    ON CONFLICT(identity_id,kind) DO UPDATE SET
      external_subscription_id=COALESCE(EXCLUDED.external_subscription_id,${schema}.social_subscriptions.external_subscription_id),
      status=CASE WHEN EXCLUDED.status IN ('pending','webhook_callback_verification_pending')
        AND ${schema}.social_subscriptions.status IN ('verified','enabled')
        AND ${schema}.social_subscriptions.callback_url=EXCLUDED.callback_url
        THEN ${schema}.social_subscriptions.status ELSE EXCLUDED.status END,
      callback_url=COALESCE(EXCLUDED.callback_url,${schema}.social_subscriptions.callback_url),
      lease_expires_at=COALESCE(EXCLUDED.lease_expires_at,${schema}.social_subscriptions.lease_expires_at),
      metadata=${schema}.social_subscriptions.metadata || EXCLUDED.metadata,
      last_error=EXCLUDED.last_error,
      updated_at=NOW()
  `, [
    input.identityId,
    input.kind,
    input.externalSubscriptionId ?? null,
    input.status,
    input.callbackUrl ?? null,
    input.leaseExpiresAt ?? null,
    JSON.stringify(input.metadata ?? {}),
    input.lastError ?? null
  ]);
}

export async function providerState(identityId: string): Promise<Record<string, unknown>> {
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const result = await db.query<{ state: Record<string, unknown> }>(`SELECT state FROM ${schema}.social_provider_state WHERE identity_id=$1`, [identityId]);
  return asObject(result.rows[0]?.state);
}

export async function saveProviderState(identityId: string, state: Record<string, unknown>, error: string | null = null, nextSeconds = 60, pollStartedAt = new Date()): Promise<void> {
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  await db.query(`
    INSERT INTO ${schema}.social_provider_state(identity_id,state,failure_count,next_check_at,last_success_at,last_error,wake_requested,updated_at)
    VALUES($1,$2::jsonb,CASE WHEN $3::TEXT IS NULL THEN 0 ELSE 1 END,NOW()+($4*INTERVAL '1 second'),CASE WHEN $3::TEXT IS NULL THEN NOW() ELSE NULL END,$3,FALSE,NOW())
    ON CONFLICT(identity_id) DO UPDATE SET
      state=EXCLUDED.state,
      failure_count=CASE WHEN $3::TEXT IS NULL THEN 0 ELSE ${schema}.social_provider_state.failure_count+1 END,
      next_check_at=CASE WHEN ${schema}.social_provider_state.wake_requested AND ${schema}.social_provider_state.updated_at>$5 THEN NOW() ELSE EXCLUDED.next_check_at END,
      last_success_at=CASE WHEN $3::TEXT IS NULL THEN NOW() ELSE ${schema}.social_provider_state.last_success_at END,
      last_error=$3,
      wake_requested=${schema}.social_provider_state.wake_requested AND ${schema}.social_provider_state.updated_at>$5,
      updated_at=NOW()
  `, [identityId, JSON.stringify(state), error, nextSeconds, pollStartedAt]);
  await db.query(`UPDATE ${schema}.social_identities SET status=CASE WHEN $2::TEXT IS NULL THEN 'connected' ELSE 'attention' END,updated_at=NOW() WHERE identity_id=$1`, [identityId, error]);
}

export async function recordSocialEvent(identityId: string, event: NormalizedSocialEvent): Promise<{ eventId: string; created: boolean }> {
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const result = await db.query<{ event_id: string }>(`
    INSERT INTO ${schema}.social_events(identity_id,provider,event_type,external_id,title,content_url,thumbnail_url,payload,observed_at,source)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,COALESCE($9::timestamptz,NOW()),$10)
    ON CONFLICT(identity_id,event_type,external_id) DO NOTHING
    RETURNING event_id::TEXT
  `, [identityId,event.provider,event.eventType,event.externalId,event.title,event.contentUrl,event.thumbnailUrl ?? null,JSON.stringify(event.variables),event.publishedAt ?? null,event.source ?? "polling"]);
  if (result.rows[0]) return { eventId: result.rows[0].event_id, created: true };
  const existing = await db.query<{ event_id: string }>(`SELECT event_id::TEXT FROM ${schema}.social_events WHERE identity_id=$1 AND event_type=$2 AND external_id=$3`, [identityId,event.eventType,event.externalId]);
  return { eventId: existing.rows[0]!.event_id, created: false };
}

export async function enqueueEventDeliveries(identityId: string, eventId: string): Promise<number> {
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const result = await db.query(`
    INSERT INTO ${schema}.social_deliveries(event_id,guild_account_id,event_config_id,destination_id,status)
    SELECT $2,ga.guild_account_id,ec.event_config_id,d.destination_id,'pending'
    FROM ${schema}.social_guild_accounts ga
    JOIN ${schema}.social_event_configs ec ON ec.guild_account_id=ga.guild_account_id
    JOIN ${schema}.social_event_destinations d ON d.event_config_id=ec.event_config_id
    JOIN ${schema}.social_events e ON e.event_id=$2
    WHERE ga.identity_id=$1 AND ga.enabled=TRUE AND ec.enabled=TRUE AND d.enabled=TRUE AND ec.event_type=e.event_type
      AND NOT EXISTS (
        SELECT 1 FROM ${schema}.social_deliveries old
        WHERE old.event_id=$2 AND old.destination_id=d.destination_id
      )
    ON CONFLICT(event_id,destination_id) DO NOTHING
  `, [identityId,eventId]);
  return result.rowCount ?? 0;
}

export async function listPendingDeliveries(limit: number): Promise<Record<string, any>[]> {
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const result = await db.query<Record<string, any>>(`
    WITH eligible AS (SELECT
      ROW_NUMBER() OVER (PARTITION BY ga.guild_id ORDER BY d.created_at,d.delivery_id) AS guild_position,
      d.created_at,
      d.delivery_id::TEXT,d.destination_id::TEXT,d.attempt_count,
      ga.guild_id::TEXT,ga.guild_account_id::TEXT,
      dest.channel_id::TEXT,dest.template_override,dest.mention_role_ids::TEXT[] AS mention_role_ids,
      dest.mention_user_ids::TEXT[] AS mention_user_ids,dest.mention_everyone,dest.mention_here,
      ec.template_payload,ec.cooldown_seconds,
      e.event_id::TEXT,e.provider,e.event_type,e.external_id,e.title,e.content_url,e.thumbnail_url,e.payload,e.observed_at,
      i.display_name,i.handle,i.profile_url,i.avatar_url
    FROM ${schema}.social_deliveries d
    JOIN ${schema}.social_guild_accounts ga ON ga.guild_account_id=d.guild_account_id
    JOIN ${schema}.social_event_configs ec ON ec.event_config_id=d.event_config_id
    JOIN ${schema}.social_event_destinations dest ON dest.destination_id=d.destination_id
    JOIN ${schema}.social_events e ON e.event_id=d.event_id
    JOIN ${schema}.social_identities i ON i.identity_id=e.identity_id
    WHERE d.status='pending'
      AND ga.enabled=TRUE AND ec.enabled=TRUE AND dest.enabled=TRUE
      AND i.status IN ('connected','attention')
      AND (ec.cooldown_seconds=0 OR NOT EXISTS (
        SELECT 1 FROM ${schema}.social_deliveries prior
        WHERE prior.destination_id=d.destination_id
          AND prior.status IN ('queued','completed')
          AND COALESCE(prior.completed_at,prior.queued_at) > NOW() - (ec.cooldown_seconds * INTERVAL '1 second')
      ))
    ) SELECT * FROM eligible
    ORDER BY guild_position,created_at,delivery_id::BIGINT
    LIMIT $1
  `, [limit]);
  return result.rows;
}

export async function queueDelivery(deliveryId: string, embedActionId: string): Promise<void> {
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  await db.query(`UPDATE ${schema}.social_deliveries SET status='queued',embed_action_id=$2,attempt_count=attempt_count+1,queued_at=NOW(),updated_at=NOW() WHERE delivery_id=$1 AND status='pending'`, [deliveryId,embedActionId]);
}

/** Claim and enqueue together: a crash cannot leave an untracked Discord publication. */
export async function queueRenderedDelivery(deliveryId: string, input: {guildId:string;channelId:string;payload:Record<string,unknown>}): Promise<boolean> {
  const db = getDatabasePool(), schema = schemaIdentifier(), client = await db.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(`SELECT d.delivery_id FROM ${schema}.social_deliveries d
      JOIN ${schema}.social_guild_accounts ga ON ga.guild_account_id=d.guild_account_id
      JOIN ${schema}.social_event_configs ec ON ec.event_config_id=d.event_config_id
      JOIN ${schema}.social_event_destinations dest ON dest.destination_id=d.destination_id
      WHERE d.delivery_id=$1 AND d.status='pending' AND ga.guild_id=$2 AND dest.channel_id=$3
        AND ga.enabled=TRUE AND ec.enabled=TRUE AND dest.enabled=TRUE
        AND (ec.cooldown_seconds=0 OR NOT EXISTS (SELECT 1 FROM ${schema}.social_deliveries prior
          WHERE prior.destination_id=d.destination_id AND prior.status IN ('queued','completed')
          AND COALESCE(prior.completed_at,prior.queued_at)>NOW()-(ec.cooldown_seconds*INTERVAL '1 second')))
      FOR UPDATE OF d SKIP LOCKED`, [deliveryId,input.guildId,input.channelId]);
    if (!claimed.rows.length) { await client.query("ROLLBACK"); return false; }
    const actionId = await createEmbedAction(client, {...input,actorId:null});
    await client.query(`UPDATE ${schema}.social_deliveries SET status='queued',embed_action_id=$2,attempt_count=attempt_count+1,error_message=NULL,queued_at=NOW(),updated_at=NOW() WHERE delivery_id=$1`, [deliveryId,actionId]);
    await client.query("COMMIT");
    return true;
  } catch (error) { await client.query("ROLLBACK").catch(()=>undefined); throw error; }
  finally { client.release(); }
}

export async function skipDelivery(deliveryId: string, reason: string): Promise<void> {
  await getDatabasePool().query(`UPDATE ${schemaIdentifier()}.social_deliveries SET status='skipped',error_message=$2,updated_at=NOW() WHERE delivery_id=$1 AND status='pending'`, [deliveryId,reason]);
}

export async function saveRefreshedSocialTokens(identity: SocialPollIdentity, access: string, refresh: string, expires: Date | null): Promise<void> {
  const { encryptSocialSecret } = await import("./crypto.js");
  await getDatabasePool().query(`UPDATE ${schemaIdentifier()}.social_identities SET access_token_encrypted=$2,refresh_token_encrypted=$3,token_expires_at=$4,updated_at=NOW() WHERE identity_id=$1 AND access_token_encrypted IS NOT DISTINCT FROM $5`,
    [identity.identityId,encryptSocialSecret(access),refresh?encryptSocialSecret(refresh):null,expires,identity.accessTokenEncrypted]);
}

export async function failDelivery(deliveryId: string, error: string): Promise<void> {
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  await db.query(`UPDATE ${schema}.social_deliveries SET status='failed',attempt_count=attempt_count+1,error_message=$2,updated_at=NOW() WHERE delivery_id=$1 AND status='pending'`, [deliveryId,error.slice(0,1000)]);
}


export async function requeueRetryableDeliveries(maxRetries: number): Promise<number> {
  if (!(await socialSchemaReady())) return 0;
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const retries = Math.max(1, Math.min(maxRetries, 10));
  const result = await db.query(`
    UPDATE ${schema}.social_deliveries d
    SET status='pending', embed_action_id=NULL, error_message=NULL, updated_at=NOW()
    FROM ${schema}.social_event_destinations dest, ${schema}.social_event_configs ec, ${schema}.social_guild_accounts ga
    WHERE d.status='failed'
      AND d.attempt_count <= $1
      AND d.destination_id=dest.destination_id AND dest.enabled=TRUE
      AND d.event_config_id=ec.event_config_id AND ec.enabled=TRUE
      AND d.guild_account_id=ga.guild_account_id AND ga.enabled=TRUE
      AND d.updated_at <= NOW() - (LEAST(1800, 30 * POWER(2, GREATEST(d.attempt_count-1,0))) * INTERVAL '1 second')
  `, [retries]);
  return result.rowCount ?? 0;
}

export async function reconcileDeliveries(): Promise<void> {
  if (!(await socialSchemaReady())) return;
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  await db.query(`UPDATE ${schema}.social_oauth_sessions SET status='failed',error_code='SOCIAL_OAUTH_PROCESSING_TIMEOUT',code_verifier_encrypted=NULL,updated_at=NOW()
    WHERE status='processing' AND updated_at<NOW()-($1*INTERVAL '1 second')`,[socialRuntime.processingStaleSeconds]);
  // A timed-out send has an uncertain result: flag it for review instead of duplicating it.
  await db.query(`UPDATE ${schema}.embed_actions ea SET status='failed',error_message='SOCIAL_PROCESSING_TIMEOUT: comprobar Discord antes de reenviar',completed_at=NOW(),updated_at=NOW()
    WHERE ea.status='processing' AND ea.updated_at < NOW()-($1*INTERVAL '1 second')
      AND EXISTS (SELECT 1 FROM ${schema}.social_deliveries d WHERE d.embed_action_id=ea.id AND d.status='queued')`, [socialRuntime.processingStaleSeconds]);
  await db.query(`
    UPDATE ${schema}.social_deliveries d
    SET status=CASE WHEN ea.status='completed' THEN 'completed' WHEN ea.status='failed' THEN 'failed' ELSE d.status END,
        error_message=CASE WHEN ea.status='failed' THEN ea.error_message ELSE d.error_message END,
        attempt_count=CASE WHEN ea.error_message LIKE 'SOCIAL_PROCESSING_TIMEOUT:%' THEN $1 ELSE d.attempt_count END,
        completed_at=CASE WHEN ea.status='completed' THEN COALESCE(ea.completed_at,NOW()) ELSE d.completed_at END,
        updated_at=NOW()
    FROM ${schema}.embed_actions ea
    WHERE d.embed_action_id=ea.id AND d.status='queued' AND ea.status IN ('completed','failed')
  `, [socialRuntime.maxRetries+1]);
}

export async function recentSocialActivity(guildId: string, limit=30): Promise<Record<string, unknown>[]> {
  await requireSocialSchema();
  const db = getDatabasePool();
  const schema = schemaIdentifier();
  const rows = await db.query<Record<string, any>>(`
    SELECT d.delivery_id::TEXT,d.status,d.error_message,d.created_at,d.completed_at,
           e.provider,e.event_type,e.title,e.content_url,
           i.display_name,i.handle,dest.channel_id::TEXT,gc.name AS channel_name
    FROM ${schema}.social_deliveries d
    JOIN ${schema}.social_guild_accounts ga ON ga.guild_account_id=d.guild_account_id
    JOIN ${schema}.social_event_destinations dest ON dest.destination_id=d.destination_id
    JOIN ${schema}.social_events e ON e.event_id=d.event_id
    JOIN ${schema}.social_identities i ON i.identity_id=e.identity_id
    LEFT JOIN ${schema}.guild_channels gc ON gc.guild_id=ga.guild_id AND gc.channel_id=dest.channel_id
    WHERE ga.guild_id=$1
    ORDER BY d.delivery_id DESC LIMIT $2
  `,[guildId,Math.max(1,Math.min(limit,100))]);
  return rows.rows.map(r=>({deliveryId:String(r.delivery_id),status:r.status,errorMessage:r.error_message,createdAt:iso(r.created_at),completedAt:iso(r.completed_at),provider:r.provider,eventType:r.event_type,title:r.title,contentUrl:r.content_url,accountName:r.display_name,handle:r.handle,channelId:String(r.channel_id),channelName:r.channel_name}));
}

export async function createEmbedAction(client: PoolClient | ReturnType<typeof getDatabasePool>, input: { guildId:string; actorId:string|null; channelId:string; payload:Record<string,unknown> }): Promise<string> {
  const schema = schemaIdentifier();
  const result = await client.query<{id:string}>(`
    INSERT INTO ${schema}.embed_actions(guild_id,actor_id,channel_id,payload,status,created_at,updated_at)
    VALUES($1,$2,$3,$4::jsonb,'pending',NOW(),NOW()) RETURNING id::TEXT
  `,[input.guildId,input.actorId,input.channelId,JSON.stringify(input.payload)]);
  return result.rows[0]!.id;
}
