'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {loadTs,fakeApp,request,reply}=require('./block2.load.cjs');
const root=path.resolve(__dirname,'../apps/api/src'),file=p=>path.join(root,p);
const U='1100000000000000001',V='1100000000000000002',A='1100000000000000003',B='1100000000000000004';
const env={discordClientId:'test-client',discordClientSecret:'private-test-client-secret',discordRedirectUri:'https://example.test/api/auth/discord/callback',sessionSecret:'private-test-session-secret',nodeEnv:'test',botHeartbeatSecret:'bot-secret',mainGuildId:A,privacyUrl:'https://example.test/privacy',termsUrl:'https://example.test/terms'};
const memory=()=>{const records=new Map();return{records,get:async(k,id)=>records.has(k+':'+id)?structuredClone(records.get(k+':'+id)):null,put:async(k,id,v)=>{records.set(k+':'+id,structuredClone(v));}};};
const richReply=()=>Object.assign(reply(),{headers:{},header(k,v){this.headers[k]=v;return this;},type(v){return this.header('Content-Type',v);}});
const ok=(data)=>({ok:true,status:200,headers:{get:()=>null},json:async()=>data});
const token=(extra={})=>({access_token:'private-access-token',refresh_token:'private-refresh-token',token_type:'Bearer',scope:'identify guilds',expires_in:3600,...extra});
function discovery(store=memory()) {return {store,mod:loadTs(file('services/discordGuildDiscovery.ts'),{'environment.ts':{environment:env},'authStorage.ts':{authStorage:()=>store}})};}
async function withFetch(fetch,fn){const saved=global.fetch;global.fetch=fetch;try{return await fn();}finally{global.fetch=saved;}}
async function authHarness({store=memory(),authorized=false,staff=null}={}){
 const calls=[],cache=new Map(),app=fakeApp();
 const db={getDatabaseSchema:()=> 'vexen',getDatabasePool:()=>({query:async(sql,values)=>{calls.push({sql,values});return {rows:staff?[staff]:[],rowCount:staff?1:0};}})};
 const mocks={'@vexmod/database':db,'environment.ts':{environment:env},'authStorage.ts':{authStorage:()=>store},'staffAuthorization.ts':{authorizeStaffUser:async()=>({authorized,roleIds:[]})}};
 const auth=loadTs(file('routes/auth.ts'),mocks,cache);
 await auth.authRoutes(app);
 const invoke=async(key,extra={})=>{const rep=richReply(),r=await app.routes.get(key)(request(extra),rep);return {rep,result:r??rep.body};};
 return {auth,app,calls,store,mocks,cache,invoke,login:()=>invoke('GET /api/auth/discord/login',{query:{theme:'crimson'}})};
}
async function completeLogin(h){const {rep}=await h.login(),start=rep.body;await h.invoke('GET /api/auth/discord/callback',{query:{state:start.state,code:'test-code'}});return start;}
function authFetch(user=U){return async(url)=>String(url).endsWith('/oauth2/token')?ok(token()):ok({id:user,username:'Secondary',global_name:'Cuenta secundaria',avatar:null});}

test('fresh secondary login opens only the account portal and never grants a license or CONTROL role',async()=>{
 const h=await authHarness();await withFetch(authFetch(),async()=>{
  const start=await completeLogin(h),r=await h.invoke('GET /api/auth/discord/result',{query:{state:start.state},headers:{'x-vexen-login-token':start.pollToken}});
  assert.equal(r.rep.body.status,'completed');assert.equal(r.rep.body.user.accessMode,'portal');assert.match(r.rep.body.sessionToken,/^vxp1_/);assert.equal(h.calls.length,0);
  const me=await h.invoke('GET /api/auth/me',{headers:{authorization:'Bearer '+r.rep.body.sessionToken}});
  assert.equal(me.rep.body.user.id,U);assert.equal(me.rep.body.user.accessMode,'portal');assert.equal(h.calls.length,0);
 });
});
test('login requests identify + guilds once without forcing prompt=consent',async()=>{
 const h=await authHarness(),{rep}=await h.login(),url=new URL(rep.body.authorizationUrl);
 assert.equal(url.searchParams.get('scope'),'identify guilds');assert.equal(url.searchParams.has('prompt'),false);assert.ok(rep.body.pollToken);assert.ok(!url.href.includes(rep.body.pollToken));assert.equal(rep.headers['Cache-Control'],'no-store');
});
test('callback state alone cannot retrieve a credential; the polling proof is required',async()=>{
 const h=await authHarness();await withFetch(authFetch(),async()=>{const start=await completeLogin(h);
  for(const headers of [{},{'x-vexen-login-token':'wrong'}])assert.equal((await h.invoke('GET /api/auth/discord/result',{query:{state:start.state},headers})).rep.statusCode,403);
  const valid=await h.invoke('GET /api/auth/discord/result',{query:{state:start.state},headers:{'x-vexen-login-token':start.pollToken}});assert.equal(valid.rep.body.status,'completed');
  assert.equal((await h.invoke('GET /api/auth/discord/result',{query:{state:start.state},headers:{'x-vexen-login-token':start.pollToken}})).rep.statusCode,404);
 });
});
test('OAuth state is single-use even while its code exchange is still running',async()=>{
 const h=await authHarness(),start=(await h.login()).rep.body;let release;const gate=new Promise(r=>release=r);let exchanges=0;
 await withFetch(async url=>{if(String(url).endsWith('/oauth2/token')){exchanges++;await gate;return ok(token());}return ok({id:U,username:'test',global_name:null,avatar:null});},async()=>{
  const first=h.invoke('GET /api/auth/discord/callback',{query:{state:start.state,code:'test'}});
  const second=await h.invoke('GET /api/auth/discord/callback',{query:{state:start.state,code:'test'}});assert.equal(second.rep.statusCode,400);release();await first;assert.equal(exchanges,1);
 });
});
test('OAuth cancellation becomes a clear failed result instead of endless login polling',async()=>{
 const h=await authHarness(),start=(await h.login()).rep.body;
 const page=await h.invoke('GET /api/auth/discord/callback',{query:{state:start.state,error:'access_denied',error_description:'<script>bad</script>'}});
 assert.equal(page.rep.statusCode,400);assert.ok(!page.rep.body.includes('<script>bad'));
 const r=await h.invoke('GET /api/auth/discord/result',{query:{state:start.state},headers:{'x-vexen-login-token':start.pollToken}});assert.equal(r.rep.body.status,'failed');assert.equal(h.calls.length,0);
});
test('unknown callback state cannot create an account or use the network',async()=>{
 const h=await authHarness();await withFetch(()=>{throw Error('network must not run')},async()=>{const r=await h.invoke('GET /api/auth/discord/callback',{query:{state:'invented',code:'x'}});assert.equal(r.rep.statusCode,400);assert.equal(h.store.records.size,0);});
});
test('missing guilds scope does not create a partial portal session',async()=>{
 const h=await authHarness();await withFetch(async url=>String(url).endsWith('/oauth2/token')?ok(token({scope:'identify'})):ok({id:U,username:'test',avatar:null}),async()=>{
  const start=(await h.login()).rep.body,r=await h.invoke('GET /api/auth/discord/callback',{query:{state:start.state,code:'x'}});assert.equal(r.rep.statusCode,503);assert.equal(h.store.records.size,0);
 });
});
test('portal credentials never satisfy findStaffSession or touch PostgreSQL',async()=>{const h=await authHarness();assert.equal(await h.auth.findStaffSession('vxp1_'+ 'x'.repeat(64)),null);assert.equal(h.calls.length,0);});
test('losing CONTROL authorization keeps account licensing reachable without upgrading privileges',async()=>{
 const h=await authHarness({staff:{guild_id:A,user_id:U,username:'test',display_name:'Test',avatar_url:null}}),r=await h.invoke('GET /api/auth/me',{headers:{authorization:'Bearer existing-staff'}});
 assert.equal(r.rep.statusCode,200);assert.equal(r.rep.body.user.accessMode,'portal');assert.ok(h.calls.every(c=>c.sql.startsWith('SELECT')));
});
test('portal logout persists revocation and rejects that token after a module restart',async()=>{
 const h=await authHarness();await withFetch(authFetch(),async()=>{const start=await completeLogin(h),r=await h.invoke('GET /api/auth/discord/result',{query:{state:start.state},headers:{'x-vexen-login-token':start.pollToken}}),authorization='Bearer '+r.rep.body.sessionToken;
  assert.equal((await h.invoke('POST /api/auth/logout',{headers:{authorization}})).rep.statusCode,200);
  const restarted=await authHarness({store:h.store});assert.equal((await restarted.invoke('GET /api/auth/me',{headers:{authorization}})).rep.statusCode,401);assert.equal(restarted.calls.length,0);
 });
});
test('portal session expires without any staff-session fallback',async()=>{
 const store=memory(),h=await authHarness({store});await withFetch(authFetch(),async()=>{const start=await completeLogin(h),r=await h.invoke('GET /api/auth/discord/result',{query:{state:start.state},headers:{'x-vexen-login-token':start.pollToken}});
  for(const [key,value] of store.records)if(key.startsWith('portal-session:'))store.records.set(key,{...value,expiresAt:Date.now()-1});
  assert.equal((await h.invoke('GET /api/auth/me',{headers:{authorization:'Bearer '+r.rep.body.sessionToken}})).rep.statusCode,401);assert.equal(h.calls.length,0);
 });
});
test('portal guard blocks every protected route without seeding a guild context',async()=>{
 const app=fakeApp(),scope=loadTs(file('services/requestGuildScope.ts'));
 loadTs(file('services/requestGuildGuard.ts'),{'environment.ts':{environment:env},'requestGuildScope.ts':scope,'@vexmod/database':{getGuildLicenseState:()=>{throw Error('license lookup must not occur')}},'auth.ts':{bearerSessionToken:a=>a?.slice(7),findStaffSession:()=>{throw Error('staff lookup must not occur')}}}).installRequestGuildGuard(app);
 for(const url of ['/api/members','/api/control/workspace','/api/support/threads','/api/server-audit','/api/control/onboarding/features/welcome_dm','/api/control/guilds/../../members']){
  await scope.requestGuildScope.run({guildId:null,userId:null},async()=>{const rep=richReply();await app.hooks.preHandler(request({url,headers:{authorization:'Bearer vxp1_fake'},body:{guildId:A}}),rep);assert.equal(rep.statusCode,403);assert.equal(scope.requestGuildScope.getStore().guildId,null);});
 }
});
test('portal guard permits only the account entry points and still leaves guild scope empty',async()=>{
 const app=fakeApp(),scope=loadTs(file('services/requestGuildScope.ts'));
 loadTs(file('services/requestGuildGuard.ts'),{'environment.ts':{environment:env},'requestGuildScope.ts':scope,'@vexmod/database':{},'auth.ts':{bearerSessionToken:a=>a?.slice(7),findStaffSession:()=>{throw Error('not staff')}}}).installRequestGuildGuard(app);
 for(const url of ['/api/control/account','/api/control/guilds','/api/control/guilds/eligible','/api/control/guilds/connect',`/api/control/guilds/${B}/select`,`/api/licenses/${B}/requests`])await scope.requestGuildScope.run({guildId:null,userId:null},async()=>{const rep=richReply();await app.hooks.preHandler(request({url,headers:{authorization:'Bearer vxp1_fake'},body:{guildId:A}}),rep);assert.equal(rep.sent,false);assert.equal(scope.requestGuildScope.getStore().guildId,null);});
});

test('encrypted auth records survive reopening the store with the same secret',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vexen-auth-test-'));try{
  const {PersistentAuthStore}=loadTs(file('services/persistentAuthStore.ts')),one=new PersistentAuthStore(dir,'test-secret','test-app');
  await one.put('discord-grant',U,{access:'secret-access',refresh:'secret-refresh'});
  const raw=fs.readFileSync(path.join(dir,fs.readdirSync(dir)[0]),'utf8');assert.ok(!raw.includes('secret-access'));assert.ok(!raw.includes('secret-refresh'));
  const two=new PersistentAuthStore(dir,'test-secret','test-app');assert.deepEqual(await two.get('discord-grant',U),{access:'secret-access',refresh:'secret-refresh'});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('encrypted records reject cross-user substitution and corrupted ciphertext',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vexen-auth-test-'));try{
  const {PersistentAuthStore}=loadTs(file('services/persistentAuthStore.ts')),store=new PersistentAuthStore(dir,'secret','app');await store.put('discord-grant',U,{who:U});const nameU=fs.readdirSync(dir)[0];await store.put('discord-grant',V,{who:V});const nameV=fs.readdirSync(dir).find(n=>n!==nameU);
  fs.copyFileSync(path.join(dir,nameU),path.join(dir,nameV));await assert.rejects(store.get('discord-grant',V),/UNREADABLE/);
  fs.writeFileSync(path.join(dir,nameU),'corrupt');await assert.rejects(store.get('discord-grant',U),/UNREADABLE/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('auth vault does not create a directory merely to read a missing record',async()=>{
 const parent=fs.mkdtempSync(path.join(os.tmpdir(),'vexen-auth-test-'));try{const dir=path.join(parent,'not-created'),{PersistentAuthStore}=loadTs(file('services/persistentAuthStore.ts'));assert.equal(await new PersistentAuthStore(dir,'s','n').get('portal-session','hash'),null);assert.equal(fs.existsSync(dir),false);}finally{fs.rmSync(parent,{recursive:true,force:true});}
});
test('OAuth grant persists through discovery service restart without another authorization',async()=>{
 const {mod,store}=discovery();await mod.storeGuildGrant(U,token());let calls=0;
 await withFetch(async()=>{calls++;return ok([{id:A,name:'A',owner:true,permissions:'0',icon:null}]);},async()=>{const restarted=discovery(store).mod;assert.equal((await restarted.discoveryStatus(U)).connected,true);assert.equal((await restarted.discoverGuilds(U))[0].id,A);assert.equal(calls,1);});
});
test('expired access token refreshes automatically and rotates the stored refresh token',async()=>{
 const {mod,store}=discovery();await mod.storeGuildGrant(U,token({expires_in:1}));const requests=[];
 await withFetch(async(url,options)=>{requests.push({url:String(url),options});return String(url).endsWith('/oauth2/token')?ok(token({access_token:'new-access',refresh_token:'rotated-refresh'})):ok([{id:B,name:'B',owner:true,permissions:'0'}]);},async()=>{
  assert.equal((await mod.discoverGuilds(U))[0].id,B);assert.equal(requests.length,2);assert.equal(requests[0].options.body.get('grant_type'),'refresh_token');assert.equal(requests[1].options.headers.Authorization,'Bearer new-access');assert.equal((await store.get('discord-grant',U)).refreshToken,'rotated-refresh');
 });
});
test('parallel refreshes share one OAuth exchange and one guild request',async()=>{
 const {mod}=discovery();await mod.storeGuildGrant(U,token({expires_in:1}));let tokens=0,guilds=0;
 await withFetch(async url=>{await new Promise(r=>setTimeout(r,5));if(String(url).endsWith('/oauth2/token')){tokens++;return ok(token());}guilds++;return ok([]);},async()=>{await Promise.all(Array.from({length:8},()=>mod.discoverGuilds(U)));assert.equal(tokens,1);assert.equal(guilds,1);});
});
test('temporary Discord errors preserve a refreshable grant instead of asking for new consent',async()=>{
 const {mod}=discovery();await mod.storeGuildGrant(U,token());await withFetch(async()=>({ok:false,status:503}),async()=>{await assert.rejects(mod.discoverGuilds(U),e=>e.code==='DISCORD_TEMPORARILY_UNAVAILABLE');assert.equal((await mod.discoveryStatus(U)).connected,true);});
});
test('revoked refresh token fails closed and cannot fall back to cached guilds',async()=>{
 const {mod,store}=discovery();await mod.storeGuildGrant(U,token({expires_in:1}));await withFetch(async()=>({ok:false,status:400}),async()=>{await assert.rejects(mod.discoverGuilds(U),e=>e.code==='DISCORD_RECONNECT_REQUIRED');assert.equal((await mod.discoveryStatus(U)).connected,false);assert.equal((await store.get('discord-grant',U)).refreshToken,null);await assert.rejects(mod.discoverGuilds(U),e=>e.code==='DISCORD_RECONNECT_REQUIRED');});
});
test('a guild 401 triggers exactly one refresh attempt, then rejects a second 401',async()=>{
 const {mod}=discovery();await mod.storeGuildGrant(U,token());let exchanges=0,reads=0;await withFetch(async url=>{if(String(url).endsWith('/oauth2/token')){exchanges++;return ok(token());}reads++;return {ok:false,status:401};},async()=>{await assert.rejects(mod.discoverGuilds(U),e=>e.code==='DISCORD_RECONNECT_REQUIRED');assert.equal(exchanges,1);assert.equal(reads,2);});
});
test('a late refresh cannot overwrite credentials from a newer authorization',async()=>{
 const {mod,store}=discovery();await mod.storeGuildGrant(U,token({expires_in:1}));let release,started;const gate=new Promise(r=>release=r),entered=new Promise(r=>started=r);
 await withFetch(async()=>{started();await gate;return ok(token({access_token:'old-refreshed'}));},async()=>{
  const pending=mod.discoverGuilds(U);await entered;await mod.storeGuildGrant(U,token({access_token:'new-login'}));release();await assert.rejects(pending,e=>e.code==='DISCORD_CONNECTION_CHANGED');assert.equal((await store.get('discord-grant',U)).accessToken,'new-login');
 });
});
test('Discord rate limits enforce a backoff instead of repeated network calls',async()=>{
 const {mod}=discovery();await mod.storeGuildGrant(U,token());let calls=0;await withFetch(async()=>{calls++;return{ok:false,status:429,headers:{get:()=> '120'},json:async()=>({retry_after:120})};},async()=>{for(let i=0;i<3;i++)await assert.rejects(mod.discoverGuilds(U,true),e=>e.code==='DISCORD_RATE_LIMITED');assert.equal(calls,1);assert.ok((await mod.discoveryStatus(U)).retryAfterSeconds>0);});
});
test('a malformed guild page fails instead of authorizing from an incomplete list',async()=>{const {mod}=discovery();await mod.storeGuildGrant(U,token());await withFetch(async()=>ok([{id:B,name:'B',permissions:'32'}, {wrong:'data'}]),async()=>{await assert.rejects(mod.discoverGuilds(U),e=>e.code==='DISCORD_INVALID_RESPONSE');});});

test('server selection independently requires active license, CONTROL access and installed Bot',async()=>{
 for(const [active,authorized,installed,expected] of [[false,true,true,'license_inactive'],[true,false,true,'control_access_denied'],[true,true,false,'bot_not_installed'],[true,true,true,null]]){
  const service=loadTs(file('services/guildContext.ts'),{'@vexmod/database':{getGuildLicenseState:async()=>({active}),getDatabaseSchema:()=> 'vexen',getDatabasePool:()=>({query:async()=>({rows:[{name:'B',icon_url:null,owner_id:U}]})})},'staffAuthorization.ts':{authorizeStaffUser:async()=>({authorized,roleIds:[]})},'botStatus.ts':{getGuildBotPresence:()=>({installed,known:true})}}),r=await service.resolveGuildContext(B,U);assert.equal(r.authorized,expected===null);if(expected)assert.equal(r.reason,expected);
 }
});
test('portal grant lists only administrable remote guilds and creates no privileges',async()=>{
 const app=fakeApp(),writes=[],calls=[];
 await loadTs(file('routes/guildContext.ts'),{'@vexmod/database':{getDatabaseSchema:()=> 'vexen',getDatabasePool:()=>({query:async(sql,values)=>{calls.push({sql,values});if(/INSERT|UPDATE/.test(sql))writes.push(sql);return{rows:[]}}}),getGuildLicenseState:async()=>({active:false,status:'none'}),listAccessibleLicensedGuilds:async()=>[]},'accountSession.ts':{authenticateAccountSession:async()=>({kind:'portal',guildId:null,userId:U})},'auth.ts':{},'workspace.ts':{getProductLinks:()=>({})},'staffAuthorization.ts':{authorizeStaffUser:async()=>({authorized:false})},'botStatus.ts':{getGuildBotPresence:()=>({known:true,installed:false})},'guildContext.ts':{},'discordGuildDiscovery.ts':{discoverGuilds:async()=>[{id:A,name:'Owner',owner:true,permissions:'0',icon:null},{id:B,name:'Member',owner:false,permissions:'0',icon:null}],mayManageDiscordGuild:g=>g.owner}}).guildContextRoutes(app);
 const result=await app.routes.get('GET /api/control/guilds/eligible')(request(),richReply());assert.deepEqual(result.data.map(g=>g.guildId),[A]);assert.equal(result.data[0].controlAuthorized,false);assert.equal(writes.length,0);
});
test('portal without guilds authorization never falls back to local management snapshots',async()=>{
 const app=fakeApp();await loadTs(file('routes/guildContext.ts'),{'@vexmod/database':{getDatabaseSchema:()=> 'vexen',getDatabasePool:()=>({query:async()=>({rows:[]})})},'accountSession.ts':{authenticateAccountSession:async()=>({kind:'portal',guildId:null,userId:U})},'auth.ts':{},'workspace.ts':{getProductLinks:()=>({})},'staffAuthorization.ts':{},'botStatus.ts':{},'guildContext.ts':{canManageGuild:()=>{throw Error('must not fall back')}},'discordGuildDiscovery.ts':{discoverGuilds:async()=>null}}).guildContextRoutes(app);const rep=richReply();await app.routes.get('GET /api/control/guilds/eligible')(request(),rep);assert.equal(rep.statusCode,409);assert.equal(rep.body.error,'DISCORD_RECONNECT_REQUIRED');
});
test('OAuth callback pages share branding, safe theme, security headers and escaped text',()=>{
 const view=loadTs(file('views/oauthResult.ts'));for(const theme of ['dark','light','nebula','crimson','<img>']){
  const r=view.renderOAuthResult({title:'<script>alert(1)</script>',message:'A & B',theme,success:true});assert.ok(r.html.includes('VEXEN CONTROL'));assert.ok(r.html.includes('data:image/png;base64,'));assert.ok(!r.html.includes('<script>alert(1)</script>'));assert.ok(r.html.includes('&lt;script&gt;'));assert.ok(!r.html.includes('data-theme="<img>"'));assert.ok(r.headers['Content-Security-Policy'].includes("frame-ancestors 'none'"));assert.equal(r.headers['Cache-Control'],'no-store');assert.ok(r.html.includes('automáticamente'));
 }
});
test('Bot synchronization contracts use the real license helper without changing presence or command setup',()=>{
 const dir=path.resolve(__dirname,'../apps/bot/src/modules');for(const f of ['guildProfile.ts','guildBans.ts','guildStatistics.ts']){const text=fs.readFileSync(path.join(dir,f),'utf8');assert.ok(text.includes('hasActiveGuildLicense'));assert.ok(!text.includes('isGuildWhitelisted'));}
 const index=fs.readFileSync(path.resolve(dir,'../index.ts'),'utf8');assert.ok(index.includes('VEXEN_DEV_PRESENCE'));assert.ok(index.includes('syncVexenCommandSurface'));
});

test('authorized existing staff sessions retain their last-seen update without changing roles',async()=>{
 const h=await authHarness({authorized:true,staff:{guild_id:A,user_id:U,username:'staff',display_name:'Staff',avatar_url:null}});
 const r=await h.invoke('GET /api/auth/me',{headers:{authorization:'Bearer existing-staff'}});
 assert.equal(r.rep.body.user.accessMode,'control');assert.equal(h.calls.filter(c=>c.sql.startsWith('UPDATE')).length,1);
 assert.match(h.calls.at(-1).sql,/last_seen_at=NOW\(\)/);assert.ok(h.calls.every(c=>!/allowed_users|guild_licenses|control_roles/.test(c.sql)));
});

test('portal cannot probe a foreign license by calling the guild selection endpoint',async()=>{
 const app=fakeApp();let resolved=0,writes=0;
 await loadTs(file('routes/guildContext.ts'),{'@vexmod/database':{getDatabaseSchema:()=> 'vexen',getDatabasePool:()=>({query:async()=>{writes++;return{rows:[]}}})},'accountSession.ts':{authenticateAccountSession:async()=>({kind:'portal',guildId:null,userId:U})},'auth.ts':{},'workspace.ts':{getProductLinks:()=>({})},'staffAuthorization.ts':{authorizeStaffUser:async()=>({authorized:false})},'botStatus.ts':{},'guildContext.ts':{resolveGuildContext:async()=>{resolved++;throw Error('must not probe license')}},'discordGuildDiscovery.ts':{}}).guildContextRoutes(app);
 const rep=richReply();await app.routes.get('POST /api/control/guilds/:guildId/select')(request({params:{guildId:B}}),rep);assert.equal(rep.statusCode,403);assert.equal(rep.body.error,'control_access_denied');assert.equal(resolved,0);assert.equal(writes,0);
});
