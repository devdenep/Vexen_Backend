import { getDatabasePool, getDatabaseSchema, getGuildLicenseState } from "@vexmod/database";
import { authorizeStaffUser, isPrivilegedUser } from "./staffAuthorization.js";
import { getGuildBotPresence } from "./botStatus.js";
function schemaIdentifier(): string { return `"${getDatabaseSchema().replaceAll('"','""')}"`; }

export async function canManageGuild(guildId: string, userId: string): Promise<boolean> {
  const db=getDatabasePool(), schema=schemaIdentifier();
  const member=await db.query<{owner_id:string|null;role_ids:string[]}>(`SELECT gp.owner_id::TEXT, gm.role_ids::TEXT[] FROM ${schema}.guild_profiles gp JOIN ${schema}.guild_members gm ON gm.guild_id=gp.guild_id AND gm.user_id=$2 AND gm.bot=FALSE WHERE gp.guild_id=$1 LIMIT 1`,[guildId,userId]);
  const m=member.rows[0]; if(!m)return false;
  if(m.owner_id===userId)return true;
  const snapshot=await db.query<{state:{roles?:Array<{id:string;permissions:string}>}}>(`SELECT state FROM ${schema}.guild_admin_state WHERE guild_id=$1 LIMIT 1`,[guildId]);
  const roleIds=new Set([guildId,...(m.role_ids??[])]);
  const roles=snapshot.rows[0]?.state?.roles;
  if(!Array.isArray(roles))return false;
  let permissions=0n;
  for(const role of roles.filter(r=>roleIds.has(String(r.id)))){try{permissions|=BigInt(role.permissions);}catch{return false;}}
  return Boolean(permissions & (8n|32n));
}

export async function resolveGuildContext(guildId:string,userId:string) {
  const privileged=isPrivilegedUser(userId);
  const license=await getGuildLicenseState(guildId);
  if (!privileged && !license.active) return {authorized:false as const, reason:"license_inactive" as const, license};
  const access=await authorizeStaffUser(guildId,userId);
  if (!privileged && !access.authorized) return {authorized:false as const, reason:"control_access_denied" as const, license};
  const bot=getGuildBotPresence(guildId);
  if(!privileged && !bot.installed)return {authorized:false as const,reason:bot.known?"bot_not_installed":"bot_presence_unknown",license};
  const db=getDatabasePool(),schema=schemaIdentifier();
  const profile=await db.query<{name:string;icon_url:string|null;owner_id:string|null}>(`SELECT name,icon_url,owner_id::TEXT FROM ${schema}.guild_profiles WHERE guild_id=$1 LIMIT 1`,[guildId]);
  if (!profile.rows[0] && !privileged) return {authorized:false as const,reason:"guild_not_synchronized" as const,license};
  if (!profile.rows[0]) return {authorized:true as const,guildId,name:"Servidor",iconUrl:null,ownerId:null,roleIds:[],license,bot};
  return {authorized:true as const,guildId,name:profile.rows[0].name,iconUrl:profile.rows[0].icon_url,
    ownerId:profile.rows[0].owner_id,roleIds:access.roleIds,license,bot};
}
