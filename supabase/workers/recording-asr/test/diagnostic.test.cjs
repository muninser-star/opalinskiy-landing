const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),{createHmac,randomUUID}=require('node:crypto');
const {buildDiagnostic}=require('../diagnostic-build.cjs');
const source=fs.readFileSync(path.join(__dirname,'../index.js'),'utf8'),id=randomUUID(),attempt=randomUUID(),secret='synthetic-diagnostic-secret-only-123456';
const p=(i=id,a=attempt)=>({id:i,attempt:a,token:createHmac('sha256',secret).update('asr-worker:v1:'+i+':'+a).digest('base64url')});
const env={ASR_WORKER_SECRET:secret,POLZA_API_KEY:'synthetic-provider-key',CALLBACK_URL:'https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker'};
const derived=new Module(path.join(__dirname,'../index.js'),module);derived.filename=path.join(__dirname,'../index.js');derived.paths=module.paths;derived._compile(buildDiagnostic(source,{id,attempt}),derived.filename);
test('isolated diagnostic version refuses wrong job/attempt/proof, timer and raw CLI before network',async()=>{
 const calls=[],handler=derived.exports.createWorker({env,log:()=>{},request:async()=>{calls.push(1);throw Error('must not call')}});
 for(const payload of [p(randomUUID()),p(id,randomUUID()),{...p(),token:'x'.repeat(43)},{kind:'recording-asr-tick-v1',token:'x'.repeat(43)}]){
  const r=await handler({httpMethod:'POST',body:JSON.stringify(payload)});assert.equal(r.statusCode,403);
 }
 assert.equal((await handler(p())).code,'forbidden');assert.equal(calls.length,0);
 assert.doesNotMatch(source,/errorBodyBase64|privateDiagnostic/);
});
test('diagnostic private body appears only in operator response; callback/log contain bounded code only',async()=>{
 const calls=[],logs=[],rawError=Buffer.from('private synthetic URL and provider diagnostic').toString('base64');
 const handler=derived.exports.createWorker({env,log:c=>logs.push(c),request:async(u,b)=>{
  calls.push(b);
  if(b.action==='claim')return {status:200,body:{sourceUrl:'https://cuhplpukqhdfutcymtmv.supabase.co/storage/v1/object/sign/transcription-uploads/synthetic.m4a?token=synthetic',model:'ai-sage/gigaam-v3-diarize',durationSeconds:9,timeoutSeconds:1080}};
  if(u.includes('polza'))return {status:400,body:null,diagnostic:{httpStatus:400,errorBodyBase64:rawError,truncated:false}};
  return {status:200,body:{status:'failed'}};
 }});
 const r=await handler({httpMethod:'POST',body:JSON.stringify(p())}),body=JSON.parse(r.body);
 assert.equal(body.code,'whole_asr_provider_http_400');assert.equal(body.privateDiagnostic.errorBodyBase64,rawError);
 assert.deepEqual(logs,['whole_asr_provider_http_400']);assert.deepEqual(calls.at(-1),{action:'fail',...p(),code:'whole_asr_provider_http_400'});
 assert.doesNotMatch(JSON.stringify({logs,callback:calls.at(-1)}),/private synthetic|errorBodyBase64/);
});
test('diagnostic native error capture is limited to8KiB with explicit truncation and no retry',async()=>{
 const https=require('node:https'),{EventEmitter}=require('node:events'),original=https.request;let calls=0;
 try{
  for(const status of [201,202,415]){
   https.request=(_,__,respond)=>{calls++;const req=new EventEmitter();req.destroy=()=>{};req.end=()=>{const res=new EventEmitter();res.statusCode=status;res.destroy=()=>{};respond(res);setImmediate(()=>{res.emit('data',Buffer.from('x'.repeat(12000)));res.emit('end')})};return req;};
   const r=await derived.exports.requestJson('https://example.invalid/',{}, {timeoutMs:100});
   assert.equal(r.status,status);assert.equal(r.body,null);assert.equal(r.diagnostic.truncated,true);assert.equal(Buffer.from(r.diagnostic.errorBodyBase64,'base64').length,8192);
  }
  assert.equal(calls,3);
 }finally{https.request=original;}
});
