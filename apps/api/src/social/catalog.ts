export type SocialProviderKey = "twitch" | "youtube" | "tiktok" | "kick" | "instagram" | "facebook" | "x";
export type SocialEventType = "stream_online" | "new_video" | "new_short" | "new_clip" | "new_post" | "new_reel";

export type SocialEventDefinition = {
  key: SocialEventType;
  label: string;
  actionLabel: string;
  kind: "stream" | "video" | "clip" | "post";
  defaultCooldownSeconds: number;
};

export type SocialProviderDefinition = {
  key: SocialProviderKey;
  name: string;
  short: string;
  connectionMode: "api" | "oauth";
  workerMode: "poll" | "hybrid";
  description: string;
  events: readonly SocialEventDefinition[];
  color: string;
};

const streamOnline: SocialEventDefinition = {
  key: "stream_online",
  label: "Inicio de directo",
  actionLabel: "VER STREAM",
  kind: "stream",
  defaultCooldownSeconds: 7200
};
const newVideo: SocialEventDefinition = { key: "new_video", label: "Nuevo video", actionLabel: "VER VIDEO", kind: "video", defaultCooldownSeconds: 0 };
const newShort: SocialEventDefinition = { key: "new_short", label: "Nuevo Short", actionLabel: "VER SHORT", kind: "video", defaultCooldownSeconds: 0 };
const newClip: SocialEventDefinition = { key: "new_clip", label: "Nuevo clip", actionLabel: "VER CLIP", kind: "clip", defaultCooldownSeconds: 0 };
const newPost: SocialEventDefinition = { key: "new_post", label: "Nueva publicación", actionLabel: "VER PUBLICACIÓN", kind: "post", defaultCooldownSeconds: 0 };
const newReel: SocialEventDefinition = { key: "new_reel", label: "Nuevo Reel", actionLabel: "VER REEL", kind: "video", defaultCooldownSeconds: 0 };

export const SOCIAL_PROVIDERS: readonly SocialProviderDefinition[] = [
  { key: "twitch", name: "Twitch", short: "TW", connectionMode: "api", workerMode: "hybrid", description: "Directos y clips del creador.", events: [streamOnline, newClip], color: "#9146FF" },
  { key: "youtube", name: "YouTube", short: "YT", connectionMode: "api", workerMode: "hybrid", description: "Directos, videos y Shorts.", events: [streamOnline, newVideo, newShort], color: "#FF0033" },
  { key: "tiktok", name: "TikTok", short: "TT", connectionMode: "oauth", workerMode: "poll", description: "Videos públicos de TikTok con autorización oficial.", events: [newVideo], color: "#FE2C55" },
  { key: "kick", name: "Kick", short: "KI", connectionMode: "oauth", workerMode: "hybrid", description: "Directos de Kick con API oficial y polling de respaldo.", events: [streamOnline], color: "#53FC18" },
  { key: "instagram", name: "Instagram", short: "IG", connectionMode: "oauth", workerMode: "poll", description: "Publicaciones y Reels de cuentas profesionales autorizadas.", events: [newReel, newPost], color: "#E1306C" },
  { key: "facebook", name: "Facebook", short: "FB", connectionMode: "oauth", workerMode: "hybrid", description: "Directos, videos, Reels y publicaciones de Páginas administradas.", events: [streamOnline, newVideo, newReel, newPost], color: "#1877F2" },
  { key: "x", name: "X", short: "X", connectionMode: "oauth", workerMode: "poll", description: "Posts públicos originales y citas; sin respuestas ni reposts.", events: [newPost], color: "#FFFFFF" }
] as const;

export const SOCIAL_PROVIDER_MAP = new Map(SOCIAL_PROVIDERS.map((provider) => [provider.key, provider] as const));

export function assertSocialProvider(value: string): SocialProviderKey {
  return requireSocialProvider(value).key;
}

export function assertSocialEvent(value: string): SocialEventType {
  const key = value.trim() as SocialEventType;
  if (!["stream_online","new_video","new_short","new_clip","new_post","new_reel"].includes(key)) {
    throw Object.assign(new Error("Evento social no compatible."), { statusCode: 400, code: "SOCIAL_EVENT_UNSUPPORTED" });
  }
  return key;
}

export const SOCIAL_PROVIDER_DEFINITIONS = Object.fromEntries(SOCIAL_PROVIDERS.map((provider) => [provider.key, provider])) as Record<SocialProviderKey, SocialProviderDefinition>;

export function requireSocialProvider(value: string): SocialProviderDefinition {
  const provider = SOCIAL_PROVIDER_MAP.get(value.trim().toLowerCase() as SocialProviderKey);
  if (!provider) throw Object.assign(new Error("Plataforma social no compatible."), { statusCode: 400, code: "SOCIAL_PROVIDER_UNSUPPORTED" });
  return provider;
}

export function requireSocialEvent(providerKey: string, eventType: string): SocialEventDefinition {
  const provider = requireSocialProvider(providerKey);
  const event = provider.events.find((item) => item.key === eventType);
  if (!event) throw Object.assign(new Error("Ese evento no está disponible para la plataforma."), { statusCode: 400, code: "SOCIAL_EVENT_UNSUPPORTED" });
  return event;
}

export type SocialTemplatePayload = {
  content?: string;
  title?: string;
  description?: string;
  color?: string;
  author?: string;
  footer?: string;
  image?: string;
  thumbnail?: string;
  timestamp?: boolean;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  embedButtons?: Array<{ type: "link" | "channel"; label: string; url?: string; channelId?: string; emoji?: string }>;
  reactions?: string[];
  showServerAuthor?: boolean;
};

export function defaultSocialTemplate(providerValue: SocialProviderDefinition | SocialProviderKey, eventValue: SocialEventDefinition | SocialEventType): SocialTemplatePayload {
  const provider = typeof providerValue === "string" ? requireSocialProvider(providerValue) : providerValue;
  const event = typeof eventValue === "string" ? requireSocialEvent(provider.key, eventValue) : eventValue;
  let title: string;
  let description: string;
  if (event.kind === "stream") {
    title = provider.key === "youtube" ? "🔴 {creator} está EN DIRECTO" : "🟢 {creator} está EN VIVO";
    description = "**{title}**\n\nEntra ahora al directo en {platform}.";
  } else if (event.key === "new_short") {
    title = "📱 {creator} publicó un nuevo Short";
    description = "**{title}**\n\nNuevo contenido disponible en {platform}.";
  } else if (event.kind === "clip") {
    title = "✂ {creator} publicó un nuevo clip";
    description = "**{title}**\n\nNuevo clip disponible en {platform}.";
  } else if (event.kind === "video") {
    title = "▶ {creator} publicó un nuevo video";
    description = "**{title}**\n\nNuevo contenido disponible en {platform}.";
  } else {
    title = "✦ Nueva publicación de {creator}";
    description = "**{title}**\n\nDisponible ahora en {platform}.";
  }

  return {
    content: "",
    title,
    description,
    color: provider.color,
    author: "VEXEN CONTROL · {platform}",
    footer: "VEXEN CONTROL · SOCIAL",
    image: "{thumbnail}",
    thumbnail: "",
    timestamp: true,
    fields: [],
    embedButtons: [{ type: "link", label: event.actionLabel, url: "{link}", emoji: event.kind === "post" ? "↗" : "▶" }],
    reactions: [],
    showServerAuthor: false
  };
}

export type SocialVariableDescriptor = { key: string; label: string; group: "social" | "discord"; providers?: readonly SocialProviderKey[]; events?: readonly SocialEventType[] };

export const SOCIAL_VARIABLES: readonly SocialVariableDescriptor[] = [
  { key: "creator", label: "Nombre del creador", group: "social" },
  { key: "account_handle", label: "Usuario / handle", group: "social" },
  { key: "account_avatar", label: "Avatar de la cuenta", group: "social" },
  { key: "profile_url", label: "URL del perfil", group: "social" },
  { key: "platform", label: "Plataforma", group: "social" },
  { key: "event", label: "Nombre del evento", group: "social" },
  { key: "title", label: "Título del contenido", group: "social" },
  { key: "link", label: "Enlace directo", group: "social" },
  { key: "thumbnail", label: "Miniatura / imagen", group: "social" },
  { key: "published_at", label: "Fecha de publicación", group: "social" },
  { key: "game", label: "Juego / categoría", group: "social", providers: ["twitch", "kick"] },
  { key: "viewer_count", label: "Espectadores", group: "social", providers: ["twitch", "kick"], events: ["stream_online"] },
  { key: "started_at", label: "Inicio del directo", group: "social", providers: ["twitch", "kick", "youtube"], events: ["stream_online"] },
  { key: "concurrent_viewers", label: "Espectadores simultáneos", group: "social", providers: ["youtube"], events: ["stream_online"] },
  { key: "duration", label: "Duración", group: "social", providers: ["twitch", "tiktok"] },
  { key: "view_count", label: "Visualizaciones", group: "social", providers: ["twitch"], events: ["new_clip"] },
  { key: "text", label: "Texto original", group: "social", providers: ["instagram", "facebook", "x"] },
  { key: "is_quote", label: "Es una cita", group: "social", providers: ["x"], events: ["new_post"] },
  { key: "server_name", label: "Nombre del servidor", group: "discord" },
  { key: "server_id", label: "ID del servidor", group: "discord" },
  { key: "server_icon", label: "Icono del servidor", group: "discord" },
  { key: "channel_id", label: "ID del canal destino", group: "discord" },
  { key: "channel", label: "Mención del canal destino", group: "discord" }
] as const;

export function variablesFor(providerKey: SocialProviderKey, eventType: SocialEventType): SocialVariableDescriptor[] {
  return SOCIAL_VARIABLES.filter((item) => (!item.providers || item.providers.includes(providerKey)) && (!item.events || item.events.includes(eventType)));
}

export function renderTemplateValue<T>(input: T, variables: Record<string, string>): T {
  if (typeof input === "string") {
    return input.replace(/\{([a-z0-9_]+)\}/gi, (match, key: string) => variables[key] ?? match) as T;
  }
  if (Array.isArray(input)) return input.map((item) => renderTemplateValue(item, variables)) as T;
  if (input && typeof input === "object") {
    return Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([key, value]) => [key, renderTemplateValue(value, variables)])) as T;
  }
  return input;
}
