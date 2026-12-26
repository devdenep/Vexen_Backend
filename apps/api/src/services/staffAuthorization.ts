import {
  getDatabasePool,
  getDatabaseSchema
} from "@vexmod/database";
import { environment } from "../config/environment.js";

type AuthorizationResult = {
  authorized: boolean;
  reason:
    | "guild_owner"
    | "developer"
    | "support"
    | "allowed_user"
    | "allowed_role"
    | "not_member"
    | "not_allowed";
  roleIds: string[];
};

export function isDeveloperUser(userId: string): boolean {
  return Boolean(environment.devId) && environment.devId === userId;
}

export function isSupportUser(userId: string): boolean {
  return environment.supportIds.includes(userId);
}

export function isPrivilegedUser(userId: string): boolean {
  return isDeveloperUser(userId) || isSupportUser(userId);
}

function schemaIdentifier(): string {
  const schema =
    getDatabaseSchema();

  return `"${schema.replaceAll('"', '""')}"`;
}

export async function authorizeStaffUser(
  guildId: string,
  userId: string
): Promise<AuthorizationResult> {
  if (isDeveloperUser(userId)) {
    return {
      authorized: true,
      reason: "developer",
      roleIds: []
    };
  }

  if (isSupportUser(userId)) {
    return {
      authorized: true,
      reason: "support",
      roleIds: []
    };
  }

  const database =
    getDatabasePool();

  const schema =
    schemaIdentifier();

  const memberResult =
    await database.query<{
      role_ids: string[];
    }>(
      `
        SELECT
          role_ids::TEXT[]
        FROM ${schema}.guild_members
        WHERE guild_id = $1
          AND user_id = $2
          AND bot = FALSE
        LIMIT 1
      `,
      [
        guildId,
        userId
      ]
    );

  const member =
    memberResult.rows[0];

  const ownerResult =
    await database.query<{
      owner_id: string | null;
    }>(
      `
        SELECT owner_id::TEXT AS owner_id
        FROM ${schema}.guild_profiles
        WHERE guild_id = $1
        LIMIT 1
      `,
      [guildId]
    );

  const roleIds =
    member?.role_ids ?? [];

  if (ownerResult.rows[0]?.owner_id === userId) {
    return {
      authorized: true,
      reason: "guild_owner",
      roleIds
    };
  }

  if (!member) {
    return {
      authorized: false,
      reason: "not_member",
      roleIds: []
    };
  }

  const directUserResult =
    await database.query(
      `
        SELECT 1
        FROM ${schema}.allowed_users
        WHERE guild_id = $1
          AND user_id = $2
        LIMIT 1
      `,
      [
        guildId,
        userId
      ]
    );

  if (
    (directUserResult.rowCount ?? 0) > 0
  ) {
    return {
      authorized: true,
      reason: "allowed_user",
      roleIds
    };
  }

  if (roleIds.length > 0) {
    const roleResult =
      await database.query(
        `
          SELECT 1
          FROM ${schema}.allowed_roles
          WHERE guild_id = $1
            AND role_id = ANY($2::BIGINT[])
          LIMIT 1
        `,
        [
          guildId,
          roleIds
        ]
      );

    if (
      (roleResult.rowCount ?? 0) > 0
    ) {
      return {
        authorized: true,
        reason: "allowed_role",
        roleIds
      };
    }
  }

  return {
    authorized: false,
    reason: "not_allowed",
    roleIds
  };
}
