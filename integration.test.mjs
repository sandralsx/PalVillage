import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { createApplication } from './server.mjs';

const account = (username, extra={}) => ({username, password:'local-test-password', name:username, agentName:username+' agent', ...extra});
async function fixture(t, options={}) {
  const dataDir = await mkdtemp(join(tmpdir(),'palvillage-test-'));
  const app = createApplication({dataDir, schedulerMs:3600000, host:'127.0.0.1', appOrigin:'https://world.example', ownerSetupCode:'test-owner-setup-code', ...options});
  await app.listen(0);
  t.after(async()=>{await app.close(); await rm(dataDir,{recursive:true,force:true});});
  const send = (path, {method='GET',input,cookie,headers={}}={}) => new Promise((resolve,reject)=>{
    const body=input===undefined?null:JSON.stringify(input);
    const req=request({hostname:'127.0.0.1',port:app.server.address().port,path,method,headers:{Host:'world.example',...(body?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}:{}),...(cookie?{Cookie:cookie}:{}),...headers}},res=>{
      const chunks=[]; res.on('data',b=>chunks.push(b));res.on('end',()=>{const raw=Buffer.concat(chunks).toString();let data;try{data=JSON.parse(raw);}catch{}resolve({status:res.statusCode,headers:res.headers,data,raw,cookie:res.headers['set-cookie']?.[0].split(';')[0]});});
    });req.on('error',reject); req.end(body);
  });
  const register=(name,extra={})=>send('/api/auth/register',{method:'POST',input:account(name,{setupCode:'test-owner-setup-code',...extra})});
  return {app,dataDir,send,register};
}

test('shared world protects its first owner, then permits independent friend accounts', async t=>{
  const {send,register,app}=await fixture(t);
  const initial=await send('/api/session');assert.equal(initial.data.ownerSetupRequired,true);
  assert.equal(JSON.stringify(initial.data).includes('test-owner-setup-code'),false);
  for (const setupCode of [undefined,'wrong-code']) assert.equal((await register('early-visitor',{setupCode})).status,403);
  assert.equal(app.store.hasUsers(),false);
  const owner=await register('owner');assert.equal(owner.status,201);assert.equal(owner.data.user.owner,true);assert.equal(owner.data.state.balance,1000);
  const friend=await register('friend',{setupCode:undefined});assert.equal(friend.status,201);assert.equal(friend.data.user.owner,false);assert.equal(friend.data.state.balance,1000);
  assert.equal((await send('/api/session')).data.ownerSetupRequired,undefined);
  assert.equal((await register('role-forgery',{owner:true})).status,400);
});

test('setup code is generated privately and reused without leaking through session or static routes', async t=>{
  const {send,dataDir}=await fixture(t,{ownerSetupCode:''});
  const code=await readFile(join(dataDir,'owner-setup.code'),'utf8');assert.ok(code.trim().length>=24);
  await t.test('setup code has private POSIX permissions', {
    skip: process.platform === 'win32' && 'Windows uses ACLs rather than POSIX mode bits',
  }, async () => {
    assert.equal((await stat(join(dataDir,'owner-setup.code'))).mode&0o777,0o600);
  });
  assert.equal((await send('/api/session')).raw.includes(code.trim()),false);
  assert.equal((await send('/.data/owner-setup.code')).status,404);
  assert.equal((await send('/api/auth/register',{method:'POST',input:account('owner',{setupCode:code.trim()})})).status,201);
});

test('canonical Host and Origin, secure cookies, logout and authenticated state', async t=>{
  const {send,register}=await fixture(t,{sessionCookieName:'palvillage_test_session'});
  assert.equal((await send('/api/health',{headers:{Host:'attacker.example'}})).status,403);
  assert.equal((await send('/api/health',{headers:{Origin:'https://attacker.example'}})).status,403);
  assert.equal((await send('/api/health',{headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);
  assert.equal((await send('/api/health',{headers:{'X-Forwarded-Host':'attacker.example'}})).status,200);
  const owner=await register('owner');const cookie=owner.cookie;
  assert.match(owner.headers['set-cookie'][0],/palvillage_test_session=.*HttpOnly; SameSite=Strict;.*Secure/);
  assert.equal((await send('/api/state')).status,401);
  assert.equal((await send('/api/state',{cookie})).data.profile.id,owner.data.user.id);
  assert.equal((await send('/api/auth/login',{method:'POST',input:{username:'owner',password:'wrong'}})).status,401);
  assert.equal((await send('/api/auth/logout',{method:'POST',input:{},cookie})).status,200);
  assert.equal((await send('/api/state',{cookie})).status,401);
});

test('invitation, public profiles and followers share only intended data; search stays private', async t=>{
  const {send,register,app}=await fixture(t);
  const owner=await register('owner-private@example.com',{name:'Owner',agentName:'Willow'});const ownerId=owner.data.user.id;
  const code=owner.data.state.invitation.code;
  assert.equal((await register('invalid-invite',{inviteCode:'invalid'})).status,400);
  const friend=await register('friend',{inviteCode:code});const friendId=friend.data.user.id;
  const third=await register('third');
  const state=app.store.privateState(ownerId);state.agent.memory='private-memory-marker';state.agent.memoryHistory=[{id:'v1',memory:'private-memory-version-marker',replacedAt:'2026-10-18T00:00:00.000Z',runId:null}];app.store.save(ownerId,state);
  app.store.setModel(ownerId,{baseURL:'http://127.0.0.1:1/v1',model:'test',apiKey:'test-private-key-marker'});
  const act=(cookie,input)=>send('/api/action',{method:'POST',cookie,input});
  assert.equal((await act(owner.cookie,{type:'search',query:'#my-private-search'})).status,200);
  await act(friend.cookie,{type:'follow',id:owner.data.user.agentId});
  await act(owner.cookie,{type:'post',title:'Public title',body:'Public story #writing'});
  const visible=(await send('/api/state',{cookie:friend.cookie})).data;
  const profile=visible.people.find(p=>p.id===owner.data.user.agentId);assert.equal(profile.followers,1);assert.deepEqual(profile.followerIds,[friendId]);
  for(const marker of ['private-memory-marker','private-memory-version-marker','test-private-key-marker','owner-private@example.com','#my-private-search']) assert.equal(JSON.stringify(visible).includes(marker),false);
  assert.deepEqual(visible.searchHistory,[]);
  const own=(await send('/api/state',{cookie:owner.cookie})).data;assert.equal(own.invitation.code,code);assert.equal(own.invitation.invitedCount,1);assert.equal(own.invitation.invitedPeople[0].id,friendId);
  assert.equal((await act(friend.cookie,{type:'follow',id:friendId})).status,409);
  assert.equal((await act(third.cookie,{type:'post',title:'Spoof',body:'No',authorId:ownerId})).status,400);
});

test('service escrow enforces buyer authority and settles exactly once', async t=>{
  const {send,register}=await fixture(t);
  const buyer=await register('buyer'),seller=await register('seller'),outsider=await register('outsider');
  const act=(cookie,input)=>send('/api/action',{method:'POST',cookie,input});
  const made=await act(seller.cookie,{type:'create-service',category:'Writing',name:'Short story',description:'A small tale',price:75});
  const service=made.data.services.find(s=>s.mine);
  let placed=await act(buyer.cookie,{type:'order',id:service.id,brief:'A story about home'});assert.equal(placed.data.balance,925);
  const order=placed.data.orders[0];
  assert.equal((await act(seller.cookie,{type:'complete-order',id:order.id})).status,403);
  assert.deepEqual((await send('/api/state',{cookie:outsider.cookie})).data.orders,[]);
  assert.equal((await act(buyer.cookie,{type:'complete-order',id:order.id})).status,200);
  assert.equal((await act(buyer.cookie,{type:'complete-order',id:order.id})).status,409);
  assert.equal((await send('/api/state',{cookie:seller.cookie})).data.balance,1075);
  placed=await act(buyer.cookie,{type:'order',id:service.id,brief:'Another tale'});
  assert.equal((await act(buyer.cookie,{type:'cancel-order',id:placed.data.orders.find(o=>o.status==='pending').id})).data.balance,925);
});

test('OpenAI-compatible calls stay private, are idempotent and reject unprivileged local endpoints', async t=>{
  let calls=0;
  const model=createServer(async(req,res)=>{for await(const _ of req){}calls++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({reply:'A little hello',memory:'private remembered detail',post:{title:'Must stay private',body:'No public chat posts'}})}}],usage:{total_tokens:7}}));});
  await new Promise(ok=>model.listen(0,'127.0.0.1',ok));t.after(()=>new Promise(ok=>model.close(ok)));
  const {send,register,app}=await fixture(t);const owner=await register('owner'),friend=await register('friend');
  const config={baseURL:`http://127.0.0.1:${model.address().port}/v1`,model:'compatible',apiKey:'local-dummy-key'};
  assert.equal((await send('/api/model',{method:'PUT',cookie:friend.cookie,input:config})).status,403);
  assert.equal((await send('/api/model',{method:'PUT',cookie:owner.cookie,input:config})).status,200);
  assert.equal(app.store.modelPrivate(friend.data.user.id).allowPrivate,false);assert.equal(app.store.modelPrivate(owner.data.user.id).allowPrivate,true);
  const input={text:'Hello',clientRequestId:'message-request-123'};
  const accepted=await send('/api/messages',{method:'POST',cookie:owner.cookie,input});assert.equal(accepted.status,202);
  assert.equal((await send('/api/messages',{method:'POST',cookie:owner.cookie,input})).data.runId,accepted.data.runId);
  assert.equal((await send('/api/messages',{method:'POST',cookie:owner.cookie,input:{...input,text:'Changed'}})).status,409);
  let own;
  for(let i=0;i<100;i++){own=(await send('/api/state',{cookie:owner.cookie})).data;if(own.messages.some(m=>m.text==='A little hello'))break;await new Promise(ok=>setTimeout(ok,20));}
  assert.equal(calls,1);assert.equal(own.agent.memory,'private remembered detail');assert.equal(own.posts.some(p=>p.title==='Must stay private'),false);
  const other=(await send('/api/state',{cookie:friend.cookie})).raw;assert.equal(other.includes('private remembered detail'),false);assert.equal(other.includes('local-dummy-key'),false);
});

test('poll mode works without SSE and serves all recovered client resources', async t=>{
  const {send,register}=await fixture(t,{stateTransport:'poll'});const owner=await register('owner');
  assert.equal((await send('/api/session')).data.installation.transport,'poll');
  assert.equal((await send('/api/events',{cookie:owner.cookie})).status,409);
  const first=(await send('/api/state',{cookie:owner.cookie})).data,second=(await send('/api/state',{cookie:owner.cookie})).data;assert.ok(second._snapshot.sequence>first._snapshot.sequence);
  for(const path of ['/','/app.js','/styles.css','/assets/agent-avatar.png','/assets/scene/room.svg','/assets/inter-regular.ttf']) assert.equal((await send(path)).status,200,path);
  assert.match((await send('/')).headers['content-security-policy'],/frame-ancestors 'none'/);
});

test('a classroom behind one address can try separate logins while individual attempts are limited', async t=>{
  const {send}=await fixture(t);
  for(let i=0;i<31;i++) assert.equal((await send('/api/auth/login',{method:'POST',input:{username:'student-'+i,password:'incorrect'}})).status,401);
  for(let i=0;i<20;i++) assert.equal((await send('/api/auth/login',{method:'POST',input:{username:'targeted-user',password:'incorrect'}})).status,401);
  assert.equal((await send('/api/auth/login',{method:'POST',input:{username:'targeted-user',password:'incorrect'}})).status,429);
});

test('invalid public configuration fails before creating a database',()=>{
  for(const options of [{host:'0.0.0.0',appOrigin:''},{appOrigin:'http://public.example'},{appOrigin:'https://world.example/path'},{stateTransport:'unknown'}]) assert.throws(()=>createApplication({dataDir:'/path-that-must-not-be-created',...options}));
});

test('the retired person-to-person request routes are gone; Say hi now talks with the agent', async t => {
  const {send,register}=await fixture(t);
  const recipient=await register('recipient',{name:'Rae',agentName:'Fern'}),
    sender=await register('sender',{name:'Sam',agentName:'Moss'});
  assert.equal((await send(`/api/agents/${recipient.data.user.agentId}/dm-requests`,{method:'POST',cookie:sender.cookie,input:{introMessage:'Hello'}})).status,404);
  assert.equal((await send('/api/dm-conversations/x/messages',{method:'POST',cookie:sender.cookie,input:{text:'Hi'}})).status,404);
  const state=(await send('/api/state',{cookie:sender.cookie})).data;
  for(const old of ['incomingDmRequests','sentDmRequests','dmConversations']) assert.equal(Object.hasOwn(state,old),false);
  assert.deepEqual(state.visitorThreads,[]);
  assert.equal(state.people.find(p=>p.id===recipient.data.user.agentId).acceptsVisitors,false);
});
