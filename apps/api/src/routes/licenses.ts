import {discoverGuilds,mayManageDiscordGuild} from "../services/discordGuildDiscovery.js";
import type { FastifyInstance } from "fastify";
import { getDatabasePool,getDatabaseSchema,getGuildLicenseState } from "@vexmod/database";
import { authenticateAccountSession } from "../services/accountSession.js";
import { authorizeStaffUser } from "../services/staffAuthorization.js";
import { canManageGuild } from "../services/guildContext.js";
import { getGuildBotPresence } from "../services/botStatus.js";
function schemaIdentifier(){return `"${getDatabaseSchema().replaceAll('"','""')}"`;}
export async function licenseRoutes(app:FastifyInstance):Promise<void>{
 app.get<{Params:{guildId:string}}>("/api/licenses/:guildId",async(req,reply)=>{
   const c=await authenticateAccountSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
   if(!/^\d{16,20}$/.test(req.params.guildId))return reply.code(400).send({success:false,error:"INVALID_GUILD_ID"});
   const remote=await discoverGuilds(c.userId,true),selected=remote?.find(g=>g.id===req.params.guildId);
   const manager=remote!==null?Boolean(selected&&mayManageDiscordGuild(selected)):c.kind==="control"&&await canManageGuild(req.params.guildId,c.userId);
   if(!manager&&!(await authorizeStaffUser(req.params.guildId,c.userId)).authorized)return reply.code(403).send({success:false,error:"GUILD_SCOPE_MISMATCH"});
   return {success:true,data:await getGuildLicenseState(req.params.guildId)};
 });
 app.post<{Params:{guildId:string};Body:{requestType?:"trial"|"license";requestedDays?:number;note?:string}}>("/api/licenses/:guildId/requests",async(req,reply)=>{
   const c=await authenticateAccountSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
   const guildId=req.params.guildId;
   if(!/^\d{16,20}$/.test(guildId))return reply.code(400).send({success:false,error:"INVALID_GUILD_ID"});
   const remote=await discoverGuilds(c.userId,true),selected=remote?.find(g=>g.id===guildId);
   const manager=remote!==null?Boolean(selected&&mayManageDiscordGuild(selected)):c.kind==="control"&&await canManageGuild(guildId,c.userId);
   if(!manager)return reply.code(403).send({success:false,error:"MANAGE_GUILD_REQUIRED"});
   if(!getGuildBotPresence(guildId).installed)return reply.code(409).send({success:false,error:"BOT_NOT_AVAILABLE"});
   const license=await getGuildLicenseState(guildId);
   if(license.active||["suspended","revoked"].includes(license.status))return reply.code(409).send({success:false,error:"LICENSE_REQUEST_NOT_AVAILABLE",message:"La licencia actual no admite una nueva solicitud. Consulta su estado o contacta con Soporte."});
   const type=req.body?.requestType,days=req.body?.requestedDays;
   if(type!=="trial"&&type!=="license")return reply.code(400).send({success:false,error:"INVALID_REQUEST_TYPE"});
   if(days!==undefined&&(!Number.isInteger(days)||days<1||days>365))return reply.code(400).send({success:false,error:"INVALID_REQUESTED_DAYS"});
   if(req.body.note!==undefined&&(typeof req.body.note!=="string"||req.body.note.length>2000))return reply.code(400).send({success:false,error:"INVALID_NOTE"});
   const db=getDatabasePool(),schema=schemaIdentifier(),client=await db.connect();
   try{
     await client.query("BEGIN");
     // Transaction-level lock makes duplicate clicks/concurrent requests idempotent per guild.
     await client.query("SELECT pg_advisory_xact_lock($1::bigint)",[guildId]);
     const existing=await client.query<{id:string}>(`SELECT id::TEXT FROM ${schema}.license_requests WHERE guild_id=$1 AND request_type=$2 AND status='pending' ORDER BY id DESC LIMIT 1`,[guildId,type]);
     let id=existing.rows[0]?.id;
     if(!id){const r=await client.query<{id:string}>(`INSERT INTO ${schema}.license_requests(guild_id,requester_id,request_type,requested_days,note) VALUES($1,$2,$3,$4,$5) RETURNING id::TEXT`,[guildId,c.userId,type,type==="trial"?days??null:null,req.body.note?.trim()||null]);id=r.rows[0]?.id;}
     if(!id)throw new Error("LICENSE_REQUEST_CREATE_FAILED");
     await client.query("COMMIT");return reply.code(existing.rows[0]?200:201).send({success:true,data:{id,status:"pending"}});
   }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
 });
}
