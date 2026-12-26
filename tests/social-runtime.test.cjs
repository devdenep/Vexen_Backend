'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const crypto=require('node:crypto'),Fastify=require('fastify');
const {loadTs,fakeApp,reply,request}=require('./block2.load.cjs');
const root=path.join(__dirname,'..'),api=p=>path.join(root,'apps/api/src',p);
const globals={...process.env};
Object.assign(process.env,{SOCIAL_CALLBACK_BASE_URL:'https://api.example.com',SOCIAL_TOKEN_ENCRYPTION_KEY:'x'.repeat(64),SOCIAL_PROCESSING_STALE_SECONDS:'180',SOCIAL_MAX_PAGES_PER_CYCLE:'2',SOCIAL_EVENT_BATCH_SIZE:'2',SOCIAL_WORKER_ENABLED:'false',TWITCH_CLIENT_ID:'app',TWITCH_CLIENT_SECRET:'secret',TWITCH_EVENTSUB_ENABLED:'true',TWITCH_EVENTSUB_SECRET:'s'.repeat(64),TIKTOK_CLIENT_KEY:'app',TIKTOK_CLIENT_SECRET:'secret',KICK_CLIENT_ID:'app',KICK_CLIENT_SECRET:'secret',KICK_WEBHOOK_ENABLED:'false',X_CLIENT_ID:'app',X_CLIENT_SECRET:'secret',YOUTUBE_API_KEY:'key',YOUTUBE_WEBSUB_ENABLED:'true'});
const mocks={'dotenv/config':{}};
test.after(()=>{for(const k of Object.keys(process.env))if(!(k in globals))delete process.env[k];Object.assign(process.env,globals);});

test('global settings reject malformed values and reuse only the Discord API origin',()=>{
 const old=process.env.SOCIAL_CALLBACK_BASE_URL;delete process.env.SOCIAL_CALLBACK_BASE_URL;process.env.DISCORD_REDIRECT_URI='https://existing.example.com/api/auth/discord/callback';
 const c=loadTs(api('social/config.ts'),mocks);assert.equal(c.socialRuntime.callbackBaseUrl,'https://existing.example.com');assert.equal(c.providerAppConfig('kick').redirectUri,'https://existing.example.com/api/social/oauth/kick/callback');
 process.env.SOCIAL_CALLBACK_BASE_URL=old;process.env.SOCIAL_EVENT_BATCH_SIZE='10junk';assert.throws(()=>loadTs(api('social/config.ts'),mocks),/SOCIAL_EVENT_BATCH_SIZE/);process.env.SOCIAL_EVENT_BATCH_SIZE='2';
 process.env.SOCIAL_WORKER_ENABLED='treu';assert.throws(()=>loadTs(api('social/config.ts'),mocks),/SOCIAL_WORKER_ENABLED/);process.env.SOCIAL_WORKER_ENABLED='false';
 const report=loadTs(api('social/readiness.ts'),mocks).socialConfigurationReport();assert.equal(report.valid,true);assert(!JSON.stringify(report).includes('s'.repeat(64)));
});

test('page budget preserves continuation and never loses the unseen tail',async()=>{
 const {collectNewSocialRows}=loadTs(api('social/pagination.ts'),mocks);
 const calls=[];const pages={start:{items:[{id:'8'},{id:'7'}],nextCursor:'b'},b:{items:[{id:'6'},{id:'5'}],nextCursor:'c'},c:{items:[{id:'4'},{id:'3'}],nextCursor:'d'}};
 const fetch=async c=>{calls.push(c);return pages[c||'start'];};
 const one=await collectNewSocialRows('feed',{feedBaseline:true,feedLastId:'3'},r=>r.id,fetch);assert.deepEqual(one.rows.map(r=>r.id),['8','7','6','5']);assert.equal(one.state.feedCursor,'c');assert.equal(one.state.feedLastId,'3');
 const two=await collectNewSocialRows('feed',one.state,r=>r.id,fetch);assert.deepEqual(two.rows.map(r=>r.id),['4']);assert.equal(two.state.feedLastId,'8');assert.equal(two.state.feedCursor,undefined);
 const first=await collectNewSocialRows('feed',{},r=>r.id,fetch);assert.deepEqual(first.rows,[]);
});

test('TikTok accepts error.code=ok, retains tokens and persists rotated refresh tokens',async()=>{
 const saved=[],oldFetch=global.fetch;
 const p=loadTs(api('social/providers.ts'),{...mocks,'store.ts':{saveRefreshedSocialTokens:async(...args)=>saved.push(args)}});
 const secrets=loadTs(api('social/crypto.ts'),mocks);
 global.fetch=async url=>new Response(JSON.stringify(String(url).includes('/user/info')?{data:{user:{open_id:'creator',username:'creator'}},error:{code:'ok'}}:{access_token:'access',refresh_token:'refresh',expires_in:86400}),{status:200});
 try{
  const connected=await p.exchangeOAuth('tiktok','code','verifier');assert.equal(connected.identity.externalAccountId,'creator');
  const identity={identityId:'1',provider:'tiktok',accessTokenEncrypted:secrets.encryptSocialSecret('old'),refreshTokenEncrypted:secrets.encryptSocialSecret('old-refresh'),tokenExpiresAt:new Date(Date.now()+60_000).toISOString()};
  const refreshed=await p.maybeRefresh(identity);assert.equal(refreshed.refresh,'refresh');assert.equal(saved.length,1);assert.equal(saved[0][1],'access');assert(saved[0][3] instanceof Date);
  global.fetch=async()=>new Response(JSON.stringify({error:{code:'access_token_invalid',message:'reconnect'}}),{status:200});
  await assert.rejects(()=>p.exchangeOAuth('tiktok','code','verifier'),/rechazó/);
 }finally{global.fetch=oldFetch;}
});

test('Kick OAuth keeps both tokens, and subscriptions explicitly use webhook transport',async()=>{
 const oldFetch=global.fetch,requests=[];
 const p=loadTs(api('social/providers.ts'),{...mocks,'store.ts':{saveRefreshedSocialTokens:async()=>{}}});
 global.fetch=async(url,init)=>{requests.push({url:String(url),init});let body=String(url).includes('/oauth/token')?{access_token:'access',refresh_token:'refresh',expires_in:3600}:String(url).includes('/users')?{data:[{user_id:123,name:'creator'}]}:{data:[{slug:'creator',name:'creator'}]};return new Response(JSON.stringify(body),{status:200});};
 try{const r=await p.exchangeOAuth('kick','code','verifier');assert.equal(r.identity.accessToken,'access');assert.equal(r.identity.refreshToken,'refresh');await p.subscribeKickLivestreamStatus('access','123');assert.equal(JSON.parse(requests.at(-1).init.body).method,'webhook');}finally{global.fetch=oldFetch;}
});

test('signed webhook bodies survive Fastify parsing and do not change regular JSON routes',async()=>{
 const updates=[],wakes=[];
 const routes=loadTs(api('routes/socialWebhooks.ts'),{...mocks,'providers.ts':{getKickPublicKey:async()=>''},'store.ts':{findSocialIdentityByExternal:async()=>({identityId:'1'}),upsertSocialSubscriptionState:async x=>updates.push(x),wakeSocialIdentity:async(...x)=>wakes.push(x),markSocialIdentityAttention:async()=>{}}});
 const app=Fastify();await app.register(routes.socialWebhookRoutes);app.post('/json',async req=>({parsed:!Buffer.isBuffer(req.body),value:req.body}));
 try{
  const payload=' {"subscription":{"id":"sub","condition":{"broadcaster_user_id":"123"}},"challenge":"verify"} ',stamp=new Date().toISOString(),id='event';
  const signature='sha256='+crypto.createHmac('sha256','s'.repeat(64)).update(id+stamp+payload).digest('hex');
  const headers={'content-type':'application/json','twitch-eventsub-message-id':id,'twitch-eventsub-message-timestamp':stamp,'twitch-eventsub-message-type':'webhook_callback_verification','twitch-eventsub-message-signature':signature};
  const good=await app.inject({method:'POST',url:'/api/social/webhooks/twitch/eventsub',headers,payload});assert.equal(good.statusCode,200);assert.equal(good.body,'verify');assert.equal(updates[0].status,'enabled');
  const bad=await app.inject({method:'POST',url:'/api/social/webhooks/twitch/eventsub',headers,payload:payload+' '});assert.equal(bad.statusCode,403);
  const normal=await app.inject({method:'POST',url:'/json',payload:{a:1}});assert.deepEqual(normal.json(),{parsed:true,value:{a:1}});
  const youtube=await app.inject({method:'POST',url:'/api/social/webhooks/youtube',headers:{'content-type':'application/atom+xml'},payload:'<feed><yt:channelId>UC123456789</yt:channelId></feed>'});assert.equal(youtube.statusCode,204);assert.deepEqual(wakes[0],['youtube','UC123456789']);
 }finally{await app.close();}
});

test('delivery batch is drained to empty without waiting for another polling interval',async()=>{
 let remaining=7,queued=0,reads=0;
 const fakeRow=i=>({delivery_id:String(i),guild_id:'111',channel_id:'222',provider:'twitch',event_type:'stream_online'});
 const worker=loadTs(api('social/worker.ts'),{...mocks,'@vexmod/database':{getDatabaseSchema:()=> 'vexen',getDatabasePool:()=>({query:async()=>({rows:[]})}),hasActiveGuildLicense:async()=>true},'providers.ts':{},'subscriptions.ts':{},'store.ts':{reconcileDeliveries:async()=>{},requeueRetryableDeliveries:async()=>{},listPendingDeliveries:async limit=>{reads++;return Array.from({length:Math.min(limit,remaining)},(_,i)=>fakeRow(remaining-i));},queueRenderedDelivery:async()=>{remaining--;queued++;},failDelivery:async()=>{},skipDelivery:async()=>{}}});
 await worker.processDeliveryCycle();assert.equal(queued,7);assert.equal(reads,5);
});

test('PostgreSQL migration, fairness, atomic enqueue, cooldown, retries and stale recovery',async()=>{
 const {PGlite}=require('@electric-sql/pglite'),db=new PGlite();
 const pool={query:async(sql,args)=>{const r=await db.query(sql,args);return {...r,rowCount:r.affectedRows??r.rows.length};},connect:async()=>({...pool,release(){}})};
 const store=loadTs(api('social/store.ts'),{...mocks,'@vexmod/database':{getDatabasePool:()=>pool,getDatabaseSchema:()=> 'vexen'}});
 try{
  await db.exec(`CREATE SCHEMA vexen; CREATE TABLE vexen.embed_actions(id BIGSERIAL PRIMARY KEY,guild_id BIGINT,actor_id BIGINT,channel_id BIGINT,payload JSONB,status TEXT,created_at TIMESTAMPTZ,updated_at TIMESTAMPTZ,started_at TIMESTAMPTZ,completed_at TIMESTAMPTZ,error_message TEXT);`);
  const sql=fs.readFileSync(path.join(root,'migrations/20261002_social_integrations.sql'),'utf8').replaceAll('__SCHEMA__','vexen');await db.exec(sql);await db.exec(sql);assert.equal(await store.socialSchemaReady(),true);
  await db.exec(`INSERT INTO vexen.social_identities(provider,external_account_id,display_name) VALUES('twitch','creator','Creator');
    INSERT INTO vexen.social_guild_accounts(guild_id,identity_id) VALUES(111,1),(222,1);
    INSERT INTO vexen.social_event_configs(guild_account_id,event_type,enabled) VALUES(1,'stream_online',true),(2,'stream_online',true);
    INSERT INTO vexen.social_event_destinations(event_config_id,channel_id) VALUES(1,333),(2,444);`);
  for(let i=0;i<4;i++){const e=await store.recordSocialEvent('1',{provider:'twitch',eventType:'stream_online',externalId:String(i),title:'Live',contentUrl:'https://example.com',variables:{}});assert.equal(await store.enqueueEventDeliveries('1',e.eventId),2);assert.equal(await store.enqueueEventDeliveries('1',e.eventId),0);}
  const pending=await store.listPendingDeliveries(2);assert.deepEqual(pending.map(r=>r.guild_id),['111','222']);
  const delivery=pending[0],input={guildId:'111',channelId:'333',payload:{title:'Live'}};
  assert.equal(await store.queueRenderedDelivery(delivery.delivery_id,input),true);assert.equal(await store.queueRenderedDelivery(delivery.delivery_id,input),false);
  assert.equal((await db.query('SELECT * FROM vexen.embed_actions')).rows.length,1);
  await db.exec(`UPDATE vexen.social_event_configs SET cooldown_seconds=600 WHERE event_config_id=1;`);assert((await store.listPendingDeliveries(20)).every(r=>r.guild_id==='222'));
  await db.exec(`UPDATE vexen.embed_actions SET status='processing',updated_at=NOW()-INTERVAL '200 seconds';`);await store.reconcileDeliveries();
  const stale=(await db.query(`SELECT status,attempt_count,error_message FROM vexen.social_deliveries WHERE delivery_id=$1`,[delivery.delivery_id])).rows[0];assert.equal(stale.status,'failed');assert.equal(stale.attempt_count,4);assert.match(stale.error_message,/TIMEOUT/);
  await db.exec(`UPDATE vexen.social_deliveries SET updated_at=NOW()-INTERVAL '1 hour' WHERE status='failed'`);assert.equal(await store.requeueRetryableDeliveries(3),0);
  await db.exec(`UPDATE vexen.social_deliveries SET status='failed',attempt_count=3,updated_at=NOW()-INTERVAL '1 hour' WHERE delivery_id=2`);assert.equal(await store.requeueRetryableDeliveries(3),1);
  await store.saveProviderState('1',{done:true},null,60);await store.wakeSocialIdentity('twitch','creator');
  await store.saveProviderState('1',{done:true},null,60,new Date(Date.now()-5000));assert.equal((await db.query(`SELECT wake_requested FROM vexen.social_provider_state`)).rows[0].wake_requested,true);
  await store.upsertSocialSubscriptionState({identityId:'1',kind:'twitch-stream-online',status:'enabled',callbackUrl:'https://api.example.com/webhook'});
  await store.upsertSocialSubscriptionState({identityId:'1',kind:'twitch-stream-online',status:'webhook_callback_verification_pending',callbackUrl:'https://api.example.com/webhook'});assert.equal((await store.getSocialSubscriptionState('1','twitch-stream-online')).status,'enabled');
  await db.exec(`DROP TABLE vexen.social_provider_seen;`);assert.equal(await store.socialSchemaReady(),false);
 }finally{await db.close();}
});

test('all seven providers poll with the configured interval and scheduled YouTube lives are detected',async()=>{
 const oldFetch=global.fetch;Object.assign(process.env,{INSTAGRAM_CLIENT_ID:'app',INSTAGRAM_CLIENT_SECRET:'secret',FACEBOOK_CLIENT_ID:'app',FACEBOOK_CLIENT_SECRET:'secret'});
 const providers=loadTs(api('social/providers.ts'),{...mocks,'store.ts':{saveRefreshedSocialTokens:async()=>{}}});
 const cipher=loadTs(api('social/crypto.ts'),mocks),requests=[];
 global.fetch=async(url,init)=>{
  const u=new URL(url);requests.push(u);
  let body={};
  if(u.pathname.includes('token'))body={access_token:'access',expires_in:3600};
  else if(u.pathname.endsWith('/streams'))body={data:[]};
  else if(u.pathname.endsWith('/clips'))body={data:[],pagination:{}};
  else if(u.pathname.endsWith('/playlistItems'))body={items:[{contentDetails:{videoId:'known-video'}}]};
  else if(u.hostname==='www.googleapis.com'&&u.pathname.endsWith('/videos'))body={items:[{id:'known-video',snippet:{title:'Live',publishedAt:new Date().toISOString()},liveStreamingDetails:{actualStartTime:new Date().toISOString()}}]};
  else if(u.pathname.endsWith('/video/list/'))body={data:{videos:[],has_more:false},error:{code:'ok'}};
  else if(u.pathname.endsWith('/channels'))body={data:[{slug:'creator',stream:{is_live:false}}]};
  else if(u.hostname==='api.x.com')body={data:[],meta:{}};
  else body={data:[]};
  return new Response(JSON.stringify(body),{status:200});
 };
 try{
  for(const provider of ['twitch','youtube','tiktok','kick','instagram','facebook','x']){
   const identity={identityId:'1',provider,externalAccountId:'123',displayName:'Creator',handle:'creator',metadata:{uploadsPlaylistId:'uploads'},accessTokenEncrypted:cipher.encryptSocialSecret('access'),refreshTokenEncrypted:null,tokenExpiresAt:null};
   const state=provider==='youtube'?{ytBaseline:true,ytLastId:'known-video'}:{};
   const result=await providers.pollProvider(identity,state);assert.equal(result.nextSeconds,60);
   if(provider==='youtube')assert.equal(result.events[0].eventType,'stream_online');
  }
 }finally{global.fetch=oldFetch;delete process.env.INSTAGRAM_CLIENT_ID;delete process.env.INSTAGRAM_CLIENT_SECRET;delete process.env.FACEBOOK_CLIENT_ID;delete process.env.FACEBOOK_CLIENT_SECRET;}
});

test('Social OAuth state is claimed before any code exchange, including concurrent callbacks',async()=>{
 const app=fakeApp();let state='pending',exchanges=0;let resume;const gate=new Promise(r=>resume=r);
 const session={session_id:'session',guild_id:'111',actor_id:'999',code_verifier_encrypted:'verifier'};
 const client={query:async sql=>{if(sql.includes('SELECT *'))return {rows:state==='pending'?[session]:[]};if(sql.includes("status='processing'"))state='processing';return {rows:[]};},release(){}};
 const pool={connect:async()=>client,query:async()=>({rows:[]})};
 const routes=loadTs(api('routes/social.ts'),{...mocks,'@vexmod/database':{getDatabasePool:()=>pool,getDatabaseSchema:()=> 'vexen'},'controlRouteGuard.ts':{},'crypto.ts':{decryptSocialSecret:x=>x,encryptSocialSecret:x=>x},'providers.ts':{exchangeOAuth:async()=>{exchanges++;await gate;return {identity:{provider:'tiktok'}};},secureIdentity:x=>x},'store.ts':{socialSchemaReady:async()=>true,upsertIdentityAndAssignGuild:async()=> '1'}});
 await routes.socialRoutes(app);const callback=app.routes.get('GET /api/social/oauth/:provider/callback');
 const req=()=>request({params:{provider:'tiktok'},query:{state:'state',code:'code'}});const rep=()=>Object.assign(reply(),{header(){return this;},type(){return this;}});
 const first=callback(req(),rep());while(!exchanges)await new Promise(r=>setImmediate(r));await callback(req(),rep());assert.equal(exchanges,1);resume();await first;
});

test('embed publisher drains all cached guilds with fairness and no MAIN_GUILD dependency',async()=>{
 const oldFetch=global.fetch,visits=[],pending=new Map([['111',3],['222',2]]);
 const module=loadTs(path.join(root,'apps/bot/src/modules/embedActions.ts'),{'discord.js':require('discord.js')});
 const guilds=new Map([...pending.keys()].map(id=>[id,{id,channels:{cache:new Map(),fetch:async()=>null}}]));
 const client={isReady:()=>true,guilds:{cache:guilds},on(){}};
 global.fetch=async(url,init)=>{
  const u=new URL(url);
  if(u.pathname.endsWith('/pending')){const guild=u.searchParams.get('guildId');visits.push(guild);return new Response(JSON.stringify({success:true,data:pending.get(guild)?[{id:guild,guildId:guild,channelId:'333',payload:{}}]:[]}));}
  if(u.pathname.endsWith('/processing')){const guild=u.pathname.split('/').at(-2);pending.set(guild,pending.get(guild)-1);}
  return new Response('{}',{status:200});
 };
 const stop=module.startEmbedActionWorker(client,{apiBaseUrl:'https://api.example.com',heartbeatSecret:'transport',intervalMs:1000});
 try{for(let i=0;i<100&&[...pending.values()].some(Boolean);i++)await new Promise(r=>setImmediate(r));assert.deepEqual([...pending.values()],[0,0]);assert.deepEqual(visits.slice(0,2),['111','222']);}finally{stop();global.fetch=oldFetch;}
});

test('full API boots with Social routes, Discord OAuth and dashboard CORS together',async()=>{
 Object.assign(process.env,{BOT_HEARTBEAT_SECRET:'transport',DISCORD_CLIENT_ID:'discord-app',DISCORD_CLIENT_SECRET:'discord-secret',DISCORD_REDIRECT_URI:'https://api.example.com/api/auth/discord/callback',SESSION_SECRET:'session-secret',API_ALLOWED_ORIGINS:'https://dashboard.example.com'});
 delete process.env.MAIN_GUILD_ID;
 const {buildApp}=await import(require('node:url').pathToFileURL(path.join(root,'apps/api/dist/app.js')).href);
 const app=await buildApp();
 try{await app.ready();const preflight=await app.inject({method:'OPTIONS',url:'/api/social/overview',headers:{origin:'https://dashboard.example.com','access-control-request-method':'GET'}});assert.equal(preflight.statusCode,204);assert.equal(preflight.headers['access-control-allow-origin'],'https://dashboard.example.com');const rejected=await app.inject({method:'OPTIONS',url:'/api/social/overview',headers:{origin:'https://untrusted.example.com','access-control-request-method':'GET'}});assert.notEqual(rejected.headers['access-control-allow-origin'],'https://untrusted.example.com');const oauth=await app.inject({method:'GET',url:'/api/social/oauth/tiktok/callback?error=access_denied'});assert.equal(oauth.statusCode,200);assert.match(oauth.body,/No se pudo conectar/);const privateRoute=await app.inject({method:'GET',url:'/api/social/overview'});assert.equal(privateRoute.statusCode,401);}finally{await app.close();}
});
