import { createHmac, createPublicKey, timingSafeEqual, verify as verifySignature } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { socialRuntime } from "../social/config.js";
import { getKickPublicKey } from "../social/providers.js";
import {
  findSocialIdentityByExternal,
  markSocialIdentityAttention,
  upsertSocialSubscriptionState,
  wakeSocialIdentity
} from "../social/store.js";

function bufferParser(_request: unknown, body: Buffer, done: (error: Error | null, value?: Buffer) => void): void {
  done(null, body);
}
function rawBody(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value,"utf8");
  return Buffer.from(JSON.stringify(value ?? {}),"utf8");
}
function safeEqual(a: string, b: string): boolean {
  const aa=Buffer.from(a),bb=Buffer.from(b);return aa.length===bb.length&&timingSafeEqual(aa,bb);
}
function timestampFresh(value:string):boolean {
  const time=Date.parse(value);return Number.isFinite(time)&&Math.abs(Date.now()-time)<=10*60*1000;
}
function json(body:Buffer):Record<string,any>{
  try{const value=JSON.parse(body.toString("utf8"));return value&&typeof value==="object"&&!Array.isArray(value)?value:{};}catch{return {};}
}
function topicChannel(topic:string):string|null {
  try{const value=new URL(topic).searchParams.get("channel_id");return value||null;}catch{return null;}
}
function xmlChannelIds(body:Buffer):string[]{
  const text=body.toString("utf8");const values=new Set<string>();
  for(const match of text.matchAll(/<(?:yt:)?channelId(?:\s[^>]*)?>([^<]+)<\/(?:yt:)?channelId>/gi)){const value=String(match[1]||"").trim();if(/^[A-Za-z0-9_-]{8,80}$/.test(value))values.add(value);}
  return [...values].slice(0,50);
}

export async function socialWebhookRoutes(app: FastifyInstance): Promise<void> {
  // Keep exact signed bytes inside this plugin without changing ordinary API JSON routes.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json",{parseAs:"buffer"},bufferParser as any);
  app.addContentTypeParser("application/atom+xml",{parseAs:"buffer"},bufferParser as any);
  app.addContentTypeParser("application/xml",{parseAs:"buffer"},bufferParser as any);
  app.addContentTypeParser("text/xml",{parseAs:"buffer"},bufferParser as any);

  app.post("/api/social/webhooks/twitch/eventsub",async(request,reply)=>{
    if(!socialRuntime.twitchEventSubEnabled||!socialRuntime.twitchEventSubSecret)return reply.code(404).send({success:false,error:"WEBHOOK_DISABLED"});
    const body=rawBody(request.body);
    if(body.length>1024*1024)return reply.code(413).send({success:false,error:"PAYLOAD_TOO_LARGE"});
    const id=String(request.headers["twitch-eventsub-message-id"]||"");
    const stamp=String(request.headers["twitch-eventsub-message-timestamp"]||"");
    const signature=String(request.headers["twitch-eventsub-message-signature"]||"");
    if(!id||!stamp||!signature||!timestampFresh(stamp))return reply.code(403).send({success:false,error:"INVALID_WEBHOOK_SIGNATURE"});
    const expected=`sha256=${createHmac("sha256",socialRuntime.twitchEventSubSecret).update(id).update(stamp).update(body).digest("hex")}`;
    if(!safeEqual(expected,signature))return reply.code(403).send({success:false,error:"INVALID_WEBHOOK_SIGNATURE"});
    const payload=json(body);if(!Object.keys(payload).length)return reply.code(400).send({success:false,error:"INVALID_PAYLOAD"});
    const subscription=payload.subscription&&typeof payload.subscription==="object"?payload.subscription:{};
    const condition=subscription.condition&&typeof subscription.condition==="object"?subscription.condition:{};
    const event=payload.event&&typeof payload.event==="object"?payload.event:{};
    const external=String(event.broadcaster_user_id||condition.broadcaster_user_id||"");
    const identity=external?await findSocialIdentityByExternal("twitch",external):null;
    const messageType=String(request.headers["twitch-eventsub-message-type"]||"");
    if(messageType==="webhook_callback_verification"){
      if(!identity)return reply.code(404).send("Unknown broadcaster");
      await upsertSocialSubscriptionState({identityId:identity.identityId,kind:"twitch-stream-online",externalSubscriptionId:String(subscription.id||"")||null,status:"enabled",callbackUrl:socialRuntime.callbackBaseUrl?`${socialRuntime.callbackBaseUrl}/api/social/webhooks/twitch/eventsub`:null,metadata:{verifiedAt:new Date().toISOString()},lastError:null});
      return reply.type("text/plain; charset=utf-8").send(String(payload.challenge||""));
    }
    if(messageType==="revocation"){
      if(identity){await upsertSocialSubscriptionState({identityId:identity.identityId,kind:"twitch-stream-online",externalSubscriptionId:String(subscription.id||"")||null,status:"revoked",lastError:String(subscription.status||"revoked")});await markSocialIdentityAttention("twitch",external,`EventSub revocado: ${String(subscription.status||"revoked")}`);}
      return reply.code(204).send();
    }
    if(messageType==="notification"&&String(subscription.type||"")==="stream.online"&&external)await wakeSocialIdentity("twitch",external);
    return reply.code(204).send();
  });

  app.get("/api/social/webhooks/youtube",async(request:any,reply)=>{
    if(!socialRuntime.youtubeWebSubEnabled)return reply.code(404).send("WebSub disabled");
    const mode=String(request.query?.["hub.mode"]||""),topic=String(request.query?.["hub.topic"]||""),challenge=String(request.query?.["hub.challenge"]||""),channel=topicChannel(topic);
    if(!["subscribe","unsubscribe"].includes(mode)||!challenge||!channel)return reply.code(400).send("Invalid WebSub verification");
    const identity=await findSocialIdentityByExternal("youtube",channel);if(!identity)return reply.code(404).send("Unknown channel");
    if(mode==="unsubscribe")await upsertSocialSubscriptionState({identityId:identity.identityId,kind:"youtube-channel-feed",status:"unsubscribed",callbackUrl:socialRuntime.callbackBaseUrl?`${socialRuntime.callbackBaseUrl}/api/social/webhooks/youtube`:null,lastError:null});
    else {
      const raw=Number(request.query?.["hub.lease_seconds"]||socialRuntime.youtubeWebSubLeaseSeconds);const lease=Number.isFinite(raw)&&raw>0?raw:socialRuntime.youtubeWebSubLeaseSeconds;
      await upsertSocialSubscriptionState({identityId:identity.identityId,kind:"youtube-channel-feed",status:"verified",callbackUrl:socialRuntime.callbackBaseUrl?`${socialRuntime.callbackBaseUrl}/api/social/webhooks/youtube`:null,leaseExpiresAt:new Date(Date.now()+lease*1000),metadata:{verifiedAt:new Date().toISOString(),channelId:channel},lastError:null});
    }
    return reply.type("text/plain; charset=utf-8").send(challenge);
  });

  app.post("/api/social/webhooks/youtube",async(request,reply)=>{
    if(!socialRuntime.youtubeWebSubEnabled)return reply.code(404).send();const body=rawBody(request.body);if(body.length>262144)return reply.code(413).send();
    for(const channel of xmlChannelIds(body))await wakeSocialIdentity("youtube",channel);
    return reply.code(204).send();
  });

  app.post("/api/social/webhooks/kick",async(request,reply)=>{
    if(!socialRuntime.kickWebhookEnabled)return reply.code(404).send({success:false,error:"WEBHOOK_DISABLED"});
    const body=rawBody(request.body);if(body.length>1024*1024)return reply.code(413).send();
    const id=String(request.headers["kick-event-message-id"]||""),stamp=String(request.headers["kick-event-message-timestamp"]||""),signature=String(request.headers["kick-event-signature"]||"");
    if(!id||!stamp||!signature||!timestampFresh(stamp))return reply.code(403).send({success:false,error:"INVALID_WEBHOOK_SIGNATURE"});
    try{
      const key=createPublicKey(await getKickPublicKey());const signed=Buffer.concat([Buffer.from(`${id}.${stamp}.`),body]);const sig=Buffer.from(signature,"base64");
      if(!verifySignature("RSA-SHA256",signed,key,sig))return reply.code(403).send({success:false,error:"INVALID_WEBHOOK_SIGNATURE"});
    }catch{return reply.code(403).send({success:false,error:"INVALID_WEBHOOK_SIGNATURE"});}
    const eventType=String(request.headers["kick-event-type"]||"");const version=String(request.headers["kick-event-version"]||"");if(eventType!=="livestream.status.updated"||(version&&version!=="1"))return reply.code(204).send();
    const payload=json(body);if(payload.is_live!==true)return reply.code(204).send();const broadcaster=payload.broadcaster&&typeof payload.broadcaster==="object"?payload.broadcaster:{};const external=String(broadcaster.user_id||broadcaster.broadcaster_user_id||"");if(external)await wakeSocialIdentity("kick",external);return reply.code(204).send();
  });

  app.get("/api/social/webhooks/facebook",async(request:any,reply)=>{
    const expected=socialRuntime.facebookWebhookVerifyToken;const provided=String(request.query?.["hub.verify_token"]||"");
    if(!socialRuntime.facebookWebhookEnabled||expected.length<32||String(request.query?.["hub.mode"]||"")!=="subscribe"||!safeEqual(expected,provided))return reply.code(403).send("Webhook not authorized");
    return reply.type("text/plain; charset=utf-8").send(String(request.query?.["hub.challenge"]||""));
  });

  app.post("/api/social/webhooks/facebook",async(request,reply)=>{
    if(!socialRuntime.facebookWebhookEnabled)return reply.code(404).send({success:false,error:"WEBHOOK_DISABLED"});
    const secret=process.env.FACEBOOK_CLIENT_SECRET?.trim()||process.env.META_CLIENT_SECRET?.trim()||"";if(!secret)return reply.code(503).send({success:false,error:"WEBHOOK_NOT_CONFIGURED"});
    const body=rawBody(request.body);if(body.length>1024*1024)return reply.code(413).send();const provided=String(request.headers["x-hub-signature-256"]||"");const expected=`sha256=${createHmac("sha256",secret).update(body).digest("hex")}`;if(!provided||!safeEqual(expected,provided))return reply.code(403).send({success:false,error:"INVALID_WEBHOOK_SIGNATURE"});
    const payload=json(body);if(payload.object!=="page")return {success:true};const entries=Array.isArray(payload.entry)?payload.entry:[];for(const item of entries.slice(0,200)){const id=String(item?.id||"");if(/^\d{1,64}$/.test(id))await wakeSocialIdentity("facebook",id);}return {success:true};
  });
}
