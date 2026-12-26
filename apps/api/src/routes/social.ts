import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { getDatabasePool, getDatabaseSchema } from "@vexmod/database";
import { requireControlPermission } from "../services/controlRouteGuard.js";
import { getRequestGuildId } from "../services/requestGuildScope.js";
import { renderOAuthResult } from "../views/oauthResult.js";
import {
  SOCIAL_PROVIDERS,
  defaultSocialTemplate,
  renderTemplateValue,
  requireSocialEvent,
  requireSocialProvider,
  variablesFor,
  type SocialEventType,
  type SocialProviderKey,
  type SocialTemplatePayload
} from "../social/catalog.js";
import { providerAppConfig, socialRuntime } from "../social/config.js";
import { decryptSocialSecret, encryptSocialSecret } from "../social/crypto.js";
import {
  authorizationUrl,
  createOAuthPkce,
  exchangeOAuth,
  identityForFacebookPage,
  resolveManualAccount,
  secureIdentity
} from "../social/providers.js";
import {
  addDestination,
  createEmbedAction,
  listGuildSocialAccounts,
  recentSocialActivity,
  removeDestination,
  removeGuildSocialAccount,
  requireSocialSchema,
  saveEventConfig,
  socialSchemaReady,
  updateDestination,
  updateGuildSocialAccount,
  upsertIdentityAndAssignGuild
} from "../social/store.js";

function schemaIdentifier(): string { return `"${getDatabaseSchema().replaceAll('"','""')}"`; }
function isId(value: unknown): value is string { return typeof value === "string" && /^\d+$/.test(value); }
function stateHash(value:string):string { return createHash("sha256").update(value).digest("hex"); }
function expiresFromNow(minutes:number):Date { return new Date(Date.now()+minutes*60_000); }
function bad(message:string, code="INVALID_REQUEST", statusCode=400):never { throw Object.assign(new Error(message),{code,statusCode}); }
function cleanString(value:unknown,max:number):string { return typeof value==="string"?value.trim().slice(0,max):""; }

async function auth(request: {headers:{authorization?:string}}, permission:any, reply:FastifyReply){return requireControlPermission(request.headers.authorization,permission,reply);}

function sanitizeTemplatePayload(value:unknown, provider:SocialProviderKey,eventType:SocialEventType):SocialTemplatePayload{
  const fallback=defaultSocialTemplate(provider,eventType);
  if(!value||typeof value!=="object"||Array.isArray(value))return fallback;
  const raw=value as Record<string,unknown>;
  const text=(key:string,max:number)=>typeof raw[key]==="string"?String(raw[key]).slice(0,max):undefined;
  const url=(key:string)=>text(key,2048);
  const fields=Array.isArray(raw.fields)?raw.fields.slice(0,25).map((x)=>{const r=x&&typeof x==="object"?x as Record<string,unknown>:{};return {name:cleanString(r.name,256),value:cleanString(r.value,1024),inline:Boolean(r.inline)};}).filter(x=>x.name&&x.value):[];
  const buttons=Array.isArray(raw.embedButtons)?raw.embedButtons.slice(0,25).map((x)=>{const r=x&&typeof x==="object"?x as Record<string,unknown>:{};const type=r.type==="channel"?"channel":"link";return {type,label:cleanString(r.label,80)||"Abrir",url:type==="link"?cleanString(r.url,2048):undefined,channelId:type==="channel"?cleanString(r.channelId,24):undefined,emoji:cleanString(r.emoji,40)||undefined};}).filter(x=>x.type==="link"?Boolean(x.url):Boolean(x.channelId)) as any:[];
  const reactions=Array.isArray(raw.reactions)?raw.reactions.map(x=>cleanString(x,80)).filter(Boolean).slice(0,20):[];
  return {
    content:text("content",2000)??fallback.content,
    title:text("title",256)??fallback.title,
    description:text("description",4096)??fallback.description,
    color:typeof raw.color==="string"?cleanString(raw.color,12):fallback.color,
    author:text("author",256)??fallback.author,
    footer:text("footer",2048)??fallback.footer,
    image:url("image")??fallback.image,
    thumbnail:url("thumbnail")??fallback.thumbnail,
    timestamp:typeof raw.timestamp==="boolean"?raw.timestamp:fallback.timestamp,
    fields,
    embedButtons:buttons,
    reactions,
    showServerAuthor:typeof raw.showServerAuthor==="boolean"?raw.showServerAuthor:false
  };
}

async function providerForAccount(guildId:string,guildAccountId:string):Promise<SocialProviderKey>{
  const accounts=await listGuildSocialAccounts(guildId);const account=accounts.find(x=>x.guildAccountId===guildAccountId);if(!account)bad("Cuenta social no encontrada.","SOCIAL_ACCOUNT_NOT_FOUND",404);return account.identity.provider;
}

function asConnectionInput(identity:ReturnType<typeof secureIdentity>,guildId:string,actorId:string){return {
  guildId,actorId,provider:identity.provider,externalAccountId:identity.externalAccountId,handle:identity.handle,displayName:identity.displayName,profileUrl:identity.profileUrl,avatarUrl:identity.avatarUrl,connectionMode:identity.connectionMode,
  accessTokenEncrypted:identity.accessTokenEncrypted,refreshTokenEncrypted:identity.refreshTokenEncrypted,tokenExpiresAt:identity.tokenExpiresAt??null,scopes:identity.scopes??[],metadata:identity.metadata??{}
};}

export async function socialRoutes(app:FastifyInstance):Promise<void>{
  app.get("/api/social/overview",async(request,reply)=>{
    const context=await auth(request,"social.view",reply);if(!context)return;
    const ready=await socialSchemaReady();
    const providers=SOCIAL_PROVIDERS.map(p=>({key:p.key,name:p.name,short:p.short,description:p.description,color:p.color,connectionMode:p.connectionMode,workerMode:p.workerMode,configured:providerAppConfig(p.key).configured,events:p.events}));
    if(!ready)return {success:true,data:{schemaReady:false,workerEnabled:socialRuntime.workerEnabled,providers,accounts:[],activity:[],worker:null}};
    const [accounts,activity,worker]=await Promise.all([listGuildSocialAccounts(context.guildId),recentSocialActivity(context.guildId,20),getDatabasePool().query(`SELECT status,metadata,heartbeat_at,started_at FROM ${schemaIdentifier()}.social_worker_state WHERE service_name='vexen-social-worker' LIMIT 1`).then(r=>r.rows[0]??null).catch(()=>null)]);
    return {success:true,data:{schemaReady:true,workerEnabled:socialRuntime.workerEnabled,providers,accounts,activity,worker}};
  });

  app.get("/api/social/variables/:provider/:eventType",async(request:any,reply)=>{
    const context=await auth(request,"social.view",reply);if(!context)return;const provider=requireSocialProvider(request.params.provider);const event=requireSocialEvent(provider.key,request.params.eventType);return {success:true,data:variablesFor(provider.key,event.key)};
  });

  app.post("/api/social/accounts/manual",async(request:any,reply)=>{
    const context=await auth(request,"social.accounts.manage",reply);if(!context)return;await requireSocialSchema();const provider=requireSocialProvider(String(request.body?.provider||"")).key;if(!["twitch","youtube"].includes(provider))bad("Esta plataforma se conecta mediante OAuth.","SOCIAL_OAUTH_REQUIRED");const locator=cleanString(request.body?.locator,500);if(!locator)bad("Indica el usuario, canal o URL.");const identity=await resolveManualAccount(provider,locator);const guildAccountId=await upsertIdentityAndAssignGuild(asConnectionInput(secureIdentity(identity),context.guildId,context.userId));reply.code(201);return {success:true,data:{guildAccountId}};
  });

  app.patch("/api/social/accounts/:guildAccountId",async(request:any,reply)=>{
    const context=await auth(request,"social.accounts.manage",reply);if(!context)return;const id=String(request.params.guildAccountId||"");if(!isId(id))bad("ID de cuenta inválido.");const body=request.body??{};await updateGuildSocialAccount(context.guildId,id,{enabled:typeof body.enabled==="boolean"?body.enabled:undefined,label:Object.prototype.hasOwnProperty.call(body,"label")?(body.label==null?null:cleanString(body.label,80)):undefined});return {success:true};
  });

  app.delete("/api/social/accounts/:guildAccountId",async(request:any,reply)=>{
    const context=await auth(request,"social.disconnect",reply);if(!context)return;const id=String(request.params.guildAccountId||"");if(!isId(id))bad("ID de cuenta inválido.");await removeGuildSocialAccount(context.guildId,id);return {success:true};
  });

  app.patch("/api/social/accounts/:guildAccountId/events/:eventType",async(request:any,reply)=>{
    const body=request.body??{};const templateRequested=Object.prototype.hasOwnProperty.call(body,"templatePayload");const permission=templateRequested?"social.templates.manage":"social.events.manage";const context=await auth(request,permission,reply);if(!context)return;const id=String(request.params.guildAccountId||"");if(!isId(id))bad("ID de cuenta inválido.");const provider=await providerForAccount(context.guildId,id);const event=requireSocialEvent(provider,String(request.params.eventType||""));const cooldown=body.cooldownSeconds==null?undefined:Number(body.cooldownSeconds);if(cooldown!=null&&(!Number.isInteger(cooldown)||cooldown<0||cooldown>604800))bad("Cooldown inválido.");await saveEventConfig({guildId:context.guildId,guildAccountId:id,eventType:event.key,actorId:context.userId,enabled:typeof body.enabled==="boolean"?body.enabled:undefined,cooldownSeconds:cooldown,templatePayload:templateRequested?sanitizeTemplatePayload(body.templatePayload,provider,event.key):undefined});return {success:true};
  });

  app.post("/api/social/accounts/:guildAccountId/events/:eventType/destinations",async(request:any,reply)=>{
    const context=await auth(request,"social.destinations.manage",reply);if(!context)return;const id=String(request.params.guildAccountId||"");if(!isId(id))bad("ID de cuenta inválido.");const provider=await providerForAccount(context.guildId,id);const event=requireSocialEvent(provider,String(request.params.eventType||""));const channelId=cleanString(request.body?.channelId,24);if(!/^\d{16,20}$/.test(channelId))bad("Selecciona un canal válido.");await addDestination({guildId:context.guildId,guildAccountId:id,eventType:event.key,channelId});reply.code(201);return {success:true};
  });

  app.patch("/api/social/destinations/:destinationId",async(request:any,reply)=>{
    const context=await auth(request,"social.destinations.manage",reply);if(!context)return;const id=String(request.params.destinationId||"");if(!isId(id))bad("ID de destino inválido.");const body=request.body??{};const snowflakes=(value:unknown)=>Array.isArray(value)?value.map(String).filter(x=>/^\d{16,20}$/.test(x)).slice(0,50):undefined;await updateDestination({guildId:context.guildId,destinationId:id,enabled:typeof body.enabled==="boolean"?body.enabled:undefined,templateOverride:Object.prototype.hasOwnProperty.call(body,"templateOverride")?(body.templateOverride&&typeof body.templateOverride==="object"?body.templateOverride:null):undefined,mentionRoleIds:snowflakes(body.mentionRoleIds),mentionUserIds:snowflakes(body.mentionUserIds),mentionEveryone:typeof body.mentionEveryone==="boolean"?body.mentionEveryone:undefined,mentionHere:typeof body.mentionHere==="boolean"?body.mentionHere:undefined});return {success:true};
  });

  app.delete("/api/social/destinations/:destinationId",async(request:any,reply)=>{
    const context=await auth(request,"social.destinations.manage",reply);if(!context)return;const id=String(request.params.destinationId||"");if(!isId(id))bad("ID de destino inválido.");await removeDestination(context.guildId,id);return {success:true};
  });

  app.post("/api/social/oauth/:provider/start",async(request:any,reply)=>{
    const context=await auth(request,"social.accounts.manage",reply);if(!context)return;await requireSocialSchema();const provider=requireSocialProvider(String(request.params.provider||"")).key;if(!["tiktok","kick","instagram","facebook","x"].includes(provider))bad("Esta red no necesita OAuth de cuenta.","SOCIAL_OAUTH_NOT_SUPPORTED");const {verifier,challenge}=createOAuthPkce();const state=randomBytes(32).toString("base64url"),sessionId=randomBytes(24).toString("base64url");const oauthUrl=authorizationUrl(provider,state,challenge);const db=getDatabasePool(),schema=schemaIdentifier();await db.query(`INSERT INTO ${schema}.social_oauth_sessions(session_id,provider,guild_id,actor_id,status,state_hash,code_verifier_encrypted,expires_at) VALUES($1,$2,$3,$4,'pending',$5,$6,$7)`,[sessionId,provider,context.guildId,context.userId,stateHash(state),encryptSocialSecret(verifier),expiresFromNow(10)]);return {success:true,data:{sessionId,authorizationUrl:oauthUrl,expiresAt:expiresFromNow(10).toISOString()}};
  });

  app.get("/api/social/oauth/sessions/:sessionId",async(request:any,reply)=>{
    const context=await auth(request,"social.accounts.manage",reply);if(!context)return;await requireSocialSchema();const db=getDatabasePool(),schema=schemaIdentifier();const row=(await db.query<any>(`SELECT session_id,provider,status,result_guild_account_id::TEXT,error_code,payload_encrypted,expires_at FROM ${schema}.social_oauth_sessions WHERE session_id=$1 AND guild_id=$2 AND actor_id=$3 LIMIT 1`,[String(request.params.sessionId||""),context.guildId,context.userId])).rows[0];if(!row)bad("Sesión OAuth no encontrada.","SOCIAL_OAUTH_SESSION_NOT_FOUND",404);if(new Date(row.expires_at).getTime()<Date.now()&&["pending","processing","page_selection"].includes(row.status)){await db.query(`UPDATE ${schema}.social_oauth_sessions SET status='expired',payload_encrypted=NULL,code_verifier_encrypted=NULL,updated_at=NOW() WHERE session_id=$1 AND status IN ('pending','processing','page_selection')`,[row.session_id]);row.status="expired";}let pages:any[]=[];if(row.status==="page_selection"&&row.payload_encrypted){try{const payload=JSON.parse(decryptSocialSecret(row.payload_encrypted));pages=(payload.pages||[]).map((x:any)=>({id:String(x.id),name:String(x.name),avatarUrl:String(x.avatarUrl||"")}));}catch{}}return {success:true,data:{sessionId:row.session_id,provider:row.provider,status:row.status==="processing"?"pending":row.status,resultGuildAccountId:row.result_guild_account_id,errorCode:row.error_code,pages,expiresAt:new Date(row.expires_at).toISOString()}};
  });

  app.post("/api/social/oauth/sessions/:sessionId/facebook-page",async(request:any,reply)=>{
    const context=await auth(request,"social.accounts.manage",reply);if(!context)return;await requireSocialSchema();const db=getDatabasePool(),schema=schemaIdentifier();const row=(await db.query<any>(`SELECT * FROM ${schema}.social_oauth_sessions WHERE session_id=$1 AND guild_id=$2 AND actor_id=$3 AND provider='facebook' AND status='page_selection' AND expires_at>NOW() LIMIT 1`,[String(request.params.sessionId||""),context.guildId,context.userId])).rows[0];if(!row)bad("La selección de Página ya no está disponible.","SOCIAL_OAUTH_SESSION_NOT_FOUND",404);const payload=JSON.parse(decryptSocialSecret(row.payload_encrypted));const page=(payload.pages||[]).find((x:any)=>String(x.id)===String(request.body?.pageId||""));if(!page)bad("Página no disponible para esta autorización.");const claimed=await db.query(`UPDATE ${schema}.social_oauth_sessions SET status='processing',updated_at=NOW() WHERE session_id=$1 AND status='page_selection' AND expires_at>NOW() RETURNING session_id`,[row.session_id]);if(!claimed.rows.length)bad("La selección de Página ya fue utilizada.","SOCIAL_OAUTH_SESSION_NOT_FOUND",409);const identity=secureIdentity(identityForFacebookPage(page));const gid=await upsertIdentityAndAssignGuild(asConnectionInput(identity,context.guildId,context.userId));await db.query(`UPDATE ${schema}.social_oauth_sessions SET status='completed',result_guild_account_id=$2,payload_encrypted=NULL,code_verifier_encrypted=NULL,updated_at=NOW() WHERE session_id=$1`,[row.session_id,gid]);return {success:true,data:{guildAccountId:gid}};
  });

  app.get("/api/social/oauth/:provider/callback",async(request:any,reply)=>{
    const provider=requireSocialProvider(String(request.params.provider||"")).key;if(!["tiktok","kick","instagram","facebook","x"].includes(provider))return reply.code(404).send("Not found");const query=request.query??{};const state=cleanString(query.state,300),code=cleanString(query.code,2000);if(query.error||!state||!code){if(state&&await socialSchemaReady()){await getDatabasePool().query(`UPDATE ${schemaIdentifier()}.social_oauth_sessions SET status='failed',error_code='SOCIAL_OAUTH_DENIED',code_verifier_encrypted=NULL,updated_at=NOW() WHERE provider=$1 AND state_hash=$2 AND status='pending'`,[provider,stateHash(state)]);}const rendered=renderOAuthResult({title:"No se pudo conectar la cuenta",message:"El proveedor canceló o rechazó la autorización.",success:false});Object.entries(rendered.headers).forEach(([k,v])=>reply.header(k,v));return reply.type("text/html; charset=utf-8").send(rendered.html);}if(!(await socialSchemaReady()))return reply.code(503).send("Social schema not ready");const db=getDatabasePool(),schema=schemaIdentifier();const client=await db.connect();let session:any=null;try{await client.query("BEGIN");const found=await client.query<any>(`SELECT * FROM ${schema}.social_oauth_sessions WHERE provider=$1 AND state_hash=$2 AND status='pending' AND expires_at>NOW() FOR UPDATE`,[provider,stateHash(state)]);session=found.rows[0];if(!session){await client.query("ROLLBACK");const rendered=renderOAuthResult({title:"Autorización vencida",message:"Esta autorización ya no es válida. Vuelve a CONTROL e inténtalo de nuevo.",success:false});Object.entries(rendered.headers).forEach(([k,v])=>reply.header(k,v));return reply.type("text/html; charset=utf-8").send(rendered.html);}await client.query(`UPDATE ${schema}.social_oauth_sessions SET status='processing',updated_at=NOW() WHERE session_id=$1`,[session.session_id]);await client.query("COMMIT");}catch(error){await client.query("ROLLBACK").catch(()=>undefined);throw error;}finally{client.release();}
    try{const result=await exchangeOAuth(provider,code,decryptSocialSecret(session.code_verifier_encrypted));if(provider==="facebook"&&result.pageSelection){await db.query(`UPDATE ${schema}.social_oauth_sessions SET status='page_selection',payload_encrypted=$2,code_verifier_encrypted=NULL,updated_at=NOW() WHERE session_id=$1`,[session.session_id,encryptSocialSecret(JSON.stringify({pages:result.pageSelection}))]);const rendered=renderOAuthResult({title:"Autorización completada",message:"Vuelve a VEXEN CONTROL para elegir qué Página de Facebook quieres conectar.",success:true});Object.entries(rendered.headers).forEach(([k,v])=>reply.header(k,v));return reply.type("text/html; charset=utf-8").send(rendered.html);}if(!result.identity)bad("El proveedor no devolvió una cuenta.","SOCIAL_OAUTH_IDENTITY_MISSING",502);const secured=secureIdentity(result.identity);const gid=await upsertIdentityAndAssignGuild(asConnectionInput(secured,String(session.guild_id),String(session.actor_id)));await db.query(`UPDATE ${schema}.social_oauth_sessions SET status='completed',result_guild_account_id=$2,code_verifier_encrypted=NULL,updated_at=NOW() WHERE session_id=$1`,[session.session_id,gid]);const rendered=renderOAuthResult({title:`${requireSocialProvider(provider).name} conectado`,message:"La cuenta quedó vinculada. Puedes cerrar esta pestaña y volver a VEXEN CONTROL.",success:true});Object.entries(rendered.headers).forEach(([k,v])=>reply.header(k,v));return reply.type("text/html; charset=utf-8").send(rendered.html);}catch(error){const message=error instanceof Error?error.message:"No se pudo completar OAuth.";await db.query(`UPDATE ${schema}.social_oauth_sessions SET status='failed',error_code=$2,code_verifier_encrypted=NULL,updated_at=NOW() WHERE session_id=$1`,[session.session_id,(error as any)?.code||"SOCIAL_OAUTH_FAILED"]).catch(()=>undefined);const rendered=renderOAuthResult({title:"No se pudo conectar la cuenta",message,success:false});Object.entries(rendered.headers).forEach(([k,v])=>reply.header(k,v));return reply.type("text/html; charset=utf-8").send(rendered.html);}
  });

  app.post("/api/social/test",async(request:any,reply)=>{
    const context=await auth(request,"social.test",reply);if(!context)return;await requireSocialSchema();const id=cleanString(request.body?.guildAccountId,30),eventType=cleanString(request.body?.eventType,40),destinationId=cleanString(request.body?.destinationId,30);const accounts=await listGuildSocialAccounts(context.guildId);const account=accounts.find(a=>a.guildAccountId===id);if(!account)bad("Cuenta social no encontrada.","SOCIAL_ACCOUNT_NOT_FOUND",404);const event=requireSocialEvent(account.identity.provider,eventType);const config=account.events.find(x=>x.eventType===event.key);if(!config)bad("Evento no configurado.","SOCIAL_EVENT_CONFIG_NOT_FOUND",404);const destination=destinationId?config.destinations.find(x=>x.destinationId===destinationId):config.destinations.find(x=>x.enabled);if(!destination)bad("Agrega al menos un canal de publicación antes de enviar una prueba.","SOCIAL_DESTINATION_REQUIRED",400);const template=sanitizeTemplatePayload(request.body?.templatePayload??config.templatePayload,account.identity.provider,event.key);const sample:stringVars={creator:account.identity.displayName,account_handle:account.identity.handle||"@cuenta",account_avatar:account.identity.avatarUrl||"",profile_url:account.identity.profileUrl||"",platform:requireSocialProvider(account.identity.provider).name,event:event.label,title:"Publicación de prueba desde VEXEN CONTROL",link:account.identity.profileUrl||"https://vexen.info",thumbnail:account.identity.avatarUrl||"",published_at:new Date().toISOString(),game:"Grand Theft Auto V",viewer_count:"1245",started_at:new Date().toISOString(),concurrent_viewers:"1245",duration:"42",view_count:"8320",text:"Contenido de prueba de VEXEN CONTROL",is_quote:"false",server_name:"Servidor",server_id:context.guildId,server_icon:"",channel_id:destination.channelId,channel:`<#${destination.channelId}>`};const rendered=renderTemplateValue(template,sample) as Record<string,unknown>;const payload={...rendered,content:["**PRUEBA · VEXEN CONTROL**",String(rendered.content||"")].filter(Boolean).join("\n"),mentions:[...destination.mentionRoleIds,...(destination.mentionEveryone?["everyone"]:[]),...(destination.mentionHere?["here"]:[])],mentionUsers:destination.mentionUserIds,deliveryMode:"server",showServerAuthor:rendered.showServerAuthor??false,social:{test:true,provider:account.identity.provider,eventType:event.key}};const actionId=await createEmbedAction(getDatabasePool(),{guildId:context.guildId,actorId:context.userId,channelId:destination.channelId,payload});reply.code(201);return {success:true,data:{actionId,channelId:destination.channelId}};
  });
}

type stringVars=Record<string,string>;
