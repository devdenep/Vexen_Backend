import { createHash, randomBytes } from "node:crypto";
import { decryptSocialSecret, encryptSocialSecret } from "./crypto.js";
import { providerAppConfig, socialRuntime } from "./config.js";
import { requireSocialEvent, requireSocialProvider, type SocialEventType, type SocialProviderKey } from "./catalog.js";
import type { NormalizedSocialEvent, SocialPollIdentity } from "./types.js";

export type ResolvedSocialIdentity = {
  provider: SocialProviderKey;
  externalAccountId: string;
  handle: string;
  displayName: string;
  profileUrl: string;
  avatarUrl: string;
  connectionMode: "oauth" | "app_credentials" | "api_key";
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: Date | null;
  scopes?: string[];
  metadata?: Record<string, unknown>;
};

export type OAuthExchangeResult = {
  identity?: ResolvedSocialIdentity;
  pageSelection?: Array<{ id: string; name: string; avatarUrl?: string; accessToken: string }>;
  grant?: { accessToken: string; refreshToken?: string; tokenExpiresAt?: Date | null; scopes: string[]; metadata?: Record<string, unknown> };
};

function socialError(message: string, code="SOCIAL_PROVIDER_ERROR", statusCode=502): Error {
  return Object.assign(new Error(message), { code, statusCode });
}
function safeJson(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}
async function jsonRequest(url: string, init: RequestInit = {}): Promise<Record<string, any>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, headers: { Accept: "application/json", ...(init.headers ?? {}) } });
    let payload: Record<string, any> = {};
    try { payload = safeJson(await response.json()); } catch {}
    if (!response.ok || payload.error || payload.errors) {
      const raw = payload.message ?? (typeof payload.error === "string" ? payload.error : payload.error?.message) ?? `HTTP ${response.status}`;
      throw socialError(`El proveedor rechazó la solicitud: ${String(raw).slice(0,240)}`, response.status===429?"SOCIAL_RATE_LIMITED":"SOCIAL_PROVIDER_ERROR", response.status===429?429:502);
    }
    return payload;
  } catch (error) {
    if ((error as any)?.code) throw error;
    throw socialError("No se pudo conectar con el proveedor social.", "SOCIAL_PROVIDER_NETWORK");
  } finally { clearTimeout(timer); }
}
function form(data: Record<string,string>): URLSearchParams { const body=new URLSearchParams(); for(const [k,v] of Object.entries(data)) if(v) body.set(k,v); return body; }
function expiresAt(seconds: unknown): Date | null { const n=Number(seconds||0); return Number.isFinite(n)&&n>0?new Date(Date.now()+n*1000):null; }
function scopes(raw: unknown, fallback=""): string[] { return String(raw||fallback).split(/[ ,]+/).map(x=>x.trim()).filter(Boolean); }
function pkceChallenge(verifier:string):string { return createHash("sha256").update(verifier).digest("base64url"); }
export function createOAuthPkce(): { verifier:string; challenge:string } { const verifier=randomBytes(48).toString("base64url"); return {verifier,challenge:pkceChallenge(verifier)}; }

let twitchToken: { value:string; until:number } | null=null;
async function getTwitchToken():Promise<string>{
  const config=providerAppConfig("twitch"); if(!config.configured) throw socialError("Twitch no está configurado en Backend.","SOCIAL_PROVIDER_NOT_CONFIGURED",503);
  if(twitchToken&&twitchToken.until>Date.now()+120_000)return twitchToken.value;
  const body=await jsonRequest("https://id.twitch.tv/oauth2/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({client_id:config.clientId,client_secret:config.clientSecret,grant_type:"client_credentials"})});
  twitchToken={value:String(body.access_token||""),until:Date.now()+Math.max(300,Number(body.expires_in||300))*1000}; if(!twitchToken.value)throw socialError("Twitch no devolvió un App Access Token."); return twitchToken.value;
}
async function twitchGet(path:string, params:URLSearchParams):Promise<Record<string,any>>{ const config=providerAppConfig("twitch"); const token=await getTwitchToken(); return jsonRequest(`https://api.twitch.tv/helix${path}?${params.toString()}`,{headers:{Authorization:`Bearer ${token}`,"Client-Id":config.clientId}}); }


export async function createTwitchStreamOnlineSubscription(input:{broadcasterUserId:string;callback:string;secret:string}):Promise<{duplicate:boolean;id:string|null;status:string|null}>{
  const c=providerAppConfig("twitch");
  if(!c.configured)throw socialError("Twitch no está configurado en Backend.","SOCIAL_PROVIDER_NOT_CONFIGURED",503);
  const token=await getTwitchToken();
  const response=await fetch("https://api.twitch.tv/helix/eventsub/subscriptions",{
    method:"POST",
    headers:{Authorization:`Bearer ${token}`,"Client-Id":c.clientId,"Content-Type":"application/json",Accept:"application/json"},
    body:JSON.stringify({type:"stream.online",version:"1",condition:{broadcaster_user_id:input.broadcasterUserId},transport:{method:"webhook",callback:input.callback,secret:input.secret}})
  });
  if(response.status===409)return {duplicate:true,id:null,status:"enabled"};
  let payload:Record<string,any>={};try{payload=safeJson(await response.json());}catch{}
  if(!response.ok){const raw=payload.message??payload.error??`HTTP ${response.status}`;throw socialError(`Twitch EventSub rechazó la suscripción: ${String(raw).slice(0,240)}`,response.status===429?"SOCIAL_RATE_LIMITED":"SOCIAL_PROVIDER_ERROR",response.status===429?429:502);}
  const row=Array.isArray(payload.data)?payload.data[0]:null;
  return {duplicate:false,id:row?.id?String(row.id):null,status:row?.status?String(row.status):null};
}

export async function subscribeYouTubeWebSub(input:{channelId:string;callback:string;leaseSeconds:number}):Promise<void>{
  const body=new URLSearchParams({"hub.mode":"subscribe","hub.topic":`https://www.youtube.com/feeds/videos.xml?channel_id=${input.channelId}`,"hub.callback":input.callback,"hub.lease_seconds":String(input.leaseSeconds),"hub.verify":"async"});
  const response=await fetch("https://pubsubhubbub.appspot.com/subscribe",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","User-Agent":"VEXEN-CONTROL/YouTube-WebSub"},body});
  if(![202,204].includes(response.status))throw socialError(`YouTube WebSub rechazó la suscripción (HTTP ${response.status}).`,"SOCIAL_PROVIDER_ERROR",502);
}

let kickToken:{value:string;until:number}|null=null;
async function getKickAppToken():Promise<string>{ const c=providerAppConfig("kick");if(!c.clientId||!c.clientSecret)throw socialError("Kick no está configurado.","SOCIAL_PROVIDER_NOT_CONFIGURED",503);if(kickToken&&kickToken.until>Date.now()+120_000)return kickToken.value;const r=await jsonRequest("https://id.kick.com/oauth/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({grant_type:"client_credentials",client_id:c.clientId,client_secret:c.clientSecret})});kickToken={value:String(r.access_token||""),until:Date.now()+Math.max(Number(r.expires_in||300),300)*1000};if(!kickToken.value)throw socialError("Kick no devolvió App Access Token.");return kickToken.value;}


export async function subscribeKickLivestreamStatus(accessToken:string,broadcasterUserId:string):Promise<Record<string,unknown>>{
  const response=await fetch("https://api.kick.com/public/v1/events/subscriptions",{method:"POST",headers:{Authorization:`Bearer ${accessToken}`,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({broadcaster_user_id:Number(broadcasterUserId),events:[{name:"livestream.status.updated",version:1}]})});
  let payload:Record<string,any>={};try{payload=safeJson(await response.json());}catch{}
  if(!response.ok){const raw=payload.message??payload.error??`HTTP ${response.status}`;throw socialError(`Kick rechazó la suscripción webhook: ${String(raw).slice(0,240)}`,response.status===429?"SOCIAL_RATE_LIMITED":"SOCIAL_PROVIDER_ERROR",response.status===429?429:502);}
  const data=payload.data;return safeJson(Array.isArray(data)?data[0]:data);
}

let kickPublicKey:{value:string;until:number}|null=null;
export async function getKickPublicKey():Promise<string>{
  if(kickPublicKey&&kickPublicKey.until>Date.now())return kickPublicKey.value;
  const token=await getKickAppToken();
  const payload=await jsonRequest("https://api.kick.com/public/v1/public-key",{headers:{Authorization:`Bearer ${token}`}});
  const data=payload.data;const candidates=[data,payload.public_key,payload.key,...(data&&typeof data==="object"?[data.public_key,data.key]:[])];
  const value=candidates.map(v=>String(v||"").trim()).find(v=>v.includes("BEGIN PUBLIC KEY"));
  if(!value)throw socialError("Kick no devolvió una clave pública válida para webhooks.");
  kickPublicKey={value,until:Date.now()+6*60*60*1000};return value;
}

export async function subscribeFacebookPage(accessToken:string,pageId:string):Promise<void>{
  const q=new URLSearchParams({subscribed_fields:"feed,live_videos"});
  const response=await fetch(`https://graph.facebook.com/${socialRuntime.metaGraphVersion}/${encodeURIComponent(pageId)}/subscribed_apps?${q}`,{method:"POST",headers:{Authorization:`Bearer ${accessToken}`,Accept:"application/json"}});
  let payload:Record<string,any>={};try{payload=safeJson(await response.json());}catch{}
  if(!response.ok||payload.success===false){const raw=payload.message??payload.error?.message??`HTTP ${response.status}`;throw socialError(`Facebook rechazó la suscripción webhook: ${String(raw).slice(0,240)}`,"SOCIAL_PROVIDER_ERROR",502);}
}

function bestThumb(snippet:Record<string,any>):string { const thumbs=safeJson(snippet.thumbnails); for(const key of ["maxres","standard","high","medium","default"]){const url=String(safeJson(thumbs[key]).url||"");if(url)return url;}return ""; }

export async function resolveManualAccount(provider: SocialProviderKey, locator:string):Promise<ResolvedSocialIdentity>{
  if(provider==="twitch"){
    const value=locator.trim().replace(/^@/,""); let login=value;
    try{const u=new URL(value.includes("://")?value:`https://${value}`);if(u.hostname.toLowerCase().endsWith("twitch.tv"))login=u.pathname.split("/").filter(Boolean)[0]||"";}catch{}
    if(!/^[A-Za-z0-9_]{3,25}$/.test(login))throw socialError("Escribe un usuario o enlace válido de Twitch.","SOCIAL_LOCATOR_INVALID",400);
    const p=new URLSearchParams();p.append("login",login.toLowerCase());const body=await twitchGet("/users",p);const row=Array.isArray(body.data)?body.data[0]:null;if(!row)throw socialError("No encontramos ese canal de Twitch.","SOCIAL_ACCOUNT_NOT_FOUND",404);
    return {provider,externalAccountId:String(row.id),handle:String(row.login||login),displayName:String(row.display_name||row.login||login),profileUrl:`https://www.twitch.tv/${row.login||login}`,avatarUrl:String(row.profile_image_url||""),connectionMode:"app_credentials",metadata:{}};
  }
  if(provider==="youtube"){
    const c=providerAppConfig("youtube");if(!c.configured)throw socialError("YouTube no está configurado en Backend.","SOCIAL_PROVIDER_NOT_CONFIGURED",503);
    const raw=locator.trim();let kind:"id"|"handle"|"username"="handle",value=raw;
    if(/^UC[A-Za-z0-9_-]{20,}$/.test(raw)){kind="id";value=raw;}else if(raw.includes("youtube.com")){const u=new URL(raw.includes("://")?raw:`https://${raw}`);const parts=u.pathname.split("/").filter(Boolean);if(parts[0]==="channel"&&parts[1]){kind="id";value=parts[1];}else if(parts[0]==="user"&&parts[1]){kind="username";value=parts[1];}else if(parts[0]?.startsWith("@")){kind="handle";value=parts[0];}}else if(!value.startsWith("@"))value=`@${value}`;
    const q=new URLSearchParams({part:"snippet,contentDetails",maxResults:"1",key:c.apiKey});q.set(kind==="id"?"id":kind==="username"?"forUsername":"forHandle",value);const body=await jsonRequest(`https://www.googleapis.com/youtube/v3/channels?${q}`);const row=Array.isArray(body.items)?body.items[0]:null;if(!row)throw socialError("No encontramos ese canal de YouTube.","SOCIAL_ACCOUNT_NOT_FOUND",404);const sn=safeJson(row.snippet);const uploads=String(safeJson(safeJson(row.contentDetails).relatedPlaylists).uploads||"");
    return {provider,externalAccountId:String(row.id),handle:String(sn.customUrl||value),displayName:String(sn.title||value),profileUrl:`https://www.youtube.com/channel/${row.id}`,avatarUrl:bestThumb(sn),connectionMode:"api_key",metadata:{uploadsPlaylistId:uploads}};
  }
  throw socialError("Esta red se conecta mediante OAuth.","SOCIAL_OAUTH_REQUIRED",400);
}

export function authorizationUrl(provider: SocialProviderKey,state:string,challenge:string):string{
  const c=providerAppConfig(provider);if(!c.configured)throw socialError(`${requireSocialProvider(provider).name} no está configurado en Backend.`,"SOCIAL_PROVIDER_NOT_CONFIGURED",503);
  const u=(base:string,entries:Record<string,string>)=>{const x=new URL(base);Object.entries(entries).forEach(([k,v])=>x.searchParams.set(k,v));return x.toString();};
  if(provider==="tiktok")return u("https://www.tiktok.com/v2/auth/authorize/",{client_key:c.clientId,response_type:"code",scope:c.scopes,redirect_uri:c.redirectUri,state,code_challenge:challenge,code_challenge_method:"S256"});
  if(provider==="kick")return u("https://id.kick.com/oauth/authorize",{response_type:"code",client_id:c.clientId,redirect_uri:c.redirectUri,scope:c.scopes,state,code_challenge:challenge,code_challenge_method:"S256"});
  if(provider==="instagram")return u("https://www.instagram.com/oauth/authorize",{client_id:c.clientId,redirect_uri:c.redirectUri,response_type:"code",scope:c.scopes,state});
  if(provider==="facebook")return u(`https://www.facebook.com/${socialRuntime.metaGraphVersion}/dialog/oauth`,{client_id:c.clientId,redirect_uri:c.redirectUri,response_type:"code",scope:c.scopes,state});
  if(provider==="x")return u("https://x.com/i/oauth2/authorize",{response_type:"code",client_id:c.clientId,redirect_uri:c.redirectUri,scope:c.scopes,state,code_challenge:challenge,code_challenge_method:"S256"});
  throw socialError("Esa plataforma no usa OAuth de cuenta.","SOCIAL_OAUTH_NOT_SUPPORTED",400);
}

export async function exchangeOAuth(provider:SocialProviderKey,code:string,verifier:string):Promise<OAuthExchangeResult>{
  const c=providerAppConfig(provider);if(!c.configured)throw socialError("Proveedor OAuth no configurado.","SOCIAL_PROVIDER_NOT_CONFIGURED",503);
  if(provider==="tiktok"){
    const tok=await jsonRequest("https://open.tiktokapis.com/v2/oauth/token/",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({client_key:c.clientId,client_secret:c.clientSecret,code,grant_type:"authorization_code",redirect_uri:c.redirectUri,code_verifier:verifier})});const access=String(tok.access_token||"");if(!access)throw socialError("TikTok no devolvió access token.");const q=new URLSearchParams({fields:"open_id,union_id,avatar_url,display_name,username"});const profile=await jsonRequest(`https://open.tiktokapis.com/v2/user/info/?${q}`,{headers:{Authorization:`Bearer ${access}`}});const user=safeJson(profile.data).user||safeJson(profile.data);const id=String(user.open_id||user.union_id||"");if(!id)throw socialError("TikTok no devolvió identidad.");const handle=String(user.username||user.display_name||id);return {identity:{provider,externalAccountId:id,handle,displayName:String(user.display_name||handle),profileUrl:handle?`https://www.tiktok.com/@${handle}`:"",avatarUrl:String(user.avatar_url||""),connectionMode:"oauth",accessToken:access,refreshToken:String(tok.refresh_token||""),tokenExpiresAt:expiresAt(tok.expires_in),scopes:scopes(tok.scope,c.scopes),metadata:{refreshExpiresIn:Number(tok.refresh_expires_in||0)}}};
  }
  if(provider==="kick"){
    const tok=await jsonRequest("https://id.kick.com/oauth/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({grant_type:"authorization_code",client_id:c.clientId,client_secret:c.clientSecret,redirect_uri:c.redirectUri,code_verifier:verifier,code})});const access=String(tok.access_token||"");const users=await jsonRequest("https://api.kick.com/public/v1/users",{headers:{Authorization:`Bearer ${access}`}});const user=Array.isArray(users.data)?users.data[0]:null;if(!user)throw socialError("Kick no devolvió identidad.");const bid=String(user.user_id||user.id||"");const qp=new URLSearchParams();qp.append("broadcaster_user_id",bid);const chans=await jsonRequest(`https://api.kick.com/public/v1/channels?${qp}`,{headers:{Authorization:`Bearer ${access}`}});const ch=Array.isArray(chans.data)?chans.data[0]:{};const slug=String(ch.slug||user.name||user.username||bid);const metadata:Record<string,unknown>={kickVerifiedAt:new Date().toISOString()};if(socialRuntime.kickWebhookEnabled&&access){try{const sub=await subscribeKickLivestreamStatus(access,bid);metadata.kickWebhookSubscription=sub;metadata.kickWebhookSubscribedAt=new Date().toISOString();}catch(error){metadata.kickWebhookWarning=error instanceof Error?error.message:String(error);}}return {identity:{provider,externalAccountId:bid,handle:slug,displayName:String(ch.name||user.name||slug),profileUrl:`https://kick.com/${slug}`,avatarUrl:String(user.profile_picture||user.profile_pic||ch.banner_picture||""),connectionMode:"oauth",scopes:scopes(tok.scope,c.scopes),metadata}};
  }
  if(provider==="instagram"){
    const short=await jsonRequest("https://api.instagram.com/oauth/access_token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({client_id:c.clientId,client_secret:c.clientSecret,grant_type:"authorization_code",redirect_uri:c.redirectUri,code})});const shortToken=String(short.access_token||safeJson(Array.isArray(short.data)?short.data[0]:{}).access_token||"");if(!shortToken)throw socialError("Instagram no devolvió token.");const q=new URLSearchParams({grant_type:"ig_exchange_token",client_secret:c.clientSecret,access_token:shortToken});const long=await jsonRequest(`https://graph.instagram.com/access_token?${q}`);const access=String(long.access_token||"");const meq=new URLSearchParams({fields:"id,user_id,username,account_type,profile_picture_url"});const me=await jsonRequest(`https://graph.instagram.com/${socialRuntime.metaGraphVersion}/me?${meq}`,{headers:{Authorization:`Bearer ${access}`}});const id=String(me.user_id||me.id||"");const handle=String(me.username||id);return {identity:{provider,externalAccountId:id,handle,displayName:handle,profileUrl:`https://www.instagram.com/${handle}/`,avatarUrl:String(me.profile_picture_url||""),connectionMode:"oauth",accessToken:access,tokenExpiresAt:expiresAt(long.expires_in),scopes:["instagram_business_basic"],metadata:{accountType:String(me.account_type||"")}}};
  }
  if(provider==="facebook"){
    const q=new URLSearchParams({client_id:c.clientId,client_secret:c.clientSecret,redirect_uri:c.redirectUri,code});const short=await jsonRequest(`https://graph.facebook.com/${socialRuntime.metaGraphVersion}/oauth/access_token?${q}`);const q2=new URLSearchParams({client_id:c.clientId,client_secret:c.clientSecret,grant_type:"fb_exchange_token",fb_exchange_token:String(short.access_token||"")});const long=await jsonRequest(`https://graph.facebook.com/${socialRuntime.metaGraphVersion}/oauth/access_token?${q2}`);const access=String(long.access_token||"");const pagesQ=new URLSearchParams({fields:"id,name,access_token,tasks,picture",limit:"100"});const pages=await jsonRequest(`https://graph.facebook.com/${socialRuntime.metaGraphVersion}/me/accounts?${pagesQ}`,{headers:{Authorization:`Bearer ${access}`}});const list=(Array.isArray(pages.data)?pages.data:[]).filter((p:any)=>p?.id&&p?.access_token).map((p:any)=>({id:String(p.id),name:String(p.name||p.id),avatarUrl:String(safeJson(safeJson(p.picture).data).url||""),accessToken:String(p.access_token)}));if(!list.length)throw socialError("Facebook no devolvió Páginas administrables.");return {pageSelection:list,grant:{accessToken:access,tokenExpiresAt:expiresAt(long.expires_in),scopes:scopes(short.scope,c.scopes)}};
  }
  if(provider==="x"){
    const basic=Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64");const tok=await jsonRequest("https://api.x.com/2/oauth2/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Authorization:`Basic ${basic}`},body:form({code,grant_type:"authorization_code",redirect_uri:c.redirectUri,code_verifier:verifier,client_id:c.clientId})});const access=String(tok.access_token||"");const me=await jsonRequest("https://api.x.com/2/users/me?user.fields=id,name,username,profile_image_url,protected",{headers:{Authorization:`Bearer ${access}`}});const user=safeJson(me.data);if(user.protected!==false)throw socialError("La cuenta de X debe ser pública.","SOCIAL_PUBLIC_ACCOUNT_REQUIRED",400);const handle=String(user.username||"");return {identity:{provider,externalAccountId:String(user.id||""),handle,displayName:String(user.name||handle),profileUrl:`https://x.com/${handle}`,avatarUrl:String(user.profile_image_url||""),connectionMode:"oauth",accessToken:access,refreshToken:String(tok.refresh_token||""),tokenExpiresAt:expiresAt(tok.expires_in),scopes:scopes(tok.scope,c.scopes)}};
  }
  throw socialError("OAuth no disponible para este proveedor.","SOCIAL_OAUTH_NOT_SUPPORTED",400);
}

export function identityForFacebookPage(page:{id:string;name:string;avatarUrl?:string;accessToken:string}):ResolvedSocialIdentity { return {provider:"facebook",externalAccountId:page.id,handle:page.name,displayName:page.name,profileUrl:`https://www.facebook.com/${page.id}`,avatarUrl:page.avatarUrl||"",connectionMode:"oauth",accessToken:page.accessToken,scopes:["pages_show_list","pages_read_engagement","pages_manage_metadata"]}; }

export function secureIdentity(input:ResolvedSocialIdentity){return {...input,accessTokenEncrypted:input.accessToken?encryptSocialSecret(input.accessToken):null,refreshTokenEncrypted:input.refreshToken?encryptSocialSecret(input.refreshToken):null};}

async function maybeRefresh(identity:SocialPollIdentity):Promise<{access:string;refresh:string}>{
  let access=decryptSocialSecret(identity.accessTokenEncrypted),refresh=decryptSocialSecret(identity.refreshTokenEncrypted);const expiry=identity.tokenExpiresAt?Date.parse(identity.tokenExpiresAt):0;if(!access)return {access,refresh};if(!expiry||expiry>Date.now()+7*24*3600_000)return {access,refresh};const c=providerAppConfig(identity.provider);
  if(identity.provider==="instagram") {const q=new URLSearchParams({grant_type:"ig_refresh_token",access_token:access});const r=await jsonRequest(`https://graph.instagram.com/refresh_access_token?${q}`);access=String(r.access_token||access);return {access,refresh};}
  if(identity.provider==="x"&&refresh){const basic=Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64");const r=await jsonRequest("https://api.x.com/2/oauth2/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Authorization:`Basic ${basic}`},body:form({grant_type:"refresh_token",refresh_token:refresh,client_id:c.clientId})});access=String(r.access_token||access);refresh=String(r.refresh_token||refresh);return {access,refresh};}
  if(identity.provider==="tiktok"&&refresh){const r=await jsonRequest("https://open.tiktokapis.com/v2/oauth/token/",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({client_key:c.clientId,client_secret:c.clientSecret,grant_type:"refresh_token",refresh_token:refresh})});access=String(r.access_token||access);refresh=String(r.refresh_token||refresh);}
  return {access,refresh};
}

export async function pollProvider(identity:SocialPollIdentity,state:Record<string,unknown>):Promise<{events:NormalizedSocialEvent[];state:Record<string,unknown>;nextSeconds:number}>{
  const def=requireSocialProvider(identity.provider);const events:NormalizedSocialEvent[]=[];const next={...state};
  const common=(eventType:SocialEventType,externalId:string,title:string,link:string,thumbnail:string,publishedAt:string|null,vars:Record<string,unknown>):NormalizedSocialEvent=>({provider:identity.provider,eventType,externalId,title:title||def.name,contentUrl:link,thumbnailUrl:thumbnail||null,publishedAt,variables:{creator:identity.displayName,account_handle:identity.handle||"",account_avatar:identity.avatarUrl||"",profile_url:identity.profileUrl||"",platform:def.name,event:requireSocialEvent(identity.provider,eventType).label,title,link,thumbnail,published_at:publishedAt||"",...vars}});
  if(identity.provider==="twitch"){
    const p=new URLSearchParams();p.append("user_id",identity.externalAccountId);const body=await twitchGet("/streams",p);const live=Array.isArray(body.data)?body.data[0]:null;if(live){const id=String(live.id||"");if(id&&next.lastLiveId!==id)events.push(common("stream_online",id,String(live.title||"Directo en Twitch"),`https://www.twitch.tv/${live.user_login||identity.handle||""}`,String(live.thumbnail_url||"").replace("{width}","1280").replace("{height}","720"),String(live.started_at||""),{game:String(live.game_name||""),viewer_count:Number(live.viewer_count||0),started_at:String(live.started_at||"")}));next.lastLiveId=id;}else next.lastLiveId="";
    const clipsP=new URLSearchParams({broadcaster_id:identity.externalAccountId,first:"20"});const clips=await twitchGet("/clips",clipsP);const rows=Array.isArray(clips.data)?clips.data:[];const newest=rows[0];if(!next.clipBaseline){next.clipBaseline=true;next.lastClipId=String(newest?.id||"");}else{for(const row of rows){const id=String(row.id||"");if(!id||id===next.lastClipId)break;events.push(common("new_clip",id,String(row.title||"Nuevo clip"),String(row.url||""),String(row.thumbnail_url||""),String(row.created_at||""),{duration:Number(row.duration||0),view_count:Number(row.view_count||0)}));}if(newest?.id)next.lastClipId=String(newest.id);}
    return {events,state:next,nextSeconds:30};
  }
  if(identity.provider==="youtube"){
    const c=providerAppConfig("youtube");const playlist=String(identity.metadata.uploadsPlaylistId||"");if(!playlist)return {events,state:next,nextSeconds:600};const q=new URLSearchParams({part:"snippet,contentDetails",playlistId:playlist,maxResults:"20",key:c.apiKey});const uploads=await jsonRequest(`https://www.googleapis.com/youtube/v3/playlistItems?${q}`);const rows=Array.isArray(uploads.items)?uploads.items:[];const ids=rows.map((r:any)=>String(safeJson(r.contentDetails).videoId||"")).filter(Boolean);if(!ids.length)return {events,state:next,nextSeconds:600};const vq=new URLSearchParams({part:"snippet,contentDetails,liveStreamingDetails,status",id:ids.join(","),maxResults:"50",key:c.apiKey});const details=await jsonRequest(`https://www.googleapis.com/youtube/v3/videos?${vq}`);const videos=Array.isArray(details.items)?details.items:[];const latest=videos[0];if(!next.uploadBaseline){next.uploadBaseline=true;next.lastVideoId=String(latest?.id||"");}else{for(const v of videos){const id=String(v.id||"");if(!id||id===next.lastVideoId)break;const sn=safeJson(v.snippet),live=safeJson(v.liveStreamingDetails);const published=String(sn.publishedAt||"");const actual=String(live.actualStartTime||"");if(actual&&(!live.actualEndTime)){events.push(common("stream_online",id,String(sn.title||"Directo en YouTube"),`https://www.youtube.com/watch?v=${id}`,bestThumb(sn),actual,{started_at:actual,concurrent_viewers:Number(live.concurrentViewers||0)}));continue;}const duration=String(safeJson(v.contentDetails).duration||"");const sec=parseIsoDuration(duration);const text=`${sn.title||""} ${sn.description||""} ${(sn.tags||[]).join(" ")}`.toLowerCase();const isShort=sec>0&&sec<=180&&(text.includes("#short")||String(sn.title||"").toLowerCase().includes("short"));events.push(common(isShort?"new_short":"new_video",id,String(sn.title||"Nuevo video"),isShort?`https://www.youtube.com/shorts/${id}`:`https://www.youtube.com/watch?v=${id}`,bestThumb(sn),published,{}));}if(latest?.id)next.lastVideoId=String(latest.id);}
    return {events,state:next,nextSeconds:600};
  }
  const token=await maybeRefresh(identity);if(!token.access&&identity.provider!=="kick")throw socialError(`${def.name} requiere reconectar la cuenta.`,"SOCIAL_RECONNECT_REQUIRED",401);
  if(identity.provider==="tiktok"){
    const r=await jsonRequest("https://open.tiktokapis.com/v2/video/list/?fields=id,create_time,cover_image_url,share_url,video_description,duration,title",{method:"POST",headers:{Authorization:`Bearer ${token.access}`,"Content-Type":"application/json"},body:JSON.stringify({max_count:20})});const rows=Array.isArray(safeJson(r.data).videos)?safeJson(r.data).videos:[];const newest=rows[0];if(!next.videoBaseline){next.videoBaseline=true;next.lastVideoId=String(newest?.id||"");}else{for(const v of rows){const id=String(v.id||"");if(!id||id===next.lastVideoId)break;const when=v.create_time?new Date(Number(v.create_time)*1000).toISOString():null;events.push(common("new_video",id,String(v.title||v.video_description||"Nuevo video"),String(v.share_url||`https://www.tiktok.com/@${identity.handle||""}/video/${id}`),String(v.cover_image_url||""),when,{duration:Number(v.duration||0)}));}if(newest?.id)next.lastVideoId=String(newest.id);}
    return {events,state:next,nextSeconds:60};
  }
  if(identity.provider==="kick"){
    const app=await getKickAppToken();const q=new URLSearchParams();q.append("broadcaster_user_id",identity.externalAccountId);const r=await jsonRequest(`https://api.kick.com/public/v1/channels?${q}`,{headers:{Authorization:`Bearer ${app}`}});const ch=Array.isArray(r.data)?r.data[0]:null;const stream=safeJson(ch?.stream);const live=Boolean(stream.is_live??ch?.is_live);const started=String(stream.start_time||ch?.started_at||"");const id=live?`${identity.externalAccountId}:${started||"live"}`:"";if(live&&id&&next.lastLiveId!==id){events.push(common("stream_online",id,String(ch?.stream_title||ch?.title||"Directo en Kick"),`https://kick.com/${ch?.slug||identity.handle||""}`,String(ch?.thumbnail?.url||ch?.thumbnail_url||""),started||null,{game:String(safeJson(ch?.category).name||safeJson(stream.category).name||""),viewer_count:Number(stream.viewer_count||ch?.viewer_count||0),started_at:started}));next.lastLiveId=id;}if(!live)next.lastLiveId="";return {events,state:next,nextSeconds:60};
  }
  if(identity.provider==="instagram"){
    const q=new URLSearchParams({fields:"id,caption,media_type,media_product_type,media_url,permalink,thumbnail_url,timestamp",limit:"50"});const r=await jsonRequest(`https://graph.instagram.com/${socialRuntime.metaGraphVersion}/${identity.externalAccountId}/media?${q}`,{headers:{Authorization:`Bearer ${token.access}`}});const rows=Array.isArray(r.data)?r.data:[];return baselineRows(rows,"ig",next,(v:any)=>{const type=String(v.media_product_type||"").toUpperCase()==="REELS"?"new_reel":"new_post";return common(type,String(v.id),String(v.caption||"Nueva publicación"),String(v.permalink||""),String(v.thumbnail_url||v.media_url||""),String(v.timestamp||""),{text:String(v.caption||""),media_type:String(v.media_type||"")});},300);
  }
  if(identity.provider==="facebook"){
    const all:any[]=[];for(const [stream,eventType] of [["posts","new_post"],["video_reels","new_reel"],["live_videos","stream_online"],["videos","new_video"]] as const){const fields=stream==="posts"?"id,message,created_time,permalink_url,full_picture":stream==="video_reels"?"id,description,created_time,permalink_url,picture":stream==="live_videos"?"id,title,description,creation_time,status,permalink_url":"id,title,description,created_time,permalink_url,picture,live_status";const q=new URLSearchParams({fields,limit:"25"});const r=await jsonRequest(`https://graph.facebook.com/${socialRuntime.metaGraphVersion}/${identity.externalAccountId}/${stream}?${q}`,{headers:{Authorization:`Bearer ${token.access}`}});for(const v of (Array.isArray(r.data)?r.data:[])){if(stream==="live_videos"&&String(v.status||"")!=="LIVE")continue;if(stream==="videos"&&["LIVE","LIVE_STOPPED","LIVE_PLANNED","SCHEDULED","PROCESSING"].includes(String(v.live_status||"").toUpperCase()))continue;all.push({...v,_eventType:eventType});}}
    all.sort((a,b)=>Date.parse(String(b.created_time||b.creation_time||0))-Date.parse(String(a.created_time||a.creation_time||0)));return baselineRows(all,"fb",next,(v:any)=>common(v._eventType,String(v.id),String(v.message||v.title||v.description||"Nueva publicación"),String(v.permalink_url||`https://www.facebook.com/${v.id}`),String(v.full_picture||v.picture||""),String(v.created_time||v.creation_time||""),{text:String(v.message||v.description||"")} ),300);
  }
  if(identity.provider==="x"){
    const q=new URLSearchParams({max_results:"100",exclude:"replies,retweets","tweet.fields":"id,text,created_at,referenced_tweets,attachments,author_id",expansions:"attachments.media_keys","media.fields":"url,preview_image_url,type"});if(next.sinceId)q.set("since_id",String(next.sinceId));const r=await jsonRequest(`https://api.x.com/2/users/${identity.externalAccountId}/tweets?${q}`,{headers:{Authorization:`Bearer ${token.access}`}});const media=new Map((Array.isArray(safeJson(r.includes).media)?safeJson(r.includes).media:[]).map((m:any)=>[String(m.media_key),m]));const rows=Array.isArray(r.data)?r.data:[];for(const v of [...rows].reverse()){const refs=new Set((Array.isArray(v.referenced_tweets)?v.referenced_tweets:[]).map((x:any)=>String(x.type)));if(refs.has("replied_to")||refs.has("retweeted"))continue;const key=(Array.isArray(safeJson(v.attachments).media_keys)?safeJson(v.attachments).media_keys:[])[0];const m=media.get(String(key)) as any;events.push(common("new_post",String(v.id),String(v.text||"Nueva publicación"),`https://x.com/i/status/${v.id}`,String(m?.type==="photo"?m.url:m?.preview_image_url||""),String(v.created_at||""),{text:String(v.text||""),is_quote:refs.has("quoted")}));}if(rows[0]?.id)next.sinceId=String(rows[0].id);return {events,state:next,nextSeconds:900};
  }
  return {events,state:next,nextSeconds:300};
}

function parseIsoDuration(value:string):number{const m=/^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value.toUpperCase());if(!m)return 0;return Number(m[1]||0)*86400+Number(m[2]||0)*3600+Number(m[3]||0)*60+Number(m[4]||0);}
function baselineRows(rows:any[],key:string,state:Record<string,unknown>,factory:(v:any)=>NormalizedSocialEvent,nextSeconds:number){const next={...state};const marker=`${key}LastId`,baseline=`${key}Baseline`;const newest=rows[0];const events:NormalizedSocialEvent[]=[];if(!next[baseline]){next[baseline]=true;next[marker]=String(newest?.id||"");}else{for(const row of rows){const id=String(row.id||"");if(!id||id===next[marker])break;const event=factory(row);if(event.contentUrl)events.push(event);}if(newest?.id)next[marker]=String(newest.id);}return {events,state:next,nextSeconds};}
