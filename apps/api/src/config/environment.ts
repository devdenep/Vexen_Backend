import dotenv from "dotenv";

dotenv.config();

const parsedPort = Number.parseInt(
  process.env.API_PORT ??
    process.env.PORT ??
    "3001",
  10
);

if (
  !Number.isInteger(parsedPort) ||
  parsedPort < 1 ||
  parsedPort > 65535
) {
  throw new Error(
    "API_PORT/PORT debe contener un puerto válido."
  );
}

function requireEnvironmentVariable(
  name: string
): string {
  const value =
    process.env[name]?.trim();

  if (!value) {
    throw new Error(
      `${name} no está configurado.`
    );
  }

  return value;
}

const botHeartbeatSecret =
  requireEnvironmentVariable(
    "BOT_HEARTBEAT_SECRET"
  );

const discordClientId =
  requireEnvironmentVariable(
    "DISCORD_CLIENT_ID"
  );

const discordClientSecret =
  requireEnvironmentVariable(
    "DISCORD_CLIENT_SECRET"
  );

const discordRedirectUri =
  requireEnvironmentVariable(
    "DISCORD_REDIRECT_URI"
  );

const sessionSecret =
  requireEnvironmentVariable(
    "SESSION_SECRET"
  );

const devId = process.env.DEV_ID?.trim() || "";
if (devId && !/^\d{16,20}$/.test(devId)) {
  throw new Error("DEV_ID debe contener un Discord User ID válido.");
}
const supportIds = (process.env.SUPPORT_IDS ?? "")
  .split(",")
  .map(value => value.trim())
  .filter(Boolean);
for (const supportId of supportIds) {
  if (!/^\d{16,20}$/.test(supportId)) {
    throw new Error("SUPPORT_IDS debe contener Discord User IDs separados por comas.");
  }
}
if (devId && supportIds.includes(devId)) {
  throw new Error("DEV_ID no debe aparecer también en SUPPORT_IDS.");
}

// Retained for old optional bootstrap scripts, never required for customer guild operations.
const mainGuildId = process.env.MAIN_GUILD_ID?.trim() || "";
const apiAllowedOrigins = process.env.API_ALLOWED_ORIGINS?.split(",").map(value=>value.trim()).filter(Boolean);
if(apiAllowedOrigins)for(const origin of apiAllowedOrigins){
  try{if(new URL(origin).origin!==origin)throw new Error();}
  catch{throw new Error("API_ALLOWED_ORIGINS debe contener orígenes separados por coma, sin rutas.");}
}

let parsedRedirectUri: URL;

try {
  parsedRedirectUri =
    new URL(discordRedirectUri);
} catch {
  throw new Error(
    "DISCORD_REDIRECT_URI no contiene una URL válida."
  );
}

if (
  parsedRedirectUri.protocol !== "http:" &&
  parsedRedirectUri.protocol !== "https:"
) {
  throw new Error(
    "DISCORD_REDIRECT_URI debe utilizar HTTP o HTTPS."
  );
}

export const environment =
  Object.freeze({
    nodeEnv:
      process.env.NODE_ENV?.trim() ||
      "development",

    host:
      process.env.API_HOST?.trim() ||
      "127.0.0.1",

    port: parsedPort,

    desktopOrigin:
      process.env.DESKTOP_ORIGIN?.trim() ||
      "http://localhost:5173",

    apiAllowedOrigins,

    botHeartbeatSecret,

    discordClientId,
    discordClientSecret,
    discordRedirectUri,
    sessionSecret,
    mainGuildId,
    devId,
    supportIds: Object.freeze([...new Set(supportIds)]),

    purchaseUrl: process.env.VEXEN_PURCHASE_URL?.trim() || "https://vexen.info",
    controlUrl: process.env.VEXEN_CONTROL_URL?.trim() || "https://vexen.info",
    supportUrl: process.env.VEXEN_SUPPORT_URL?.trim() || "https://vexen.info",
    guideUrl: process.env.VEXEN_GUIDE_URL?.trim() || "https://vexen.info/es/vexen/guia",
    infoUrl: process.env.VEXEN_INFO_URL?.trim() || "https://vexen.info/es/vexen/informacion",
    privacyUrl: process.env.VEXEN_PRIVACY_URL?.trim() || "https://vexen.info/es/vexen/privacidad",
    termsUrl: process.env.VEXEN_TERMS_URL?.trim() || "https://vexen.info/es/vexen/condiciones",
    botInviteUrl: process.env.VEXEN_BOT_INVITE_URL?.trim() || "https://vexen.info"
  });