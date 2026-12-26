import type { SocialEventType, SocialProviderKey } from "./catalog.js";

export type SocialIdentity = {
  identityId: string;
  provider: SocialProviderKey;
  externalAccountId: string;
  handle: string | null;
  displayName: string;
  profileUrl: string | null;
  avatarUrl: string | null;
  connectionMode: "oauth" | "app_credentials" | "api_key";
  status: "connected" | "attention" | "disconnected" | "revoked";
  tokenExpiresAt: string | null;
  scopes: string[];
  metadata: Record<string, unknown>;
};

export type SocialGuildAccount = {
  guildAccountId: string;
  guildId: string;
  enabled: boolean;
  label: string | null;
  identity: SocialIdentity;
  events: SocialEventConfig[];
  createdAt: string;
  updatedAt: string;
};

export type SocialDestination = {
  destinationId: string;
  eventConfigId: string;
  channelId: string;
  channelName: string | null;
  enabled: boolean;
  templateOverride: Record<string, unknown> | null;
  mentionRoleIds: string[];
  mentionUserIds: string[];
  mentionEveryone: boolean;
  mentionHere: boolean;
};

export type SocialEventConfig = {
  eventConfigId: string;
  guildAccountId: string;
  eventType: SocialEventType;
  enabled: boolean;
  cooldownSeconds: number;
  templatePayload: Record<string, unknown> | null;
  destinations: SocialDestination[];
};

export type NormalizedSocialEvent = {
  provider: SocialProviderKey;
  eventType: SocialEventType;
  externalId: string;
  title: string;
  contentUrl: string;
  thumbnailUrl?: string | null;
  publishedAt?: string | null;
  source?: string;
  variables: Record<string, unknown>;
};

export type SocialPollIdentity = SocialIdentity & {
  accessTokenEncrypted: string | null;
  refreshTokenEncrypted: string | null;
};
