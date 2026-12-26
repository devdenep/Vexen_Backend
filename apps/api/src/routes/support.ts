import type { FastifyInstance } from "fastify";
import { getDatabasePool,getDatabaseSchema,getGuildLicenseState } from "@vexmod/database";
import { authenticateControlSession } from "../services/controlSession.js";
import { supportText,validEntityId } from "../services/supportValidation.js";
function s(){return `"${getDatabaseSchema().replaceAll('"','""')}"`;}
export async function supportRoutes(app:FastifyInstance):Promise<void>{
 app.get("/api/support/threads",async(req,reply)=>{
   const c=await authenticateControlSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
   const r=await getDatabasePool().query(`SELECT id::TEXT,subject,status,client_surface,control_version,created_at,updated_at FROM ${s()}.support_threads WHERE guild_id=$1 AND user_id=$2 ORDER BY updated_at DESC LIMIT 200`,[c.guildId,c.userId]);
   return {success:true,data:r.rows};
 });
 app.get<{Params:{threadId:string};Querystring:{before?:string}}>("/api/support/threads/:threadId/messages",async(req,reply)=>{
   const c=await authenticateControlSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
   if(!validEntityId(req.params.threadId)||(req.query.before&&!validEntityId(req.query.before)))return reply.code(400).send({success:false,error:"INVALID_ID"});
   const db=getDatabasePool(),schema=s();
   const owns=await db.query(`SELECT id::TEXT,subject,status FROM ${schema}.support_threads WHERE id=$1 AND guild_id=$2 AND user_id=$3`,[req.params.threadId,c.guildId,c.userId]);
   if(!owns.rows[0])return reply.code(404).send({success:false,error:"THREAD_NOT_FOUND"});
   const r=await db.query(`SELECT sm.id::TEXT,sm.author_id::TEXT,sm.author_kind,sm.body,sm.created_at FROM ${schema}.support_messages sm JOIN ${schema}.support_threads st ON st.id=sm.thread_id WHERE st.id=$1 AND st.guild_id=$2 AND st.user_id=$3 AND ($4::BIGINT IS NULL OR sm.id<$4) ORDER BY sm.id DESC LIMIT 101`,[req.params.threadId,c.guildId,c.userId,req.query.before??null]);
   return {success:true,data:{thread:owns.rows[0],messages:r.rows.slice(0,100).reverse(),hasMore:r.rows.length>100}};
 });
 app.post<{Body:{subject?:string;message?:string;surface?:"desktop"|"web"|"other";controlVersion?:string}}>("/api/support/threads",async(req,reply)=>{
   const c=await authenticateControlSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
   const subject=supportText(req.body?.subject,1,160),message=supportText(req.body?.message,1,10000),surface=req.body?.surface??"desktop";
   if(!subject||!message||!["desktop","web","other"].includes(surface))return reply.code(400).send({success:false,error:"INVALID_SUPPORT_CONTENT"});
   const version=req.body?.controlVersion===undefined?null:supportText(req.body.controlVersion,1,64);
   if(req.body?.controlVersion!==undefined&&!version)return reply.code(400).send({success:false,error:"INVALID_VERSION"});
   const db=getDatabasePool(),schema=s(),license=await getGuildLicenseState(c.guildId),client=await db.connect();
   try{
     await client.query("BEGIN");
     const t=await client.query<{id:string}>(`INSERT INTO ${schema}.support_threads(guild_id,user_id,license_id,subject,client_surface,control_version) VALUES($1,$2,$3,$4,$5,$6) RETURNING id::TEXT`,[c.guildId,c.userId,license.licenseId,subject,surface,version]);
     const thread=t.rows[0];if(!thread)throw new Error("SUPPORT_THREAD_CREATE_FAILED");
     await client.query(`INSERT INTO ${schema}.support_messages(thread_id,author_id,author_kind,body) VALUES($1,$2,'customer',$3)`,[thread.id,c.userId,message]);
     await client.query("COMMIT");return reply.code(201).send({success:true,data:{id:thread.id,status:"open"}});
   }catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}
 });
 app.post<{Params:{threadId:string};Body:{message?:string}}>("/api/support/threads/:threadId/messages",async(req,reply)=>{
   const c=await authenticateControlSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
   const body=supportText(req.body?.message,1,10000);if(!body||!validEntityId(req.params.threadId))return reply.code(400).send({success:false,error:"INVALID_MESSAGE"});
   const client=await getDatabasePool().connect(),schema=s();
   try{
     await client.query("BEGIN");
     const owns=await client.query(`SELECT status FROM ${schema}.support_threads WHERE id=$1 AND guild_id=$2 AND user_id=$3 FOR UPDATE`,[req.params.threadId,c.guildId,c.userId]);
     if(!owns.rows[0]){await client.query("ROLLBACK");return reply.code(404).send({success:false,error:"THREAD_NOT_FOUND"});}
     if(owns.rows[0].status==='closed'){await client.query("ROLLBACK");return reply.code(409).send({success:false,error:"THREAD_CLOSED"});}
     await client.query(`INSERT INTO ${schema}.support_messages(thread_id,author_id,author_kind,body) VALUES($1,$2,'customer',$3)`,[req.params.threadId,c.userId,body]);
     await client.query(`UPDATE ${schema}.support_threads SET status='open',updated_at=NOW() WHERE id=$1 AND guild_id=$2 AND user_id=$3`,[req.params.threadId,c.guildId,c.userId]);
     await client.query("COMMIT");return reply.code(201).send({success:true});
   }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
 });
 // Dedicated stream: per-user/per-guild invalidations only. No sensitive message bodies in SSE.
 app.get("/api/support/events",async(req,reply)=>{
   const c=await authenticateControlSession(req.headers.authorization);if(!c)return reply.code(401).send({success:false,error:"UNAUTHORIZED"});
   reply.hijack();reply.raw.statusCode=200;
   reply.raw.setHeader("Content-Type","text/event-stream; charset=utf-8");reply.raw.setHeader("Cache-Control","no-cache, no-transform");reply.raw.setHeader("X-Accel-Buffering","no");reply.raw.flushHeaders?.();
   let closed=false,busy=false,previous="",authAt=0;
   const close=()=>{closed=true;clearInterval(timer);if(!reply.raw.writableEnded)reply.raw.end();};
   const run=async()=>{
     if(closed||busy)return;busy=true;
     try{
       if(Date.now()-authAt>15000){const active=await authenticateControlSession(req.headers.authorization);if(!active||active.guildId!==c.guildId||active.userId!==c.userId){close();return;}authAt=Date.now();}
       const r=await getDatabasePool().query(`SELECT COALESCE(MAX(st.updated_at)::TEXT,'') AS updated,COALESCE(MAX(sm.id),0)::TEXT AS message_id,COUNT(DISTINCT st.id)::TEXT AS count FROM ${s()}.support_threads st LEFT JOIN ${s()}.support_messages sm ON sm.thread_id=st.id WHERE st.guild_id=$1 AND st.user_id=$2`,[c.guildId,c.userId]);
       const version=JSON.stringify(r.rows[0]??{});
       if(!closed){if(version!==previous){reply.raw.write(`event: support_changed\ndata: ${JSON.stringify({guildId:c.guildId})}\n\n`);previous=version;}else reply.raw.write(": keepalive\n\n");}
     }catch{close();}finally{busy=false;}
   };
   const timer=setInterval(()=>{void run();},2000);timer.unref?.();
   reply.raw.on("close",close);void run();
 });
}
