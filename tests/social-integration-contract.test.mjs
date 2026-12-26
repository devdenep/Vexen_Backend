import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read=(file)=>fs.readFileSync(file,"utf8");
const migration=read("migrations/20261002_social_integrations.sql");
const catalog=read("apps/api/src/social/catalog.ts");
const routes=read("apps/api/src/routes/social.ts");
const webhooks=read("apps/api/src/routes/socialWebhooks.ts");
const store=read("apps/api/src/social/store.ts");
const worker=read("apps/api/src/social/worker.ts");
const providers=read("apps/api/src/social/providers.ts");
const config=read("apps/api/src/social/config.ts");
const permissions=read("apps/api/src/services/controlPermissions.ts");
const bot=read("apps/bot/src/modules/embedActions.ts");
const app=read("apps/api/src/app.ts");
const database=read("packages/database/src/index.ts");

const providersExpected=["twitch","youtube","tiktok","kick","instagram","facebook","x"];

test("social catalog exposes exactly the seven Society providers",()=>{
  for(const provider of providersExpected) assert.match(catalog,new RegExp(`key:\\s*"${provider}"`));
  assert.doesNotMatch(catalog,/key:\s*"threads"/);
});

test("schema separates reusable social identity from guild binding",()=>{
  assert.match(migration,/CREATE TABLE IF NOT EXISTS __SCHEMA__\.social_identities/);
  assert.match(migration,/UNIQUE\(provider, external_account_id\)/);
  assert.match(migration,/CREATE TABLE IF NOT EXISTS __SCHEMA__\.social_guild_accounts/);
  assert.match(migration,/UNIQUE\(guild_id, identity_id\)/);
  assert.match(store,/ON CONFLICT\(provider, external_account_id\)/);
});

test("events support multiple Discord destinations with per-destination template and mentions",()=>{
  assert.match(migration,/CREATE TABLE IF NOT EXISTS __SCHEMA__\.social_event_destinations/);
  assert.match(migration,/UNIQUE\(event_config_id, channel_id\)/);
  assert.match(migration,/template_override JSONB/);
  assert.match(migration,/mention_role_ids BIGINT\[\]/);
  assert.match(migration,/mention_user_ids BIGINT\[\]/);
  assert.match(routes,/events\/:eventType\/destinations/);
  assert.match(store,/INSERT INTO .*social_event_destinations/s);
});

test("social worker is opt-in and publishes through existing embed action queue",()=>{
  assert.match(config,/workerEnabled:\s*bool\("SOCIAL_WORKER_ENABLED", false\)/);
  assert.match(worker,/queueRenderedDelivery/);
  assert.match(worker,/enqueueEventDeliveries/);
  assert.match(worker,/requeueRetryableDeliveries\(socialRuntime\.maxRetries\)/);
  assert.match(bot,/mentionUsers\?: string\[\]/);
  assert.match(bot,/fields\?: Array/);
});

test("hybrid provider logic keeps webhook acceleration plus polling fallback",()=>{
  assert.match(config,/TWITCH_EVENTSUB_ENABLED/);
  assert.match(config,/YOUTUBE_WEBSUB_ENABLED/);
  assert.match(config,/KICK_WEBHOOK_ENABLED/);
  assert.match(config,/FACEBOOK_WEBHOOK_ENABLED/);
  assert.match(providers,/createTwitchStreamOnlineSubscription/);
  assert.match(providers,/subscribeYouTubeWebSub/);
  assert.match(providers,/subscribeKickLivestreamStatus/);
  assert.match(providers,/subscribeFacebookPage/);
  assert.match(worker,/pollProvider/);
});

test("public webhook routes verify signatures and wake registered global identities",()=>{
  assert.match(webhooks,/twitch-eventsub-message-signature/);
  assert.match(webhooks,/createHmac\("sha256",socialRuntime\.twitchEventSubSecret\)/);
  assert.match(webhooks,/kick-event-signature/);
  assert.match(webhooks,/RSA-SHA256/);
  assert.match(webhooks,/x-hub-signature-256/);
  assert.match(webhooks,/wakeSocialIdentity\("youtube"/);
  assert.match(webhooks,/wakeSocialIdentity\("facebook"/);
  assert.match(app,/register\(socialWebhookRoutes\)/);
});

test("subscription state is generic and not tied to one guild",()=>{
  assert.match(migration,/CREATE TABLE IF NOT EXISTS __SCHEMA__\.social_subscriptions/);
  assert.match(migration,/UNIQUE\(identity_id, kind\)/);
  assert.match(store,/listWebhookEligibleIdentities/);
  assert.match(store,/wakeSocialIdentity/);
});

test("all social permissions are explicit",()=>{
  for(const permission of ["social.view","social.accounts.manage","social.events.manage","social.templates.manage","social.destinations.manage","social.test","social.disconnect"]) assert.match(permissions,new RegExp(permission.replace(".","\\.")));
});

test("social migration is explicit and not auto-installed by database initialization",()=>{
  assert.doesNotMatch(database,/social_identities|social_event_destinations|20261002_social_integrations/);
  const apply=read("scripts/apply-social-schema.mjs");
  assert.match(apply,/--apply/);
  assert.match(apply,/--confirm/);
  assert.match(apply,/SOCIAL_SCHEMA/);
});
