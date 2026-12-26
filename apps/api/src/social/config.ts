import "dotenv/config";
import type { SocialProviderKey } from "./catalog.js";

function bool(name: string, fallback = false): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (["true", "1", "yes", "on"].includes(raw)) return true;
  if (["false", "0", "no", "off"].includes(raw)) return false;
  throw new Error(`${name} debe ser true o false.`);
}
function integer(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (/^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= min && value <= max) return value;
  throw new Error(`${name} debe ser un entero entre ${min} y ${max}.`);
}
function env(name: string): string { return process.env[name]?.trim() ?? ""; }

function callbackBase(): string {
  const explicit = env("SOCIAL_CALLBACK_BASE_URL");
  if (explicit) return explicit.replace(/\/+$/, "");
  // Reuse the public API already serving Discord OAuth; never reuse its callback path.
  const discord = env("DISCORD_REDIRECT_URI");
  try { return discord ? new URL(discord).origin : ""; } catch { return ""; }
}

export function socialCallback(path: string): string {
  return socialRuntime.callbackBaseUrl ? `${socialRuntime.callbackBaseUrl}${path}` : "";
}

export type ProviderAppConfig = {
  configured: boolean;
  clientId: string;
  clientSecret: string;
  apiKey: string;
  redirectUri: string;
  scopes: string;
};

export const socialRuntime = Object.freeze({
  workerEnabled: bool("SOCIAL_WORKER_ENABLED", false),
  pollIntervalSeconds: integer("SOCIAL_POLL_INTERVAL_SECONDS", 60, 15, 3600),
  eventBatchSize: integer("SOCIAL_EVENT_BATCH_SIZE", 10, 1, 100),
  maxRetries: integer("SOCIAL_EVENT_MAX_RETRIES", 3, 1, 10),
  processingStaleSeconds: integer("SOCIAL_PROCESSING_STALE_SECONDS", 180, 60, 86400),
  callbackBaseUrl: callbackBase(),
  tokenEncryptionKey: env("SOCIAL_TOKEN_ENCRYPTION_KEY"),
  maxPagesPerCycle: integer("SOCIAL_MAX_PAGES_PER_CYCLE", 3, 1, 10),
  twitchEventSubEnabled: bool("TWITCH_EVENTSUB_ENABLED", false),
  twitchEventSubSecret: env("TWITCH_EVENTSUB_SECRET"),
  youtubeWebSubEnabled: bool("YOUTUBE_WEBSUB_ENABLED", false),
  youtubeWebSubLeaseSeconds: integer("YOUTUBE_WEBSUB_LEASE_SECONDS", 864000, 3600, 1209600),
  kickWebhookEnabled: bool("KICK_WEBHOOK_ENABLED", false),
  facebookWebhookEnabled: bool("FACEBOOK_WEBHOOK_ENABLED", false),
  facebookWebhookVerifyToken: env("FACEBOOK_WEBHOOK_VERIFY_TOKEN"),
  metaGraphVersion: env("META_GRAPH_VERSION") || "v26.0"
});

export function providerAppConfig(provider: SocialProviderKey): ProviderAppConfig {
  const callback = socialCallback;
  switch (provider) {
    case "twitch": return { configured: Boolean(env("TWITCH_CLIENT_ID") && env("TWITCH_CLIENT_SECRET")), clientId: env("TWITCH_CLIENT_ID"), clientSecret: env("TWITCH_CLIENT_SECRET"), apiKey: "", redirectUri: "", scopes: "" };
    case "youtube": return { configured: Boolean(env("YOUTUBE_API_KEY")), clientId: "", clientSecret: "", apiKey: env("YOUTUBE_API_KEY"), redirectUri: "", scopes: "" };
    case "tiktok": return { configured: Boolean(env("TIKTOK_CLIENT_KEY") && env("TIKTOK_CLIENT_SECRET") && (env("TIKTOK_REDIRECT_URI") || socialRuntime.callbackBaseUrl)), clientId: env("TIKTOK_CLIENT_KEY"), clientSecret: env("TIKTOK_CLIENT_SECRET"), apiKey: "", redirectUri: env("TIKTOK_REDIRECT_URI") || callback("/api/social/oauth/tiktok/callback"), scopes: env("TIKTOK_SCOPES") || "user.info.basic,user.info.profile,video.list" };
    case "kick": return { configured: Boolean(env("KICK_CLIENT_ID") && env("KICK_CLIENT_SECRET") && (env("KICK_REDIRECT_URI") || socialRuntime.callbackBaseUrl)), clientId: env("KICK_CLIENT_ID"), clientSecret: env("KICK_CLIENT_SECRET"), apiKey: "", redirectUri: env("KICK_REDIRECT_URI") || callback("/api/social/oauth/kick/callback"), scopes: env("KICK_SCOPES") || "user:read channel:read events:subscribe" };
    case "instagram": return { configured: Boolean(env("INSTAGRAM_CLIENT_ID") && env("INSTAGRAM_CLIENT_SECRET") && (env("INSTAGRAM_REDIRECT_URI") || socialRuntime.callbackBaseUrl)), clientId: env("INSTAGRAM_CLIENT_ID"), clientSecret: env("INSTAGRAM_CLIENT_SECRET"), apiKey: "", redirectUri: env("INSTAGRAM_REDIRECT_URI") || callback("/api/social/oauth/instagram/callback"), scopes: "instagram_business_basic" };
    case "facebook": {
      const clientId = env("FACEBOOK_CLIENT_ID") || env("META_CLIENT_ID");
      const clientSecret = env("FACEBOOK_CLIENT_SECRET") || env("META_CLIENT_SECRET");
      return { configured: Boolean(clientId && clientSecret && (env("FACEBOOK_REDIRECT_URI") || socialRuntime.callbackBaseUrl)), clientId, clientSecret, apiKey: "", redirectUri: env("FACEBOOK_REDIRECT_URI") || callback("/api/social/oauth/facebook/callback"), scopes: "pages_show_list,pages_read_engagement,pages_manage_metadata" };
    }
    case "x": return { configured: Boolean(env("X_CLIENT_ID") && env("X_CLIENT_SECRET") && (env("X_REDIRECT_URI") || socialRuntime.callbackBaseUrl)), clientId: env("X_CLIENT_ID"), clientSecret: env("X_CLIENT_SECRET"), apiKey: "", redirectUri: env("X_REDIRECT_URI") || callback("/api/social/oauth/x/callback"), scopes: "tweet.read users.read offline.access" };
  }
}
