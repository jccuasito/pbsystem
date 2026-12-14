const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),http=require('node:http');
const {transformSync}=require('esbuild'),h3=require('h3'),{gunzipSync}=require('node:zlib');
function load(file,dependencies={}){const module={exports:{}};vm.runInNewContext(transformSync(fs.readFileSync(file,'utf8'),{loader:'ts',format:'cjs'}).code,{module,Buffer,ArrayBuffer,Error,console,require:name=>name in dependencies?dependencies[name]:name.startsWith('.')?{}:require(name)});return module.exports}
async function server(handler,before){const app=h3.createApp({onBeforeResponse:before});app.use(h3.eventHandler(handler));const server=http.createServer(h3.toNodeListener(app));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return{url:'http://127.0.0.1:'+server.address().port,close:()=>new Promise(resolve=>server.close(resolve))}}
function raw(url,headers={}){return new Promise((resolve,reject)=>http.get(url,{headers},res=>{const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(chunks)}))}).on('error',reject))}
test('large financial JSON is lossless gzip with private no-store and correct negotiation',async()=>{
 const {compressJsonResponse}=load('server/utils/responseCompression.ts');
 const body={items:Array.from({length:1305},(_,i)=>({EmployeeID:Math.floor(i/15)+1,day:i%15,regular:8,ot:4,status:'Present',notes:'Synthetic QA only'}))};
 const s=await server(event=>{h3.setHeader(event,'Cache-Control','private, no-store');h3.setHeader(event,'Vary','Origin');return body},compressJsonResponse);
 try{const identity=await raw(s.url+'/api/attendance/test',{'Accept-Encoding':'identity'});const gzip=await raw(s.url+'/api/attendance/test',{'Accept-Encoding':'br, gzip;q=0.7'});assert.equal(gzip.status,200);assert.equal(gzip.headers['content-encoding'],'gzip');assert.equal(gzip.headers['cache-control'],'private, no-store');assert.equal(gzip.headers.vary,'Origin, Accept-Encoding');assert.ok(gzip.bytes.length<identity.bytes.length/5);assert.deepEqual(JSON.parse(gunzipSync(gzip.bytes)),body);for(const encoding of ['gzip;q=0, *;q=1','br','gzip;q=oops']){const r=await raw(s.url+'/api/attendance/test',{'Accept-Encoding':encoding});assert.equal(r.headers['content-encoding'],undefined);assert.deepEqual(JSON.parse(r.bytes),body)}}finally{await s.close()}
});
test('compression leaves authentication, binary files, errors and tiny responses untouched',async()=>{
 const {compressJsonResponse}=load('server/utils/responseCompression.ts');
 const s=await server(event=>{if(event.path==='/api/file'){h3.setHeader(event,'Content-Type','image/png');return Buffer.alloc(4096,1)}if(event.path==='/api/error')throw h3.createError({statusCode:403,statusMessage:'Denied'});return event.path==='/api/tiny'?{ok:true}:{items:'repeat'.repeat(1000)}},compressJsonResponse);
 try{for(const path of ['/api/auth/me','/api/employee-portal/auth/login','/api/file','/api/error','/api/tiny']){const r=await raw(s.url+path,{'Accept-Encoding':'gzip'});assert.equal(r.headers['content-encoding'],undefined,path)}}finally{await s.close()}
});
test('organization logos revalidate by content, retain private caching and still authorize before 304',async()=>{
 let authorized=true,bytes=Buffer.from('original-logo');
 const {getOrganizationLogo}=load('server/utils/organizationCrud.ts',{'./auth':{requireSession:()=>{if(!authorized)throw h3.createError({statusCode:401});return{sub:1}}},'../connection/dbconnect':{execute:async()=>[[{LogoData:bytes,LogoMimeType:'image/png'}]]}});
 const s=await server(getOrganizationLogo);
 try{const url=s.url+'/api/organization/logo?resource=agency&id=1';const first=await raw(url);assert.equal(first.status,200);assert.equal(first.headers['cache-control'],'private, max-age=300, must-revalidate');assert.ok(first.headers.etag);const same=await raw(url,{'If-None-Match':first.headers.etag});assert.equal(same.status,304);assert.equal(same.bytes.length,0);bytes=Buffer.from('changed-logo');const changed=await raw(url,{'If-None-Match':first.headers.etag});assert.equal(changed.status,200);assert.notEqual(changed.headers.etag,first.headers.etag);authorized=false;assert.equal((await raw(url,{'If-None-Match':changed.headers.etag})).status,401)}finally{await s.close()}
});
