-- VEXEN CONTROL · Redes sociales / multicuenta / multidestino
-- NO se ejecuta automáticamente. Aplicar únicamente con scripts/apply-social-schema.mjs --apply --confirm SOCIAL_SCHEMA.
-- __SCHEMA__ se sustituye por DATABASE_SCHEMA de forma segura en el script de aplicación.

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_identities (
  identity_id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('twitch','youtube','tiktok','kick','instagram','facebook','x')),
  external_account_id TEXT NOT NULL,
  handle TEXT,
  display_name TEXT NOT NULL,
  profile_url TEXT,
  avatar_url TEXT,
  connection_mode TEXT NOT NULL DEFAULT 'oauth' CHECK (connection_mode IN ('oauth','app_credentials','api_key')),
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','attention','disconnected','revoked')),
  access_token_encrypted TEXT,
  refresh_token_encrypted TEXT,
  token_expires_at TIMESTAMPTZ,
  scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(provider, external_account_id)
);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_guild_accounts (
  guild_account_id BIGSERIAL PRIMARY KEY,
  guild_id BIGINT NOT NULL,
  identity_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_identities(identity_id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  label TEXT,
  connected_by BIGINT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(guild_id, identity_id)
);
CREATE INDEX IF NOT EXISTS social_guild_accounts_guild_provider_idx
  ON __SCHEMA__.social_guild_accounts(guild_id, enabled, identity_id);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_templates (
  template_id BIGSERIAL PRIMARY KEY,
  guild_id BIGINT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('twitch','youtube','tiktok','kick','instagram','facebook','x')),
  event_type TEXT,
  name TEXT NOT NULL,
  template_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(guild_id, provider, event_type, name)
);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_event_configs (
  event_config_id BIGSERIAL PRIMARY KEY,
  guild_account_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_guild_accounts(guild_account_id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  cooldown_seconds INTEGER NOT NULL DEFAULT 0 CHECK (cooldown_seconds BETWEEN 0 AND 604800),
  template_id BIGINT REFERENCES __SCHEMA__.social_templates(template_id) ON DELETE SET NULL,
  template_payload JSONB,
  updated_by BIGINT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(guild_account_id, event_type)
);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_event_destinations (
  destination_id BIGSERIAL PRIMARY KEY,
  event_config_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_event_configs(event_config_id) ON DELETE CASCADE,
  channel_id BIGINT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  template_id BIGINT REFERENCES __SCHEMA__.social_templates(template_id) ON DELETE SET NULL,
  template_override JSONB,
  mention_role_ids BIGINT[] NOT NULL DEFAULT ARRAY[]::BIGINT[],
  mention_user_ids BIGINT[] NOT NULL DEFAULT ARRAY[]::BIGINT[],
  mention_everyone BOOLEAN NOT NULL DEFAULT FALSE,
  mention_here BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(event_config_id, channel_id)
);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_subscriptions (
  subscription_id BIGSERIAL PRIMARY KEY,
  identity_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_identities(identity_id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  external_subscription_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  callback_url TEXT,
  lease_expires_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(identity_id, kind)
);
CREATE INDEX IF NOT EXISTS social_subscriptions_status_idx
  ON __SCHEMA__.social_subscriptions(kind, status, updated_at);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_provider_state (
  identity_id BIGINT PRIMARY KEY REFERENCES __SCHEMA__.social_identities(identity_id) ON DELETE CASCADE,
  state JSONB NOT NULL DEFAULT '{}'::jsonb,
  failure_count INTEGER NOT NULL DEFAULT 0,
  next_check_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_success_at TIMESTAMPTZ,
  last_error TEXT,
  wake_requested BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_provider_seen (
  identity_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_identities(identity_id) ON DELETE CASCADE,
  event_family TEXT NOT NULL,
  external_id TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(identity_id, event_family, external_id)
);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_events (
  event_id BIGSERIAL PRIMARY KEY,
  identity_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_identities(identity_id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT,
  content_url TEXT NOT NULL,
  thumbnail_url TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source TEXT NOT NULL DEFAULT 'polling',
  UNIQUE(identity_id, event_type, external_id)
);
CREATE INDEX IF NOT EXISTS social_events_identity_observed_idx
  ON __SCHEMA__.social_events(identity_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_deliveries (
  delivery_id BIGSERIAL PRIMARY KEY,
  event_id BIGINT REFERENCES __SCHEMA__.social_events(event_id) ON DELETE CASCADE,
  guild_account_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_guild_accounts(guild_account_id) ON DELETE CASCADE,
  event_config_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_event_configs(event_config_id) ON DELETE CASCADE,
  destination_id BIGINT NOT NULL REFERENCES __SCHEMA__.social_event_destinations(destination_id) ON DELETE CASCADE,
  embed_action_id BIGINT REFERENCES __SCHEMA__.embed_actions(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','queued','completed','failed','skipped')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  queued_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(event_id, destination_id)
);
CREATE INDEX IF NOT EXISTS social_deliveries_status_idx
  ON __SCHEMA__.social_deliveries(status, created_at ASC);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_oauth_sessions (
  session_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  guild_id BIGINT NOT NULL,
  actor_id BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','page_selection','completed','failed','expired')),
  state_hash TEXT NOT NULL UNIQUE,
  code_verifier_encrypted TEXT,
  payload_encrypted TEXT,
  result_guild_account_id BIGINT REFERENCES __SCHEMA__.social_guild_accounts(guild_account_id) ON DELETE SET NULL,
  error_code TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Existing development schemas receive the same single-use OAuth claim contract.
ALTER TABLE __SCHEMA__.social_oauth_sessions DROP CONSTRAINT IF EXISTS social_oauth_sessions_status_check;
ALTER TABLE __SCHEMA__.social_oauth_sessions ADD CONSTRAINT social_oauth_sessions_status_check
  CHECK (status IN ('pending','processing','page_selection','completed','failed','expired'));
CREATE INDEX IF NOT EXISTS social_oauth_sessions_actor_idx
  ON __SCHEMA__.social_oauth_sessions(guild_id, actor_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS __SCHEMA__.social_worker_state (
  service_name TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'offline',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
