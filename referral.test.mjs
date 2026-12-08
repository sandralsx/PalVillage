import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store,today} from './store.mjs';
import {createApplication} from './server.mjs';
import {retainedInvite,forgetInvite} from './client/invite.js';

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'palvillage-referrals-'));
  const store=new Store(dir);
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const register=name=>store.register({username:name,password:'local-test-only',name,agentName:name+' agent'});
  return {store,register};
}

test('post-signup attribution is first-wins, idempotent and cannot mint credits or self-refer',async t=>{
  const {store,register}=await fixture(t);
  const alice=register('alice'),bob=register('bob'),chris=register('chris');
  const aCode=store.invitation(alice).code,cCode=store.invitation(chris).code;
  assert.throws(()=>store.action(alice,{type:'link-invite',code:aCode}),e=>e.code==='self_invite');
  assert.throws(()=>store.action(bob,{type:'link-invite',code:'unavailable'}),e=>e.code==='invalid_invite');
  store.action(bob,{type:'link-invite',code:aCode});
  store.action(bob,{type:'link-invite',code:aCode});
  assert.throws(()=>store.action(bob,{type:'link-invite',code:cCode}),e=>e.code==='already_attributed');
  assert.deepEqual(store.invitation(bob).linkedTo,{id:alice,name:'alice'});
  assert.equal(store.invitation(alice).invitedCount,1);
  assert.equal(store.state(alice).notices.filter(n=>n.type==='invite').length,1);
  assert.equal(store.state(alice).balance,1000);assert.equal(store.state(bob).balance,1000);
  assert.equal(store.invitation(chris).invitedCount,0);
});

test('late binding expires at seven days while an existing attribution remains retryable',async t=>{
  const {store,register}=await fixture(t);
  const alice=register('alice'),bob=register('bob'),late=register('late');
  const code=store.invitation(alice).code;
  store.action(bob,{type:'link-invite',code});
  const old=new Date(Date.now()-7*86400000-1).toISOString();
  store.db.prepare('UPDATE users SET created_at=? WHERE id IN (?,?)').run(old,bob,late);
  assert.equal(store.invitation(late).canLink,false);
  assert.throws(()=>store.action(late,{type:'link-invite',code}),e=>e.code==='invite_window_expired');
  assert.doesNotThrow(()=>store.action(bob,{type:'link-invite',code}));
  assert.equal(store.invitation(alice).invitedCount,1);
});

test('referral history uses actual linking time and exposes only public companion details to the inviter',async t=>{
  const {store,register}=await fixture(t);const alice=register('alice'),bob=register('bob');
  store.action(bob,{type:'link-invite',code:store.invitation(alice).code});
  const linkedAt='2026-10-18T03:30:00.000Z';
  store.db.prepare('UPDATE referrals SET created_at=? WHERE invitee_id=?').run(linkedAt,bob);
  const state=store.privateState(bob);state.agent.memory='private-referral-memory';store.save(bob,state);
  const record=store.invitation(alice).history[0];
  assert.deepEqual(record,{id:bob,name:'bob',agentName:'bob agent',createdAt:linkedAt,day:today(new Date(linkedAt))});
  assert.equal(JSON.stringify(store.invitation(alice)).includes('private-referral-memory'),false);
  assert.deepEqual(store.invitation(bob).history,[]);
});

test('only the first validated invite is retained, with a strict seven-day local lifetime',()=>{
  const values=new Map(),storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
  assert.equal(retainedInvite(storage,'FIRST-code',1000),'FIRST-code');
  assert.equal(retainedInvite(storage,'SECOND-code',2000),'FIRST-code');
  assert.equal(retainedInvite(storage,'',1000+7*86400000-1),'FIRST-code');
  assert.equal(retainedInvite(storage,'',1000+7*86400000),'');
  assert.equal(retainedInvite(storage,'SECOND-code',1000+7*86400000),'SECOND-code');
  forgetInvite(storage);assert.equal(retainedInvite(storage,'',2000),'');
  assert.equal(retainedInvite(storage,'not a code',2000),'');
  const blocked={getItem(){throw Error('storage disabled');}};
  assert.equal(retainedInvite(blocked,'FIRST-code',2000),'FIRST-code');
});

test('anonymous invite validation returns no account data and browser modules use JavaScript MIME',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'palvillage-invite-api-'));
  const app=createApplication({dataDir:dir,appOrigin:'',host:'127.0.0.1'});await app.listen(0);
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const owner=app.store.register({username:'private-inviter@example.com',password:'local-test-only',name:'Inviter',agentName:'Fern'}),code=app.store.invitation(owner).code;
  const base='http://127.0.0.1:'+app.server.address().port;
  const response=await fetch(base+'/api/invites/'+code);
  assert.deepEqual(await response.json(),{valid:true});
  assert.equal((await fetch(base+'/api/invites/invalid')).status,400);
  for(const path of ['/invite.js','/vendor/qrcode.js']){
    const asset=await fetch(base+path);assert.equal(asset.status,200);assert.match(asset.headers.get('content-type'),/text\/javascript/);await asset.arrayBuffer();
  }
});
