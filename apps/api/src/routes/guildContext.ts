import {beginGuildDiscovery,discoveryStatus,discoverGuilds,mayManageDiscordGuild} from "../services/discordGuildDiscovery.js";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { getDatabasePool, getDatabaseSchema, listAccessibleLicensedGuilds, getGuildLicenseState } from "@vexmod/database";
import { hashSessionToken, bearerSessionToken } from "./auth.js";
import { authenticateAccountSession } from "../services/accountSession.js";
import { getProductLinks } from "./workspace.js";
import { resolveGuildContext, canManageGuild } from "../services/guildContext.js";
import { authorizeStaffUser, isPrivilegedUser } from "../services/staffAuthorization.js";
import { getGuildBotPresence } from "../services/botStatus.js";
function schemaIdentifier(){return `"${getDatabaseSchema().replaceAll('"','""')}"`;}
const snowflake={type:"string",pattern:"^[0-9]{16,20}$"} as const;
export async function guildContextRoutes(app:FastifyInstance):Promise<void>{
  app.get("/api/control/account",async(req,reply)=>{
    reply.header("Cache-Control","no-store");
    const c=await authenticateAccountSession(req.headers.authorization);
    if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
    return {success:true,data:{userId:c.userId,displayName:c.displayName,guildId:c.guildId,kind:c.kind,links:getProductLinks()}};
  });
  app.get("/api/control/guilds",async(req,reply)=>{
    const c=await authenticateAccountSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
    if(isPrivilegedUser(c.userId)){
      const db=getDatabasePool(),schema=schemaIdentifier();
      const rows=await db.query<{guild_id:string;name:string;icon_url:string|null}>(`SELECT guild_id::TEXT,name,icon_url FROM ${schema}.guild_profiles ORDER BY LOWER(name)`);
      const guilds=[];
      for(const row of rows.rows)guilds.push({guildId:row.guild_id,name:row.name,iconUrl:row.icon_url,license:await getGuildLicenseState(row.guild_id),roleIds:[],bot:getGuildBotPresence(row.guild_id)});
      return {success:true,data:guilds};
    }
    const candidates=await listAccessibleLicensedGuilds(c.userId);
    const guilds:Array<Awaited<ReturnType<typeof listAccessibleLicensedGuilds>>[number]&{bot:ReturnType<typeof getGuildBotPresence>}>=[];
    for(const guild of candidates){
      const access=await authorizeStaffUser(guild.guildId,c.userId),bot=getGuildBotPresence(guild.guildId);
      if(access.authorized&&bot.installed)guilds.push({...guild,bot});
    }
    return {success:true,data:guilds};
  });
  app.get("/api/control/guilds/discovery",async(req,reply)=>{const c=await authenticateAccountSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});return {success:true,data:await discoveryStatus(c.userId)};});
  app.post<{Body:{theme?:string}}>("/api/control/guilds/connect",async(req,reply)=>{const c=await authenticateAccountSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});return {success:true,data:beginGuildDiscovery(c.userId,hashSessionToken(bearerSessionToken(req.headers.authorization)!),c.kind,req.body?.theme)};});
  app.get<{Querystring:{refresh?:string}}>("/api/control/guilds/eligible",async(req,reply)=>{
    const c=await authenticateAccountSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
    const db=getDatabasePool(),schema=schemaIdentifier();
    const privileged=isPrivilegedUser(c.userId);
    const rows=await db.query<{guild_id:string;name:string;icon_url:string|null}>(privileged
      ?`SELECT guild_id::TEXT,name,icon_url FROM ${schema}.guild_profiles ORDER BY LOWER(name)`
      :`SELECT gp.guild_id::TEXT,gp.name,gp.icon_url FROM ${schema}.guild_profiles gp JOIN ${schema}.guild_members gm ON gm.guild_id=gp.guild_id AND gm.user_id=$1 AND gm.bot=FALSE ORDER BY lower(gp.name)`,privileged?[]:[c.userId]);
    const remote=privileged?null:await discoverGuilds(c.userId,req.query.refresh==="1");
    if(!privileged&&remote===null&&c.kind==="portal")return reply.code(409).send({success:false,error:"DISCORD_RECONNECT_REQUIRED",message:"Autoriza la lectura de tus servidores en Discord."});
    const candidates=new Map(rows.rows.map(row=>[row.guild_id,{guildId:row.guild_id,name:row.name,iconUrl:row.icon_url}]));
    for(const row of remote??[])if(mayManageDiscordGuild(row))candidates.set(row.id,{guildId:row.id,name:row.name,iconUrl:row.icon?`https://cdn.discordapp.com/icons/${row.id}/${row.icon}.png?size=128`:null});
    const guilds:Array<{guildId:string;name:string;iconUrl:string|null;canManage:boolean;controlAuthorized:boolean;bot:ReturnType<typeof getGuildBotPresence>;license:Awaited<ReturnType<typeof getGuildLicenseState>>;pendingRequest:unknown}>=[];
    for(const row of candidates.values()){
      const remoteGuild=remote?.find(g=>g.id===row.guildId);
      const canManage=privileged?true:remote!==null?Boolean(remoteGuild&&mayManageDiscordGuild(remoteGuild)):await canManageGuild(row.guildId,c.userId);
      const access=await authorizeStaffUser(row.guildId,c.userId);if(!canManage&&!access.authorized)continue;
      const pending=canManage?await db.query(`SELECT id::TEXT,request_type,status,created_at FROM ${schema}.license_requests WHERE guild_id=$1 AND status='pending' ORDER BY id DESC LIMIT 1`,[row.guildId]):null;
      guilds.push({...row,canManage,controlAuthorized:access.authorized,bot:getGuildBotPresence(row.guildId),license:await getGuildLicenseState(row.guildId),pendingRequest:pending?.rows[0]??null});
    }
    return {success:true,data:guilds.sort((a,b)=>a.name.localeCompare(b.name))};
  });
  app.get<{Params:{guildId:string}}>("/api/control/guilds/:guildId/context",{schema:{params:{type:"object",required:["guildId"],properties:{guildId:snowflake}}}},async(req,reply)=>{
    const c=await authenticateAccountSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
    // Do not expose another guild's license metadata to a user without CONTROL access.
    if(!(await authorizeStaffUser(req.params.guildId,c.userId)).authorized)return reply.code(403).send({success:false,error:"control_access_denied"});
    const ctx=await resolveGuildContext(req.params.guildId,c.userId);if(!ctx.authorized)return reply.code(403).send({success:false,error:ctx.reason});return {success:true,data:ctx};
  });
  app.post<{Params:{guildId:string}}>("/api/control/guilds/:guildId/select",{schema:{params:{type:"object",required:["guildId"],properties:{guildId:snowflake}}}},async(req,reply)=>{
    const c=await authenticateAccountSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
    // A portal credential may not probe another guild's license via the selection endpoint.
    if(!(await authorizeStaffUser(req.params.guildId,c.userId)).authorized)return reply.code(403).send({success:false,error:"control_access_denied",message:"Tu cuenta no tiene acceso a CONTROL de este servidor, o aún falta sincronizarlo."});
    const ctx=await resolveGuildContext(req.params.guildId,c.userId);if(!ctx.authorized)return reply.code(403).send({success:false,error:ctx.reason});
    const token=randomBytes(32).toString("base64url"),db=getDatabasePool(),schema=schemaIdentifier();
    await db.query(`INSERT INTO ${schema}.staff_sessions(session_token_hash,guild_id,user_id,username,display_name,avatar_url,created_at,last_seen_at,expires_at,revoked_at) VALUES($1,$2,$3,$4,$5,$6,NOW(),NOW(),NULL,NULL)`,[hashSessionToken(token),ctx.guildId,c.userId,c.username,c.displayName,c.avatarUrl]);
    return {success:true,data:{sessionToken:token,guild:ctx}};
  });
}
