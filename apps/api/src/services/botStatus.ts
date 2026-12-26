export type BotStatus = {
  online: boolean;
  username: string | null;
  guildCount: number;
  latency: number | null;
  lastHeartbeat: string | null;
  intents: string[];
  permissions: string[];
};

let connectedGuildIds: Set<string> | null = null;
let botUserId: string | null = null;

export function getGuildBotPresence(guildId: string): { known: boolean; installed: boolean; botUserId: string | null } {
  const known = getBotStatus().online && connectedGuildIds !== null;
  return { known, installed: known && Boolean(connectedGuildIds?.has(guildId)), botUserId };
}

const HEARTBEAT_TIMEOUT_MS = 20_000;

let botStatus: BotStatus = {
  online: false,
  username: null,
  guildCount: 0,
  latency: null,
  lastHeartbeat: null,
  intents: [],
  permissions: []
};

export function registerBotHeartbeat(input: {
  username: string;
  guildCount: number;
  guildIds?: string[];
  botUserId?: string;
  latency: number;
  intents?: string[];
  permissions?: string[];
}): BotStatus {
  connectedGuildIds = input.guildIds ? new Set(input.guildIds) : null;
  botUserId = input.botUserId ?? null;
  botStatus = {
    online: true,
    username: input.username,
    guildCount: input.guildCount,
    latency: input.latency,
    lastHeartbeat: new Date().toISOString(),
    intents: [...new Set(input.intents ?? [])],
    permissions: [...new Set(input.permissions ?? [])]
  };

  return getBotStatus();
}

export function getBotStatus(): BotStatus {
  const lastHeartbeatTime = botStatus.lastHeartbeat
    ? new Date(botStatus.lastHeartbeat).getTime()
    : 0;

  const heartbeatExpired =
    Date.now() - lastHeartbeatTime > HEARTBEAT_TIMEOUT_MS;

  if (heartbeatExpired) {
    return {
      ...botStatus,
      online: false
    };
  }

  return { ...botStatus };
}
