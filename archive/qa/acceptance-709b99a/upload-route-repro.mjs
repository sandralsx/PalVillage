// Reproduce the state race using the current application functions, without a browser.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../../../client/app.js',import.meta.url),'utf8');
const upload=source.slice(source.indexOf('async function uploadImages('),source.indexOf('// @ suggestions'));
const visitor=source.slice(source.indexOf('async function uploadVisitorPhoto('),source.indexOf('async function loadAdmin('));
const clear=source.split('\n').find(x=>x.includes('visitorMedia = [];')&&x.includes('next === "say-hi"'));
let release;
const context=vm.createContext({composeMedia:[],visitorMedia:[],dmAgentId:'agent-A',toast(){},renderComposeMedia(){},fetch:()=>new Promise(r=>{release=r;})});
vm.runInContext(upload+'\n'+visitor+'\npending = uploadVisitorPhoto([{type:"image/png"}]);',context);
vm.runInContext('next="say-hi";parts=["say-hi","agent-B"];'+clear+'dmAgentId=parts[1];',context);
release({ok:true,json:async()=>({id:'photo-for-agent-A'})});
await context.pending;
console.log(JSON.stringify({route:context.dmAgentId,expectedPhotos:[],actualPhotos:context.visitorMedia.map(m=>m.id),reproduced:context.visitorMedia.length>0}));
