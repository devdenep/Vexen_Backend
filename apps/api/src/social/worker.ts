import { getDatabasePool, getDatabaseSchema, hasActiveGuildLicense } from "@vexmod/database";
import { socialWakeups } from "./signals.js";
import { socialRuntime } from "./config.js";
import { defaultSocialTemplate, renderTemplateValue, requireSocialEvent, requireSocialProvider, type SocialTemplatePayload } from "./catalog.js";
import { pollProvider } from "./providers.js";
import { reconcileSocialSubscriptions } from "./subscriptions.js";
import {
  enqueueEventDeliveries,
  failDelivery,
  listPendingDeliveries,
  listPollIdentities,
  providerState,
  queueRenderedDelivery,
  skipDelivery,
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
      const pollStartedAt=new Date();
      const state=await providerState(identity.identityId);
      try{
        const result=await pollProvider(identity,state);
        for(const event of result.events){
          const recorded=await recordSocialEvent(identity.identityId,event);
          await enqueueEventDeliveries(identity.identityId,recorded.eventId);
        }
        await saveProviderState(identity.identityId,result.state,null,socialRuntime.pollIntervalSeconds,pollStartedAt);
      }catch(error){
        const message=cleanError(error);console.error(`[VEXEN SOCIAL] ${identity.provider}/${identity.identityId}: ${message}`);
        await saveProviderState(identity.identityId,state,message,Math.min(1800,Math.max(60,socialRuntime.pollIntervalSeconds*4)),pollStartedAt).catch(()=>undefined);
      }
    }
  });
  await Promise.all(workers);
}

export async function processDeliveryCycle(stopping:()=>boolean=()=>false):Promise<void>{
  await reconcileDeliveries();
  await requeueRetryableDeliveries(socialRuntime.maxRetries);
  while(!stopping()) {
    const pending=await listPendingDeliveries(socialRuntime.eventBatchSize);
    if(!pending.length)break;
    for(const row of pending){
    if(stopping())return;
    const deliveryId=String(row.delivery_id);
    try{
      if(!(await hasActiveGuildLicense(String(row.guild_id)))) { await skipDelivery(deliveryId,"LICENSE_INACTIVE"); continue; }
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
      await queueRenderedDelivery(deliveryId,{guildId:String(row.guild_id),channelId:String(row.channel_id),payload});
    }catch(error){await failDelivery(deliveryId,cleanError(error));}
  }
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
}

async function heartbeat(status:string,metadata:Record<string,unknown>={}):Promise<void>{
  if(!(await socialSchemaReady()))return;const db=getDatabasePool(),schema=schemaIdentifier();await db.query(`INSERT INTO ${schema}.social_worker_state(service_name,status,metadata,heartbeat_at,started_at) VALUES('vexen-social-worker',$1,$2::jsonb,NOW(),NOW()) ON CONFLICT(service_name) DO UPDATE SET status=EXCLUDED.status,metadata=EXCLUDED.metadata,heartbeat_at=NOW()`,[status,JSON.stringify(metadata)]).catch(()=>undefined);
}

/** Session advisory locks isolate each lane across API replicas, including provider state. */
async function withWorkerLock(lane:string,work:()=>Promise<void>):Promise<void>{
  const client=await getDatabasePool().connect();
  let locked=false;
  const key=`${getDatabaseSchema()}:vexen-social:${lane}`;
  try {
    locked=Boolean((await client.query<{locked:boolean}>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked",[key])).rows[0]?.locked);
    if(locked)await work();
  } finally {
    if(locked)await client.query("SELECT pg_advisory_unlock(hashtext($1))",[key]).catch(()=>undefined);
    client.release();
  }
}

export function startSocialWorker():{stop:()=>Promise<void>}{
  if(!socialRuntime.workerEnabled){console.log("[VEXEN SOCIAL] Worker desactivado (SOCIAL_WORKER_ENABLED=false).");return {stop:async()=>{}};}
  let stopping=false,polling=false,delivering=false,wakePending=false;
  const poll=async()=>{
    if(stopping||polling)return;polling=true;
    try {
      if(!(await socialSchemaReady())) { console.warn("[VEXEN SOCIAL] Schema incompleto; aplica la migración antes de activar Social."); return; }
      await withWorkerLock("poll",async()=>{
        const subscriptions=await reconcileSocialSubscriptions();
        await processProviderCycle();
        await heartbeat("online",{pollIntervalSeconds:socialRuntime.pollIntervalSeconds,subscriptions});
      });
    }catch(error){console.error("[VEXEN SOCIAL] Polling falló:",cleanError(error));await heartbeat("error",{message:cleanError(error)});}
    finally{polling=false;if(wakePending&&!stopping){wakePending=false;queueMicrotask(()=>void poll());}}
  };
  const deliver=async()=>{
    if(stopping||delivering)return;delivering=true;
    try {if(await socialSchemaReady())await withWorkerLock("deliver",()=>processDeliveryCycle(()=>stopping));}
    catch(error){console.error("[VEXEN SOCIAL] Entrega falló:",cleanError(error));await heartbeat("error",{message:cleanError(error)});}
    finally{delivering=false;}
  };
  const wake=()=>{if(polling)wakePending=true;else void poll();};
  socialWakeups.on("wake",wake);
  const pollTimer=setInterval(()=>void poll(),socialRuntime.pollIntervalSeconds*1000);
  // Delivery latency is independent of the provider polling interval.
  const deliveryTimer=setInterval(()=>void deliver(),1000);
  pollTimer.unref?.();deliveryTimer.unref?.();void poll();void deliver();
  return {stop:async()=>{
    stopping=true;socialWakeups.off("wake",wake);clearInterval(pollTimer);clearInterval(deliveryTimer);
    while(polling||delivering)await new Promise(r=>setTimeout(r,25));
    await heartbeat("offline");
  }};
}
