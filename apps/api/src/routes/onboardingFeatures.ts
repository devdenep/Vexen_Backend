import type {FastifyInstance} from "fastify";
import {addControlEvent,getDatabasePool,getDatabaseSchema} from "@vexmod/database";
import {authenticateControlSession} from "../services/controlSession.js";
import {requireControlPermission} from "../services/controlRouteGuard.js";
import {resolveControlPermissions} from "../services/controlPermissions.js";
const definitions={welcome_public:{table:"welcome_settings",column:"public_enabled",permission:"welcome.configure",module:"welcome",topic:"welcome"},welcome_dm:{table:"welcome_settings",column:"dm_enabled",permission:"welcome.configure",module:"welcome",topic:"welcome"},voice:{table:"voice_settings",column:"enabled",permission:"voice.configure",module:"voice",topic:"voice"},cleanup:{table:"cleanup_channels",column:"enabled",permission:"cleanup.configure",module:"cleanup",topic:"administration"}} as const;
export type FeatureKey=keyof typeof definitions;
export function welcomeHasMessage(row:Record<string,unknown>,dm=false):boolean{const prefix=dm?"dm":"public",type=row[`${prefix}_message_type`],embed=row[`${prefix}_embed`] as Record<string,unknown>|undefined;return type==="text"?Boolean(String(row[`${prefix}_content`]??"").trim()):Boolean(String(embed?.description??"").trim()||String(embed?.title??"").trim()||String(row[`${prefix}_content`]??"").trim());}
export async function onboardingFeatureRoutes(app:FastifyInstance){
 const schema=()=>`"${getDatabaseSchema().replaceAll('"','""')}"`;
 app.get("/api/control/onboarding/features",async(req,reply)=>{
  const c=await authenticateControlSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
  // Ask existing permission guards, never infer authorization from an active license.
  const access=await resolveControlPermissions(c);const permissions=new Set(access.permissions);
  const db=getDatabasePool(),s=schema(),features:Array<Record<string,unknown>>=[];
  if(permissions.has("welcome.configure")){
   const r=await db.query(`SELECT * FROM ${s}.welcome_settings WHERE guild_id=$1`,[c.guildId]),row=r.rows[0];
   const channel=row?.public_channel_id?await db.query(`SELECT channel_id FROM ${s}.guild_channels WHERE guild_id=$1 AND channel_id=$2 AND channel_type IN (0,5)`,[c.guildId,row.public_channel_id]):null;
   features.push({key:"welcome_public",label:"Bienvenida pública",enabled:Boolean(row?.public_enabled),configured:Boolean(channel?.rows.length&&row&&welcomeHasMessage(row)),module:"welcome",reason:"Selecciona un canal y configura el mensaje público."});
   features.push({key:"welcome_dm",label:"DM de bienvenida",enabled:Boolean(row?.dm_enabled),configured:Boolean(row&&welcomeHasMessage(row,true)),module:"welcome",reason:"Configura el mensaje privado."});
  }
  if(permissions.has("voice.configure")){
   const r=await db.query(`SELECT * FROM ${s}.voice_settings WHERE guild_id=$1`,[c.guildId]),row=r.rows[0];
   const channels=row?await db.query(`SELECT channel_id::TEXT,channel_type AS type FROM ${s}.guild_channels WHERE guild_id=$1 AND channel_id=ANY($2::BIGINT[])`,[c.guildId,[row.creator_channel_id,row.category_id].filter(Boolean)]):null;
   const valid=Boolean(channels?.rows.some(x=>String(x.channel_id)===String(row?.creator_channel_id)&&x.type===2)&&channels?.rows.some(x=>String(x.channel_id)===String(row?.category_id)&&x.type===4));
   features.push({key:"voice",label:"Voz temporal",enabled:Boolean(row?.enabled),configured:valid,module:"voice",reason:"Configura el canal Crear VC y su categoría destino."});
  }
  if(permissions.has("cleanup.configure")){
   const r=await db.query(`SELECT cc.channel_id::TEXT,cc.enabled,gc.name FROM ${s}.cleanup_channels cc LEFT JOIN ${s}.guild_channels gc ON gc.guild_id=cc.guild_id AND gc.channel_id=cc.channel_id WHERE cc.guild_id=$1 ORDER BY gc.name`,[c.guildId]);
   for(const row of r.rows)features.push({key:"cleanup",id:row.channel_id,label:`Limpieza · ${row.name??"Canal no disponible"}`,enabled:row.enabled,configured:Boolean(row.name),module:"cleanup",reason:"Revisa el canal de limpieza."});
  }
  return {success:true,data:features};
 });
 app.patch<{Params:{key:string};Body:{enabled:boolean;id?:string}}>("/api/control/onboarding/features/:key",async(req,reply)=>{
  const key=req.params.key;if(!Object.hasOwn(definitions,key)||typeof req.body?.enabled!=="boolean")return reply.code(400).send({success:false,error:"INVALID_FEATURE"});
  const def=definitions[key as FeatureKey],c=await requireControlPermission(req.headers.authorization,def.permission,reply);if(!c)return;
  const id=key==="cleanup"?req.body.id:undefined;if(key==="cleanup"&&(!id||!/^\d{16,20}$/.test(id)))return reply.code(400).send({success:false,error:"INVALID_CHANNEL"});
  const db=getDatabasePool(),s=schema(),client=await db.connect();let committed=false;
  try{
   await client.query("BEGIN");const vals=id?[c.guildId,id]:[c.guildId],where=`guild_id=$1${id?" AND channel_id=$2":""}`;
   const rows=await client.query(`SELECT * FROM ${s}.${def.table} WHERE ${where} FOR UPDATE`,vals),row=rows.rows[0];
   if(!row){await client.query("ROLLBACK");return reply.code(409).send({success:false,error:"CONFIGURATION_REQUIRED",message:"Configura esta función antes de activarla."});}
   if(req.body.enabled){
    let valid=true;
    if(key==="welcome_public"||key==="welcome_dm")valid=welcomeHasMessage(row,key==="welcome_dm");
    if(key==="welcome_public") {const r=await client.query(`SELECT channel_id FROM ${s}.guild_channels WHERE guild_id=$1 AND channel_id=$2 AND channel_type IN (0,5)`,[c.guildId,row.public_channel_id]);valid=valid&&r.rows.length>0;}
    if(key==="voice"){const r=await client.query(`SELECT channel_id::TEXT,channel_type AS type FROM ${s}.guild_channels WHERE guild_id=$1 AND channel_id=ANY($2::BIGINT[])`,[c.guildId,[row.creator_channel_id,row.category_id].filter(Boolean)]);valid=r.rows.some(x=>String(x.channel_id)===String(row.creator_channel_id)&&x.type===2)&&r.rows.some(x=>String(x.channel_id)===String(row.category_id)&&x.type===4);}
    if(key==="cleanup"){const r=await client.query(`SELECT channel_id FROM ${s}.guild_channels WHERE guild_id=$1 AND channel_id=$2`,[c.guildId,id]);valid=r.rows.length>0;}
    if(!valid){await client.query("ROLLBACK");return reply.code(409).send({success:false,error:"CONFIGURATION_REQUIRED",message:"Falta completar la configuración de esta función."});}
   }
   const old=Boolean(row[def.column]);await client.query(`UPDATE ${s}.${def.table} SET ${def.column}=$${vals.length+1},updated_at=NOW() WHERE ${where}`,[...vals,req.body.enabled]);
   await client.query(`INSERT INTO ${s}.audit_logs(guild_id,actor_id,action,target_type,target_id,metadata) VALUES($1,$2,$3,$4,$5,$6::jsonb)`,[c.guildId,c.userId,"onboarding_feature_changed",def.module,id??c.guildId,JSON.stringify({key,before:old,after:req.body.enabled})]);
   await client.query("COMMIT");committed=true;
   try{await addControlEvent({guildId:c.guildId,topic:def.topic,entityId:id??c.guildId,eventType:"configuration_updated",payload:{actorId:c.userId}});}catch(e){req.log?.warn?.({err:e},"Función guardada; invalidación realtime pendiente de reconciliación.");}
   return {success:true,data:{key,id,enabled:req.body.enabled}};
  }catch(e){if(!committed)await client.query("ROLLBACK");throw e;}finally{client.release();}
 });
}
