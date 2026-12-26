import { SOCIAL_PROVIDERS } from "./catalog.js";
import { providerAppConfig, socialCallback, socialRuntime } from "./config.js";

export function socialConfigurationReport() {
  const issues: string[] = [];
  const httpsUrl = (value: string, name: string, originOnly = false) => {
    if (!value) { issues.push(`${name}: falta configurar la URL pública de la API.`); return; }
    try {
      const u = new URL(value);
      if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash ||
          (u.port && u.port !== "443") || (originOnly && u.pathname !== "/")) {
        issues.push(`${name}: utiliza HTTPS en el puerto 443, sin credenciales, query ni fragmento${originOnly ? ", y sin ruta" : ""}.`);
      }
    } catch { issues.push(`${name}: URL inválida.`); }
  };
  if (process.env.SOCIAL_CALLBACK_BASE_URL?.trim() || socialRuntime.workerEnabled) httpsUrl(socialRuntime.callbackBaseUrl, "SOCIAL_CALLBACK_BASE_URL", true);
  if ((socialRuntime.workerEnabled || socialRuntime.tokenEncryptionKey) && socialRuntime.tokenEncryptionKey.length < 32)
    issues.push("SOCIAL_TOKEN_ENCRYPTION_KEY: utiliza al menos 32 caracteres generados criptográficamente.");
  const providers = SOCIAL_PROVIDERS.map(p => {
    const c = providerAppConfig(p.key);
    if (c.redirectUri && c.configured) httpsUrl(c.redirectUri, `${p.key}: redirect OAuth`);
    if (c.configured && c.redirectUri && socialRuntime.tokenEncryptionKey.length < 32)
      issues.push(`${p.key}: falta SOCIAL_TOKEN_ENCRYPTION_KEY para almacenar tokens OAuth.`);
    if (Boolean(c.clientId) !== Boolean(c.clientSecret)) issues.push(`${p.key}: configura Client ID y Client Secret juntos.`);
    return { provider: p.key, configured: c.configured, oauthCallback: c.redirectUri || null };
  });
  const enabled = [
    [socialRuntime.twitchEventSubEnabled, "twitch", "TWITCH_EVENTSUB_ENABLED"],
    [socialRuntime.youtubeWebSubEnabled, "youtube", "YOUTUBE_WEBSUB_ENABLED"],
    [socialRuntime.kickWebhookEnabled, "kick", "KICK_WEBHOOK_ENABLED"],
    [socialRuntime.facebookWebhookEnabled, "facebook", "FACEBOOK_WEBHOOK_ENABLED"]
  ] as const;
  for (const [on, provider, flag] of enabled) if (on) {
    if (!providerAppConfig(provider).configured) issues.push(`${flag}: faltan credenciales de ${provider}.`);
    httpsUrl(socialRuntime.callbackBaseUrl, `${flag}: callback base`, true);
  }
  if (socialRuntime.twitchEventSubEnabled && !/^[\x20-\x7E]{10,100}$/.test(socialRuntime.twitchEventSubSecret))
    issues.push("TWITCH_EVENTSUB_SECRET: requiere entre 10 y 100 caracteres ASCII imprimibles.");
  if (socialRuntime.facebookWebhookEnabled && socialRuntime.facebookWebhookVerifyToken.length < 32)
    issues.push("FACEBOOK_WEBHOOK_VERIFY_TOKEN: requiere al menos 32 caracteres.");
  return { valid: issues.length === 0, issues, workerEnabled: socialRuntime.workerEnabled,
    providers, webhooks: Object.fromEntries(([
      ["twitch", "/api/social/webhooks/twitch/eventsub"], ["youtube", "/api/social/webhooks/youtube"],
      ["kick", "/api/social/webhooks/kick"], ["facebook", "/api/social/webhooks/facebook"]
    ] as const).map(([name, path]) => [name, socialCallback(path)])) };
}

export function assertSocialConfiguration(): void {
  const report = socialConfigurationReport();
  if (!report.valid) throw new Error(`Configuración Social inválida:\n${report.issues.join("\n")}`);
}
