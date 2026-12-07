// Disposable reproduction: three fixture accounts, local mock, delayed uploads.
// node output/acceptance-709b99a/slow-upload-qa.mjs
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../../../server.mjs';
const directory = await mkdtemp(join(tmpdir(), 'palvillage-upload-route-'));
const provider = createServer(async (req,res) => {
  for await (const _ of req) {}
  res.writeHead(200, {'Content-Type':'application/json'});
  res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({reply:'Local QA reply.'})}}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}));
});
await new Promise(ok=>provider.listen(44002,'127.0.0.1',ok));
const app=createApplication({dataDir:directory,schedulerMs:60000});
const ids=[];
for (const [username,name,agentName] of [['qa-owner','Alex','Mori'],['qa-friend','Jamie','Fern'],['qa-other','Taylor','Pip']]) {
  const id=app.store.register({username,password:'local-qa-only',name,agentName});
  const s=app.store.privateState(id);
  s.onboarding.completed=true;s.onboarding.step=9;
  app.store.save(id,s);
  app.store.db.prepare("UPDATE users SET model_json=json_set(model_json,'$.baseURL',?,'$.model','qa-mock','$.allowPrivate',json('true'),'$.visitorChatEnabled',json('true'),'$.dailyCallLimit',100,'$.visitorDailyLimit',100) WHERE id=?").run('http://127.0.0.1:44002/v1',id);
  ids.push(id);
}
for (const id of ids.slice(1)) app.store.acceptVisitorDisclosure(ids[0],app.store.state(id).profile.agentId,1);
const handle=app.server.listeners('request')[0];
app.server.removeAllListeners('request');
app.server.on('request',(req,res)=>{
  if(req.method==='POST'&&req.url==='/api/uploads') setTimeout(()=>handle(req,res),20000);
  else handle(req,res);
});
await app.listen(44001);
console.log('Disposable upload QA: http://127.0.0.1:44001; uploads wait 20 seconds.');
async function close(){await app.close();await new Promise(ok=>provider.close(ok));await rm(directory,{recursive:true,force:true});process.exit(0);}
for(const event of ['SIGINT','SIGTERM'])process.once(event,close);
