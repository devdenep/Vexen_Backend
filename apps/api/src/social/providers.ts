import { createHash, randomBytes } from "node:crypto";
import { decryptSocialSecret, encryptSocialSecret } from "./crypto.js";
import { collectNewSocialRows } from "./pagination.js";
import { saveRefreshedSocialTokens } from "./store.js";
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
async function providerFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url,{...init,signal:init.signal??AbortSignal.timeout(20_000)});
}
async function jsonRequest(url: string, init: RequestInit = {}): Promise<Record<string, any>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await providerFetch(url, { ...init, signal: controller.signal, headers: { Accept: "application/json", ...(init.headers ?? {}) } });
    let payload: Record<string, any> = {};
    try { payload = safeJson(await response.json()); } catch {}
    const providerError = payload.error && !(typeof payload.error === "object" && payload.error.code === "ok");
    if (!response.ok || providerError || (Array.isArray(payload.errors) ? payload.errors.length : payload.errors)) {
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
  const response=await providerFetch("https://api.twitch.tv/helix/eventsub/subscriptions",{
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
  const response=await providerFetch("https://pubsubhubbub.appspot.com/subscribe",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","User-Agent":"VEXEN-CONTROL/YouTube-WebSub"},body});
  if(![202,204].includes(response.status))throw socialError(`YouTube WebSub rechazó la suscripción (HTTP ${response.status}).`,"SOCIAL_PROVIDER_ERROR",502);
}

let kickToken:{value:string;until:number}|null=null;
async function getKickAppToken():Promise<string>{ const c=providerAppConfig("kick");if(!c.clientId||!c.clientSecret)throw socialError("Kick no está configurado.","SOCIAL_PROVIDER_NOT_CONFIGURED",503);if(kickToken&&kickToken.until>Date.now()+120_000)return kickToken.value;const r=await jsonRequest("https://id.kick.com/oauth/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({grant_type:"client_credentials",client_id:c.clientId,client_secret:c.clientSecret})});kickToken={value:String(r.access_token||""),until:Date.now()+Math.max(Number(r.expires_in||300),300)*1000};if(!kickToken.value)throw socialError("Kick no devolvió App Access Token.");return kickToken.value;}


export async function subscribeKickLivestreamStatus(accessToken:string,broadcasterUserId:string):Promise<Record<string,unknown>>{
  const response=await providerFetch("https://api.kick.com/public/v1/events/subscriptions",{method:"POST",headers:{Authorization:`Bearer ${accessToken}`,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({method:"webhook",broadcaster_user_id:Number(broadcasterUserId),events:[{name:"livestream.status.updated",version:1}]})});
  if(response.status===409)return {duplicate:true};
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
  const response=await providerFetch(`https://graph.facebook.com/${socialRuntime.metaGraphVersion}/${encodeURIComponent(pageId)}/subscribed_apps?${q}`,{method:"POST",headers:{Authorization:`Bearer ${accessToken}`,Accept:"application/json"}});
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
    const tok=await jsonRequest("https://id.kick.com/oauth/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({grant_type:"authorization_code",client_id:c.clientId,client_secret:c.clientSecret,redirect_uri:c.redirectUri,code_verifier:verifier,code})});const access=String(tok.access_token||"");const users=await jsonRequest("https://api.kick.com/public/v1/users",{headers:{Authorization:`Bearer ${access}`}});const user=Array.isArray(users.data)?users.data[0]:null;if(!user)throw socialError("Kick no devolvió identidad.");const bid=String(user.user_id||user.id||"");const qp=new URLSearchParams();qp.append("broadcaster_user_id",bid);const chans=await jsonRequest(`https://api.kick.com/public/v1/channels?${qp}`,{headers:{Authorization:`Bearer ${access}`}});const ch=Array.isArray(chans.data)?chans.data[0]:{};const slug=String(ch.slug||user.name||user.username||bid);const metadata:Record<string,unknown>={kickVerifiedAt:new Date().toISOString()};if(socialRuntime.kickWebhookEnabled&&access){try{const sub=await subscribeKickLivestreamStatus(access,bid);metadata.kickWebhookSubscription=sub;metadata.kickWebhookSubscribedAt=new Date().toISOString();}catch(error){metadata.kickWebhookWarning=error instanceof Error?error.message:String(error);}}return {identity:{provider,externalAccountId:bid,handle:slug,displayName:String(ch.name||user.name||slug),profileUrl:`https://kick.com/${slug}`,avatarUrl:String(user.profile_picture||user.profile_pic||ch.banner_picture||""),connectionMode:"oauth",accessToken:access,refreshToken:String(tok.refresh_token||""),tokenExpiresAt:expiresAt(tok.expires_in),scopes:scopes(tok.scope,c.scopes),metadata}};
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

export async function maybeRefresh(identity:SocialPollIdentity):Promise<{access:string;refresh:string}>{
  let access=decryptSocialSecret(identity.accessTokenEncrypted),refresh=decryptSocialSecret(identity.refreshTokenEncrypted);
  const expiry=identity.tokenExpiresAt?Date.parse(identity.tokenExpiresAt):0;
  const threshold=identity.provider==="instagram"?7*24*3600_000:5*60_000;
  if(!access||!expiry||expiry>Date.now()+threshold)return {access,refresh};
  const c=providerAppConfig(identity.provider);
  let result:Record<string,any>|null=null;
  if(identity.provider==="instagram"){
    const q=new URLSearchParams({grant_type:"ig_refresh_token",access_token:access});
    result=await jsonRequest(`https://graph.instagram.com/refresh_access_token?${q}`);
  }else if(identity.provider==="x"&&refresh){
    const basic=Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64");
    result=await jsonRequest("https://api.x.com/2/oauth2/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Authorization:`Basic ${basic}`},body:form({grant_type:"refresh_token",refresh_token:refresh,client_id:c.clientId})});
  }else if(identity.provider==="tiktok"&&refresh){
    result=await jsonRequest("https://open.tiktokapis.com/v2/oauth/token/",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({client_key:c.clientId,client_secret:c.clientSecret,grant_type:"refresh_token",refresh_token:refresh})});
  }else if(identity.provider==="kick"&&refresh){
    result=await jsonRequest("https://id.kick.com/oauth/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form({client_id:c.clientId,client_secret:c.clientSecret,grant_type:"refresh_token",refresh_token:refresh})});
  }
  if(result){
    if(!result.access_token)throw socialError("El proveedor no devolvió el token renovado.");
    access=String(result.access_token);refresh=String(result.refresh_token||refresh);
    await saveRefreshedSocialTokens(identity,access,refresh,expiresAt(result.expires_in));
  }else if(expiry<=Date.now())throw socialError("La autorización venció. Reconecta la cuenta.","SOCIAL_RECONNECT_REQUIRED",401);
  return {access,refresh};
}

export async function pollProvider(identity:SocialPollIdentity,state:Record<string,unknown>):Promise<{events:NormalizedSocialEvent[];state:Record<string,unknown>;nextSeconds:number}>{
  const def=requireSocialProvider(identity.provider),events:NormalizedSocialEvent[]=[];
  let next={...state};
  const result=()=>({events,state:next,nextSeconds:socialRuntime.pollIntervalSeconds});
  const common=(eventType:SocialEventType,externalId:string,title:string,link:string,thumbnail:string,publishedAt:string|null,vars:Record<string,unknown>):NormalizedSocialEvent=>({provider:identity.provider,eventType,externalId,title:title||def.name,contentUrl:link,thumbnailUrl:thumbnail||null,publishedAt:publishedAt||null,variables:{creator:identity.displayName,account_handle:identity.handle||"",account_avatar:identity.avatarUrl||"",profile_url:identity.profileUrl||"",platform:def.name,event:requireSocialEvent(identity.provider,eventType).label,title,link,thumbnail,published_at:publishedAt||"",...vars}});
  const collect=async(key:string,fetchPage:(cursor:string|null)=>Promise<{items:any[];nextCursor?:string|null}>)=>{
    const collected=await collectNewSocialRows<any>(key,next,row=>String(row.id||""),fetchPage);
    next=collected.state;return collected.rows;
  };
  if(identity.provider==="twitch"){
    const p=new URLSearchParams({user_id:identity.externalAccountId});
    const live=(await twitchGet("/streams",p)).data?.[0];
    if(live){const id=String(live.id||"");if(id&&next.lastLiveId!==id)events.push(common("stream_online",id,String(live.title||"Directo en Twitch"),`https://www.twitch.tv/${live.user_login||identity.handle||""}`,String(live.thumbnail_url||"").replace("{width}","1280").replace("{height}","720"),String(live.started_at||""),{game:String(live.game_name||""),viewer_count:Number(live.viewer_count||0),started_at:String(live.started_at||"")}));next.lastLiveId=id;}else next.lastLiveId="";
    // Twitch clips are ordered by views, so use a fixed time window rather than an ID sentinel.
    if(!next.clipSince){next.clipSince=new Date().toISOString();return result();}
    const end=String(next.clipWindowEnd||new Date().toISOString());
    const start=new Date(Math.max(0,Date.parse(String(next.clipSince))-120_000)).toISOString();
    let cursor=String(next.clipWindowCursor||"");
    for(let page=0;page<socialRuntime.maxPagesPerCycle;page++){
      const q=new URLSearchParams({broadcaster_id:identity.externalAccountId,first:"100",started_at:start,ended_at:end});if(cursor)q.set("after",cursor);
      const r=await twitchGet("/clips",q);
      for(const row of (Array.isArray(r.data)?r.data:[]))events.push(common("new_clip",String(row.id),String(row.title||"Nuevo clip"),String(row.url||""),String(row.thumbnail_url||""),String(row.created_at||""),{duration:Number(row.duration||0),view_count:Number(row.view_count||0)}));
      const following=String(r.pagination?.cursor||"");
      if(!following||following===cursor){next.clipSince=end;delete next.clipWindowCursor;delete next.clipWindowEnd;break;}
      cursor=following;next.clipWindowCursor=cursor;next.clipWindowEnd=end;
    }
    return result();
  }
  if(identity.provider==="youtube"){
    const c=providerAppConfig("youtube"),playlist=String(identity.metadata.uploadsPlaylistId||"");if(!playlist)return result();
    if(next.uploadBaseline&&!next.ytBaseline){next.ytBaseline=true;next.ytLastId=next.lastVideoId;}
    const rows=await collect("yt",async cursor=>{
      const q=new URLSearchParams({part:"snippet,contentDetails",playlistId:playlist,maxResults:"20",key:c.apiKey});if(cursor)q.set("pageToken",cursor);
      // An uploads playlist can be unavailable until a channel has its first public upload.
      // Only treat that 404 as an empty feed after confirming the channel still owns this playlist.
      const uploads=await (async()=>{
        const response=await providerFetch(`https://www.googleapis.com/youtube/v3/playlistItems?${q}`);
        if(response.status!==404){
          let body:Record<string,any>={};
          try{body=safeJson(await response.json());}catch{}
          if(!response.ok||body.error){
            const raw=body.message??(typeof body.error==="string"?body.error:body.error?.message)??`HTTP ${response.status}`;
            throw socialError(`El proveedor rechazó la solicitud: ${String(raw).slice(0,240)}`,response.status===429?"SOCIAL_RATE_LIMITED":"SOCIAL_PROVIDER_ERROR",response.status===429?429:502);
          }
          return body;
        }
        // Do not suppress a stale/incorrect playlistId or an unknown/deleted channel.
        const cq=new URLSearchParams({part:"contentDetails",id:identity.externalAccountId,key:c.apiKey});
        const channel=await jsonRequest(`https://www.googleapis.com/youtube/v3/channels?${cq}`);
        const found=Array.isArray(channel.items)?channel.items[0]:null;
        const expected=String(safeJson(safeJson(found).contentDetails).relatedPlaylists?.uploads||"");
        if(!found||expected!==playlist)throw socialError("La playlist de subidas de YouTube no coincide con el canal. Vuelve a vincular la cuenta.","SOCIAL_YOUTUBE_PLAYLIST_INVALID",502);
        return {items:[]};
      })();
      const ids=(Array.isArray(uploads.items)?uploads.items:[]).map((r:any)=>String(r.contentDetails?.videoId||"")).filter(Boolean);
      if(!ids.length)return {items:[]};
      const vq=new URLSearchParams({part:"snippet,contentDetails,liveStreamingDetails,status",id:ids.join(","),key:c.apiKey});
      const details=await jsonRequest(`https://www.googleapis.com/youtube/v3/videos?${vq}`);
      const map=new Map((Array.isArray(details.items)?details.items:[]).map((v:any)=>[String(v.id),v]));
      const items=ids.map((id:string)=>map.get(id)).filter(Boolean) as any[];
      // Lives may start after their video was already present in the uploads playlist.
      for(const v of items){const live=safeJson(v.liveStreamingDetails),sn=safeJson(v.snippet);if(live.actualStartTime&&!live.actualEndTime)events.push(common("stream_online",String(v.id),String(sn.title||"Directo en YouTube"),`https://www.youtube.com/watch?v=${v.id}`,bestThumb(sn),String(live.actualStartTime),{started_at:live.actualStartTime,concurrent_viewers:Number(live.concurrentViewers||0)}));}
      return {items,nextCursor:uploads.nextPageToken};
    });
    for(const v of rows){const sn=safeJson(v.snippet),live=safeJson(v.liveStreamingDetails);if(live.scheduledStartTime&&!live.actualStartTime||live.actualStartTime&&!live.actualEndTime)continue;const sec=parseIsoDuration(String(v.contentDetails?.duration||"")),text=`${sn.title||""} ${sn.description||""} ${(sn.tags||[]).join(" ")}`.toLowerCase();const short=sec>0&&sec<=180&&text.includes("short");events.push(common(short?"new_short":"new_video",String(v.id),String(sn.title||"Nuevo video"),short?`https://www.youtube.com/shorts/${v.id}`:`https://www.youtube.com/watch?v=${v.id}`,bestThumb(sn),String(sn.publishedAt||""),{}));}
    return result();
  }
  const token=await maybeRefresh(identity);
  if(!token.access&&identity.provider!=="kick")throw socialError(`${def.name} requiere reconectar la cuenta.`,"SOCIAL_RECONNECT_REQUIRED",401);
  if(identity.provider==="tiktok"){
    if(next.videoBaseline&&!next.ttBaseline){next.ttBaseline=true;next.ttLastId=next.lastVideoId;}
    const rows=await collect("tt",async cursor=>{const r=await jsonRequest("https://open.tiktokapis.com/v2/video/list/?fields=id,create_time,cover_image_url,share_url,video_description,duration,title",{method:"POST",headers:{Authorization:`Bearer ${token.access}`,"Content-Type":"application/json"},body:JSON.stringify({max_count:20,...(cursor?{cursor:Number(cursor)}:{})})});const data=safeJson(r.data);return {items:Array.isArray(data.videos)?data.videos:[],nextCursor:data.has_more?String(data.cursor):null};});
    for(const v of rows)events.push(common("new_video",String(v.id),String(v.title||v.video_description||"Nuevo video"),String(v.share_url||`https://www.tiktok.com/@${identity.handle||""}/video/${v.id}`),String(v.cover_image_url||""),v.create_time?new Date(Number(v.create_time)*1000).toISOString():null,{duration:Number(v.duration||0)}));
    return result();
  }
  if(identity.provider==="kick"){
    const app=await getKickAppToken(),q=new URLSearchParams({broadcaster_user_id:identity.externalAccountId});
    const r=await jsonRequest(`https://api.kick.com/public/v1/channels?${q}`,{headers:{Authorization:`Bearer ${app}`}}),ch=r.data?.[0],stream=safeJson(ch?.stream);
    const live=Boolean(stream.is_live??ch?.is_live),started=String(stream.start_time||ch?.started_at||""),id=live?`${identity.externalAccountId}:${started||"live"}`:"";
    if(live&&id&&next.lastLiveId!==id){events.push(common("stream_online",id,String(ch?.stream_title||ch?.title||"Directo en Kick"),`https://kick.com/${ch?.slug||identity.handle||""}`,String(ch?.thumbnail?.url||ch?.thumbnail_url||""),started||null,{game:String(ch?.category?.name||stream.category?.name||""),viewer_count:Number(stream.viewer_count||ch?.viewer_count||0),started_at:started}));next.lastLiveId=id;}if(!live)next.lastLiveId="";
    return result();
  }
  if(identity.provider==="instagram"){
    const rows=await collect("ig",async cursor=>{const q=new URLSearchParams({fields:"id,caption,media_type,media_product_type,media_url,permalink,thumbnail_url,timestamp",limit:"50"});if(cursor)q.set("after",cursor);const r=await jsonRequest(`https://graph.instagram.com/${socialRuntime.metaGraphVersion}/${identity.externalAccountId}/media?${q}`,{headers:{Authorization:`Bearer ${token.access}`}});return {items:Array.isArray(r.data)?r.data:[],nextCursor:r.paging?.next?r.paging?.cursors?.after:null};});
    for(const v of rows)events.push(common(String(v.media_product_type||"").toUpperCase()==="REELS"?"new_reel":"new_post",String(v.id),String(v.caption||"Nueva publicación"),String(v.permalink||""),String(v.thumbnail_url||v.media_url||""),String(v.timestamp||""),{text:String(v.caption||""),media_type:String(v.media_type||"")}));
    return result();
  }
  if(identity.provider==="facebook"){
    for(const [stream,eventType] of [["posts","new_post"],["video_reels","new_reel"],["live_videos","stream_online"],["videos","new_video"]] as const){
      const fields=stream==="posts"?"id,message,created_time,permalink_url,full_picture":stream==="video_reels"?"id,description,created_time,permalink_url,picture":stream==="live_videos"?"id,title,description,creation_time,status,permalink_url":"id,title,description,created_time,permalink_url,picture,live_status";
      const rows=await collect(`fb_${stream}`,async cursor=>{const q=new URLSearchParams({fields,limit:"25"});if(cursor)q.set("after",cursor);const r=await jsonRequest(`https://graph.facebook.com/${socialRuntime.metaGraphVersion}/${identity.externalAccountId}/${stream}?${q}`,{headers:{Authorization:`Bearer ${token.access}`}});const items=Array.isArray(r.data)?r.data:[];
        if(stream==="live_videos")for(const v of items)if(v.status==="LIVE")events.push(common("stream_online",String(v.id),String(v.title||"Directo en Facebook"),String(v.permalink_url||`https://www.facebook.com/${v.id}`),"",String(v.creation_time||""),{}));
        return {items,nextCursor:r.paging?.next?r.paging?.cursors?.after:null};});
      for(const v of rows){if(stream==="live_videos")continue;if(stream==="videos"&&["LIVE","LIVE_STOPPED","LIVE_PLANNED","SCHEDULED","PROCESSING"].includes(String(v.live_status||"").toUpperCase()))continue;events.push(common(eventType,String(v.id),String(v.message||v.title||v.description||"Nueva publicación"),String(v.permalink_url||`https://www.facebook.com/${v.id}`),String(v.full_picture||v.picture||""),String(v.created_time||v.creation_time||""),{text:String(v.message||v.description||"")}));}
    }
    return result();
  }
  if(identity.provider==="x"){
    if(next.sinceId&&!next.xBaseline){next.xBaseline=true;next.xLastId=next.sinceId;}
    const rows=await collect("x",async cursor=>{
      const q=new URLSearchParams({max_results:"100",exclude:"replies,retweets","tweet.fields":"id,text,created_at,referenced_tweets,attachments,author_id",expansions:"attachments.media_keys","media.fields":"url,preview_image_url,type"});if(cursor)q.set("pagination_token",cursor);if(next.xLastId)q.set("since_id",String(next.xLastId));
      const r=await jsonRequest(`https://api.x.com/2/users/${identity.externalAccountId}/tweets?${q}`,{headers:{Authorization:`Bearer ${token.access}`}}),media=new Map((r.includes?.media||[]).map((m:any)=>[String(m.media_key),m]));
      return {items:(Array.isArray(r.data)?r.data:[]).map((v:any)=>({...v,_media:media.get(String(v.attachments?.media_keys?.[0]))})),nextCursor:r.meta?.next_token};
    });
    for(const v of [...rows].reverse()){const refs=new Set((v.referenced_tweets||[]).map((x:any)=>String(x.type)));if(refs.has("replied_to")||refs.has("retweeted"))continue;const m=v._media;events.push(common("new_post",String(v.id),String(v.text||"Nueva publicación"),`https://x.com/i/status/${v.id}`,String(m?.type==="photo"?m.url:m?.preview_image_url||""),String(v.created_at||""),{text:String(v.text||""),is_quote:refs.has("quoted")}));}
    return result();
  }
  return result();
}

function parseIsoDuration(value:string):number{const m=/^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value.toUpperCase());if(!m)return 0;return Number(m[1]||0)*86400+Number(m[2]||0)*3600+Number(m[3]||0)*60+Number(m[4]||0);}
