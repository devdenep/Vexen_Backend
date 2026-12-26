import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { getDatabasePool, getDatabaseSchema } from "@vexmod/database";
import { environment } from "../config/environment.js";
import { authorizeStaffUser } from "../services/staffAuthorization.js";
import { takeGuildDiscovery, storeGuildGrant, normalizeDiscoveryTheme, type DiscoveryTheme } from "../services/discordGuildDiscovery.js";
import { authenticateAccountSession, createPortalSession, findAccountByHash, revokeAccountSession, type AccountIdentity } from "../services/accountSession.js";
import { bearerSessionToken, hashSessionToken, isPortalToken } from "../services/sessionTokens.js";
import { renderOAuthResult } from "../views/oauthResult.js";
export { bearerSessionToken, hashSessionToken } from "../services/sessionTokens.js";
type DiscordTokenResponse = {access_token:string; token_type:string; expires_in:number; refresh_token?:string; scope:string};
type DiscordUser = {id:string; username:string; global_name:string|null; avatar:string|null; discriminator?:string};
type Login = {createdAt:number; pollHash:Buffer; theme:DiscoveryTheme; processing:boolean};
type Result = {createdAt:number; pollHash:Buffer} & ({status:"completed";sessionToken:string;user:AccountIdentity & {accessMode:"portal"}}|{status:"failed";message:string});
const pendingLogins = new Map<string,Login>(), completedLogins = new Map<string,Result>();
const LOGIN_TTL=10*60_000, RESULT_TTL=5*60_000;
const proofHash=(proof:string)=>createHash("sha256").update(proof).digest();
const schemaIdentifier=()=>`"${getDatabaseSchema().replaceAll('"','""')}"`;
function cleanupExpired(){const now=Date.now();for(const [s,l] of pendingLogins)if(now-l.createdAt>LOGIN_TTL)pendingLogins.delete(s);for(const [s,l] of completedLogins)if(now-l.createdAt>RESULT_TTL)completedLogins.delete(s);}
function sendPage(reply:FastifyReply,status:number,title:string,message:string,theme?:unknown,success=false){const page=renderOAuthResult({title,message,theme,success});for(const [key,value] of Object.entries(page.headers))reply.header(key,value);return reply.code(status).type("text/html; charset=utf-8").send(page.html);}
function reportAuthFailure(error: unknown): void {
 const value = typeof error === "object" && error !== null ? error as {code?:unknown;message?:unknown} : {};
 const candidate = typeof value.code === "string" ? value.code : typeof value.message === "string" ? value.message : "";
 const code = /^(AUTH|DISCORD)_[A-Z_]+$/.test(candidate) ? candidate : "OAUTH_FLOW_FAILED";
 console.error(`[VEXEN AUTH] ${code}`); // Never log codes, state, Discord tokens or request bodies.
}
async function exchangeCode(code:string):Promise<DiscordTokenResponse>{
 const response=await fetch("https://discord.com/api/v10/oauth2/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:environment.discordClientId,client_secret:environment.discordClientSecret,grant_type:"authorization_code",code,redirect_uri:environment.discordRedirectUri}),signal:AbortSignal.timeout(10_000)});
 if(!response.ok)throw new Error("DISCORD_EXCHANGE_FAILED");
 const token=await response.json() as DiscordTokenResponse;
 if(typeof token.access_token!=="string"||!token.access_token||String(token.token_type).toLowerCase()!=="bearer"||!token.scope?.split(/\s+/).includes("identify"))throw new Error("DISCORD_TOKEN_INVALID");
 return token;
}
async function fetchDiscordUser(accessToken:string):Promise<DiscordUser>{
 const response=await fetch("https://discord.com/api/v10/users/@me",{headers:{Authorization:`Bearer ${accessToken}`},signal:AbortSignal.timeout(10_000)});
 if(!response.ok)throw new Error("DISCORD_IDENTITY_FAILED");
 const user=await response.json() as DiscordUser;
 if(!/^\d{16,20}$/.test(user.id)||typeof user.username!=="string")throw new Error("DISCORD_IDENTITY_INVALID");
 return user;
}
function identity(user:DiscordUser):AccountIdentity{return{id:user.id,username:user.username,displayName:user.global_name??user.username,avatarUrl:user.avatar?`https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=256`:null};}
type StaffSessionRow={guild_id:string;user_id:string;username:string;display_name:string;avatar_url:string|null};
/** Deliberately NOT an account session lookup: portal credentials never satisfy a guild guard. */
export async function findStaffSession(sessionToken:string):Promise<StaffSessionRow|null>{
 if(!sessionToken||isPortalToken(sessionToken))return null;
 const result=await getDatabasePool().query<StaffSessionRow>(`SELECT guild_id::TEXT,user_id::TEXT,username,display_name,avatar_url FROM ${schemaIdentifier()}.staff_sessions WHERE session_token_hash=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>NOW()) LIMIT 1`,[hashSessionToken(sessionToken)]);
 return result.rows[0]??null;
}
export async function authRoutes(app:FastifyInstance):Promise<void>{
 app.get<{Querystring:{theme?:string}}>("/api/auth/discord/login",async(request,reply)=>{
  cleanupExpired();reply.header("Cache-Control","no-store");
  if(pendingLogins.size+completedLogins.size>=1000)return reply.code(429).send({success:false,error:"LOGIN_BUSY",message:"Inténtalo de nuevo en unos momentos."});
  const state=randomBytes(32).toString("base64url"),pollToken=randomBytes(32).toString("base64url");
  pendingLogins.set(state,{createdAt:Date.now(),pollHash:proofHash(pollToken),processing:false,theme:normalizeDiscoveryTheme(request.query.theme)});
  const url=new URL("https://discord.com/oauth2/authorize");
  url.search=new URLSearchParams({response_type:"code",client_id:environment.discordClientId,scope:"identify guilds",redirect_uri:environment.discordRedirectUri,state}).toString();
  return reply.send({success:true,state,pollToken,authorizationUrl:url.href});
 });
 app.get<{Querystring:{code?:string;state?:string;error?:string;error_description?:string}}>("/api/auth/discord/callback",async(request,reply)=>{
  cleanupExpired();const {code,state,error}=request.query;
  const discovery=takeGuildDiscovery(state);
  if(discovery){
   if(error||!code)return sendPage(reply,400,"Conexión cancelada","No se ha cambiado tu conexión de Discord. Puedes volver a CONTROL.",discovery.theme);
   try{
    const owner=await findAccountByHash(discovery.sessionHash,discovery.sessionKind??"control");
    if(!owner||owner.userId!==discovery.userId)return sendPage(reply,401,"Sesión no disponible","Vuelve a entrar desde VEXEN CONTROL.",discovery.theme);
    const token=await exchangeCode(code),user=await fetchDiscordUser(token.access_token);
    if(user.id!==discovery.userId)return sendPage(reply,403,"Cuenta distinta","Autoriza la misma cuenta con la que has entrado en VEXEN CONTROL.",discovery.theme);
    // A logout during the remote exchange also invalidates this callback.
    const stillActive=await findAccountByHash(discovery.sessionHash,discovery.sessionKind??"control");
    if(!stillActive||stillActive.userId!==user.id)return sendPage(reply,401,"Sesión no disponible","La sesión cambió durante la autorización. Vuelve a CONTROL.",discovery.theme);
    await storeGuildGrant(user.id,token);
    return sendPage(reply,200,"Servidores conectados","Tu cuenta está conectada. Vuelve a VEXEN CONTROL: los servidores se actualizarán automáticamente.",discovery.theme,true);
   }catch(error){reportAuthFailure(error);return sendPage(reply,503,"No se pudo conectar","No se completó la conexión con Discord. Vuelve a CONTROL e inténtalo de nuevo.",discovery.theme);}
  }
  const login=state?pendingLogins.get(state):undefined;
  if(!state||!login||login.processing)return sendPage(reply,400,"Enlace no válido","Esta autorización ya se utilizó o expiró. Inicia el proceso desde VEXEN CONTROL.");
  login.processing=true;
  const fail=(status:number,title:string,message:string)=>{pendingLogins.delete(state);completedLogins.set(state,{createdAt:Date.now(),pollHash:login.pollHash,status:"failed",message});return sendPage(reply,status,title,message,login.theme);};
  if(error)return fail(400,"Inicio de sesión cancelado","No se ha iniciado ninguna sesión. Puedes volver a intentarlo desde CONTROL.");
  if(!code)return fail(400,"Solicitud incompleta","Discord no devolvió la autorización necesaria.");
  try{
   const token=await exchangeCode(code),user=await fetchDiscordUser(token.access_token);
   await storeGuildGrant(user.id,token);
   const profile=identity(user),sessionToken=await createPortalSession(profile);
   // Identity gives access to licensing only. It does not write allowed_users, licenses or CONTROL roles.
   pendingLogins.delete(state);completedLogins.set(state,{createdAt:Date.now(),pollHash:login.pollHash,status:"completed",sessionToken,user:{...profile,accessMode:"portal"}});
   return sendPage(reply,200,"Sesión iniciada","Ya puedes volver a VEXEN CONTROL. Encontrarás tus servidores y licencias sin una segunda sincronización.",login.theme,true);
  }catch(error){reportAuthFailure(error);return fail(503,"No se pudo iniciar sesión","No se completó la autorización con Discord. Vuelve a CONTROL e inténtalo de nuevo.");}
 });
 app.get<{Querystring:{state?:string}}>("/api/auth/discord/result",async(request,reply)=>{
  cleanupExpired();reply.header("Cache-Control","no-store");
  const state=request.query.state?.trim();if(!state)return reply.code(400).send({success:false,error:"STATE_REQUIRED"});
  const login=pendingLogins.get(state),result=completedLogins.get(state),entry=login??result;
  if(!entry)return reply.code(404).send({success:false,error:"LOGIN_NOT_FOUND_OR_EXPIRED"});
  const proof=request.headers["x-vexen-login-token"];
  if(typeof proof!=="string"||proof.length>256||!timingSafeEqual(entry.pollHash,proofHash(proof)))return reply.code(403).send({success:false,error:"LOGIN_PROOF_REQUIRED"});
  if(login)return reply.send({success:true,status:"pending"});
  if(!result)return reply.code(404).send({success:false,error:"LOGIN_NOT_FOUND_OR_EXPIRED"});
  completedLogins.delete(state);
  return result.status==="completed"?reply.send({success:true,status:"completed",sessionToken:result.sessionToken,user:result.user}):reply.send({success:true,status:"failed",message:result.message});
 });
 app.get("/api/auth/me",async(request,reply)=>{
  reply.header("Cache-Control","no-store");
  const session=await authenticateAccountSession(request.headers.authorization);
  if(!session)return reply.code(401).send({success:false,error:"SESSION_INVALID"});
  const authorized=session.kind==="control"&&session.guildId?(await authorizeStaffUser(session.guildId,session.userId)).authorized:false;
  if(authorized)await getDatabasePool().query(`UPDATE ${schemaIdentifier()}.staff_sessions SET last_seen_at=NOW() WHERE session_token_hash=$1 AND revoked_at IS NULL`,[session.sessionHash]);
  // Losing a CONTROL role removes administrative access, not the user's own licensing portal.
  return reply.send({success:true,user:{id:session.userId,username:session.username,displayName:session.displayName,avatarUrl:session.avatarUrl,accessMode:authorized?"control":"portal"}});
 });
 app.post("/api/auth/logout",async(request,reply)=>{
  reply.header("Cache-Control","no-store");
  const revoked=await revokeAccountSession(request.headers.authorization);
  return revoked?reply.send({success:true}):reply.code(401).send({success:false,error:"SESSION_INVALID"});
 });
}
