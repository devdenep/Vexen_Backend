import { getDatabasePool, getDatabaseSchema } from "@vexmod/database";
import { socialRuntime } from "./config.js";
import { defaultSocialTemplate, renderTemplateValue, requireSocialEvent, requireSocialProvider, type SocialTemplatePayload } from "./catalog.js";
import { pollProvider } from "./providers.js";
import { reconcileSocialSubscriptions } from "./subscriptions.js";
import {
  createEmbedAction,
  enqueueEventDeliveries,
  failDelivery,
  listPendingDeliveries,
  listPollIdentities,
  providerState,
  queueDelivery,
  reconcileDeliveries,
  requeueRetryableDeliveries,
  recordSocialEvent,
  saveProviderState,
  socialSchemaReady
} from "./store.js";

function schemaIdentifier(): string { return `"${getDatabaseSchema().replaceAll('"','""')}"`; }
function stringVars(input: Record<string, unknown>): Record<string,string> { return Object.fromEntries(Object.entries(input).map(([k,v])=>[k,v==null?"":typeof v==="boolean"?(v?"true":"false"):String(v)])); }
function cleanError(error:unknown):string { return (error instanceof Error?error.message:String(error)).replace(/Bearer\s+[^\s]+/gi,"Bearer [redacted]").slice(0,600); }

async function addDiscordVariables(guildId:string,channelId:string,variables:Record<string,unknown>):Promise<Record<string,string>>{
  const db=getDatabasePool(),schema=schemaIdentifier();
  const [guild,channel]=await Promise.all([
    db.query<{name:string;icon_url:string|null}>(`SELECT name,icon_url FROM ${schema}.guild_profiles WHERE guild_id=$1 LIMIT 1`,[guildId]).catch(()=>({rows:[]} as any)),
    db.query<{name:string}>(`SELECT name FROM ${schema}.guild_channels WHERE guild_id=$1 AND channel_id=$2 LIMIT 1`,[guildId,channelId]).catch(()=>({rows:[]} as any))
  ]);
  return stringVars({...variables,server_name:guild.rows[0]?.name||"Discord",server_id:guildId,server_icon:guild.rows[0]?.icon_url||"",channel_id:channelId,channel:`<#${channelId}>`,channel_name:channel.rows[0]?.name||""});
}

function normalizeTemplate(raw:unknown,provider:string,eventType:string):SocialTemplatePayload{
  const base=defaultSocialTemplate(requireSocialProvider(provider),requireSocialEvent(provider,eventType));
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return base;
  return {...base,...raw as Record<string,unknown>} as SocialTemplatePayload;
}

async function processProviderCycle():Promise<void>{
  const identities=await listPollIdentities();
  let cursor=0;
  const workers=Array.from({length:Math.min(2,identities.length)},async()=>{
    while(cursor<identities.length){
      const identity=identities[cursor++]; if(!identity)continue;
      const state=await providerState(identity.identityId);
      try{
        const result=await pollProvider(identity,state);
        for(const event of result.events){
          const recorded=await recordSocialEvent(identity.identityId,event);
          if(recorded.created)await enqueueEventDeliveries(identity.identityId,recorded.eventId);
        }
        await saveProviderState(identity.identityId,result.state,null,result.nextSeconds);
      }catch(error){
        const message=cleanError(error);console.error(`[VEXEN SOCIAL] ${identity.provider}/${identity.identityId}: ${message}`);
        await saveProviderState(identity.identityId,state,message,Math.min(1800,Math.max(60,socialRuntime.pollIntervalSeconds*4))).catch(()=>undefined);
      }
    }
  });
  await Promise.all(workers);
}

async function processDeliveryCycle():Promise<void>{
  await reconcileDeliveries();
  await requeueRetryableDeliveries(socialRuntime.maxRetries);
  const pending=await listPendingDeliveries(socialRuntime.eventBatchSize);
  const db=getDatabasePool();
  for(const row of pending){
    const deliveryId=String(row.delivery_id);
    try{
      const variables=await addDiscordVariables(String(row.guild_id),String(row.channel_id),{
        ...(row.payload&&typeof row.payload==="object"?row.payload:{}),
        creator:String(row.display_name||row.handle||"Creador"),
        account_handle:String(row.handle||""),
        profile_url:String(row.profile_url||""),
        account_avatar:String(row.avatar_url||""),
        platform:requireSocialProvider(String(row.provider)).name,
        event:requireSocialEvent(String(row.provider),String(row.event_type)).label,
        title:String(row.title||""),
        link:String(row.content_url||""),
        thumbnail:String(row.thumbnail_url||""),
        published_at:row.observed_at instanceof Date?row.observed_at.toISOString():String(row.observed_at||"")
      });
      const template=normalizeTemplate(row.template_override??row.template_payload,row.provider,row.event_type);
      const rendered=renderTemplateValue(template,variables) as Record<string,unknown>;
      const roleIds=(Array.isArray(row.mention_role_ids)?row.mention_role_ids:[]).map(String);
      const userIds=(Array.isArray(row.mention_user_ids)?row.mention_user_ids:[]).map(String);
      const mentions=[...roleIds,...(row.mention_everyone?["everyone"]:[]),...(row.mention_here?["here"]:[])];
      const payload={...rendered,mentions,mentionUsers:userIds,deliveryMode:"server",showServerAuthor:rendered.showServerAuthor??false,social:{deliveryId,eventId:String(row.event_id),provider:String(row.provider),eventType:String(row.event_type)}};
      const actionId=await createEmbedAction(db,{guildId:String(row.guild_id),actorId:null,channelId:String(row.channel_id),payload});
      await queueDelivery(deliveryId,actionId);
    }catch(error){await failDelivery(deliveryId,cleanError(error));}
  }
}

async function heartbeat(status:string,metadata:Record<string,unknown>={}):Promise<void>{
  if(!(await socialSchemaReady()))return;const db=getDatabasePool(),schema=schemaIdentifier();await db.query(`INSERT INTO ${schema}.social_worker_state(service_name,status,metadata,heartbeat_at,started_at) VALUES('vexen-social-worker',$1,$2::jsonb,NOW(),NOW()) ON CONFLICT(service_name) DO UPDATE SET status=EXCLUDED.status,metadata=EXCLUDED.metadata,heartbeat_at=NOW()`,[status,JSON.stringify(metadata)]).catch(()=>undefined);
}

export function startSocialWorker():{stop:()=>Promise<void>}{
  if(!socialRuntime.workerEnabled){console.log("[VEXEN SOCIAL] Worker desactivado (SOCIAL_WORKER_ENABLED=false).");return {stop:async()=>{}};}
  let stopping=false,running=false;let timer:NodeJS.Timeout|null=null;
  const cycle=async()=>{if(stopping||running)return;running=true;try{if(!(await socialSchemaReady())){console.warn("[VEXEN SOCIAL] SOCIAL_WORKER_ENABLED=true pero el schema social no está instalado.");await heartbeat("schema_missing");return;}const subscriptions=await reconcileSocialSubscriptions();await processProviderCycle();await processDeliveryCycle();await heartbeat("online",{pollIntervalSeconds:socialRuntime.pollIntervalSeconds,subscriptions});}catch(error){console.error("[VEXEN SOCIAL] Ciclo falló:",cleanError(error));await heartbeat("error",{message:cleanError(error)});}finally{running=false;}};
  void cycle();timer=setInterval(()=>void cycle(),socialRuntime.pollIntervalSeconds*1000);timer.unref?.();
  return {stop:async()=>{stopping=true;if(timer)clearInterval(timer);while(running)await new Promise(r=>setTimeout(r,25));await heartbeat("offline");}};
}
