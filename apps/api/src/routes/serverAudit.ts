import {collectAuditReferenceIds} from "../services/auditReferences.js";
import {validEntityId} from "../services/supportValidation.js";
import type {FastifyInstance} from "fastify";
import {getDatabasePool,getDatabaseSchema} from "@vexmod/database";
import {requireControlPermission} from "../services/controlRouteGuard.js";
export async function serverAuditRoutes(app:FastifyInstance):Promise<void>{
 app.get<{Querystring:{limit?:string;before?:string;action?:string;actorId?:string;actor?:string;q?:string;auditId?:string}}>("/api/server-audit",async(req,reply)=>{
  const c=await requireControlPermission(req.headers.authorization,"audit.view",reply);if(!c)return;
  const {before,action,actorId,auditId}=req.query;
  if((auditId&&!validEntityId(auditId))||(before&&!validEntityId(before))||(actorId&&!validEntityId(actorId))||(action&&!/^\d{1,4}$/.test(action))||(req.query.q?.length??0)>200||(req.query.actor?.length??0)>200)
   return reply.code(400).send({success:false,error:"INVALID_AUDIT_FILTER"});
  const limit=Math.min(200,Math.max(1,Number.parseInt(req.query.limit??"50",10)||50));
  const schema=`"${getDatabaseSchema().replaceAll('"','""')}"`;
  const vals:unknown[]=[c.guildId],where=["a.guild_id=$1"];
  if(auditId){vals.push(auditId);where.push(`a.discord_audit_id = $${vals.length}`);}
  if(before){vals.push(before);where.push(`discord_audit_id < $${vals.length}`);}
  if(action){vals.push(Number(action));where.push(`action_type = $${vals.length}`);}
  if(actorId){vals.push(actorId);where.push(`a.actor_id = $${vals.length}`);}
  if(req.query.actor?.trim()){vals.push(`%${req.query.actor.trim().replace(/[\\%_]/g,"\\$&")}%`);where.push(`(am.display_name ILIKE $${vals.length} OR am.username ILIKE $${vals.length} OR a.actor_id::TEXT ILIKE $${vals.length} OR a.extra->'_vexen'->'actor'->>'name' ILIKE $${vals.length})`);}
  if(req.query.q?.trim()){vals.push(`%${req.query.q.trim().replace(/[\\%_]/g,"\\$&")}%`);where.push(`(COALESCE(reason,'') ILIKE $${vals.length} OR COALESCE(target_id,'') ILIKE $${vals.length} OR COALESCE(actor_id::TEXT,'') ILIKE $${vals.length} OR tm.display_name ILIKE $${vals.length} OR tm.username ILIKE $${vals.length} OR tc.name ILIKE $${vals.length} OR tr.name ILIKE $${vals.length} OR a.extra->'_vexen'->'target'->>'name' ILIKE $${vals.length})`);}
  vals.push(limit);
  const result=await getDatabasePool().query(`SELECT a.discord_audit_id::TEXT,a.actor_id::TEXT,a.action_type,a.target_id,a.reason,a.changes,a.extra,a.created_at,
    COALESCE(a.extra->'_vexen'->'actor'->>'name',am.display_name,am.username) AS actor_name,am.username AS actor_username,COALESCE(a.extra->'_vexen'->'actor'->>'avatarUrl',am.avatar_url) AS actor_avatar,
    COALESCE(a.extra->'_vexen'->'target'->>'name',tm.display_name,tc.name,tr.name,
      (SELECT COALESCE(change->>'old',change->>'old_value',change->>'new',change->>'new_value') FROM jsonb_array_elements(COALESCE(a.changes,'[]'::jsonb)) change WHERE change->>'key'='name' LIMIT 1)) AS target_name,tm.avatar_url AS target_avatar
    FROM ${schema}.server_audit_events a
    LEFT JOIN ${schema}.guild_members am ON am.guild_id=a.guild_id AND am.user_id=a.actor_id
    LEFT JOIN ${schema}.guild_members tm ON tm.guild_id=a.guild_id AND tm.user_id::TEXT=a.target_id
    LEFT JOIN ${schema}.guild_channels tc ON tc.guild_id=a.guild_id AND tc.channel_id::TEXT=a.target_id
    LEFT JOIN ${schema}.guild_roles tr ON tr.guild_id=a.guild_id AND tr.role_id::TEXT=a.target_id
    WHERE ${where.join(" AND ")} ORDER BY a.discord_audit_id DESC LIMIT $${vals.length}`,vals);
  const ids=[...new Set(result.rows.flatMap(row=>collectAuditReferenceIds(row.changes,row.extra)))].slice(0,1000);
  const references=ids.length?await getDatabasePool().query<{id:string;name:string}>(`SELECT user_id::TEXT AS id,COALESCE(display_name,username) AS name FROM ${schema}.guild_members WHERE guild_id=$1 AND user_id=ANY($2::BIGINT[])
    UNION ALL SELECT channel_id::TEXT,name FROM ${schema}.guild_channels WHERE guild_id=$1 AND channel_id=ANY($2::BIGINT[])
    UNION ALL SELECT role_id::TEXT,name FROM ${schema}.guild_roles WHERE guild_id=$1 AND role_id=ANY($2::BIGINT[])`,[c.guildId,ids]):{rows:[]};
  const names=Object.fromEntries(references.rows.map(row=>[row.id,row.name]));
  return {success:true,data:result.rows.map(row=>({...row,references:names}))};
 });
}
