const {test}=require('node:test'),assert=require('node:assert/strict'),{createHmac,randomUUID}=require('node:crypto');
const {createWorker,validClaim,parseEvent,providerError,requestJson,ASR_TIMEOUT_MS,MAX_RESULT_BYTES}=require('../index.js');
const secret='synthetic-worker-secret-for-unit-tests-only';
const env={ASR_WORKER_SECRET:secret,POLZA_API_KEY:'synthetic-polza-key',CALLBACK_URL:'https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker'};
const payload=()=>{const p={id:randomUUID(),attempt:randomUUID()};return {...p,token:createHmac('sha256',secret).update('asr-worker:v1:'+p.id+':'+p.attempt).digest('base64url')}};
const claim=()=>({sourceUrl:'https://cuhplpukqhdfutcymtmv.supabase.co/storage/v1/object/sign/transcription-uploads/test/synthetic.m4a?token=synthetic',model:'ai-sage/gigaam-v3-diarize',durationSeconds:154.6,timeoutSeconds:1080});
const raw={text:'[S1] Учебный первый голос. [S2] Учебный второй голос.',duration:154.6,segments:[{start:0,end:3,text:'Учебный первый голос.'},{start:121,end:125,text:'Учебный второй голос.'}]};
function fixture(options={}){
  const calls=[],logs=[],pauses=[];let callbackAttempt=0;
  const handler=createWorker({env:{...env,...options.env},log:c=>logs.push(c),sleep:async ms=>pauses.push(ms),request:async(url,body,limits)=>{
    calls.push({url,body,limits});
    if(url.includes('polza.ai')){
      if(options.throwProvider)throw Error('private upstream text '+env.POLZA_API_KEY);
      return {status:options.providerStatus||200,body:options.raw===undefined?raw:options.raw};
    }
    if(body.action==='claim')return {status:options.claimStatus||200,body:options.claim===undefined?claim():options.claim};
    callbackAttempt++;
    if(options.callbackFailure==='network')throw Error('private callback URL');
    return {status:callbackAttempt<=(options.callbackFailures||0)?503:options.finalStatus||200,body:{ok:true}};
  }});
  return {handler,calls,logs,pauses};
}
test('invalid HMAC, forged attempt, malformed/oversized payload cause zero network calls',async()=>{
  for(const event of [{...payload(),token:'x'.repeat(43)},{...payload(),attempt:randomUUID()},'x'.repeat(5000),'{',null,[],{...payload(),callbackUrl:'https://attacker.invalid'}, {httpMethod:'GET',body:JSON.stringify(payload())}]){
    const f=fixture(),r=await f.handler(event);assert.equal(r.code||JSON.parse(r.body).code,'forbidden');assert.equal(f.calls.length,0);assert.equal(f.logs.length,0);
  }
  const f=fixture();const r=await f.handler({httpMethod:'POST',body:JSON.stringify({...payload(),token:'x'.repeat(43)})});assert.equal(r.statusCode,403);
});
test('raw object, JSON string, Buffer and synchronous JSON envelope are accepted without trusting headers',async()=>{
  for(const make of [x=>x,x=>JSON.stringify(x),x=>Buffer.from(JSON.stringify(x)),x=>({httpMethod:'POST',body:JSON.stringify(x),headers:{Origin:'https://attacker.invalid'}})]){
    const f=fixture(),r=await f.handler(make(payload()));assert.equal(r.code||JSON.parse(r.body).code,'completed');assert.equal(f.calls.length,3);assert.equal(f.calls[0].body.action,'claim');assert.equal(f.calls[1].body.model,'ai-sage/gigaam-v3-diarize');assert.equal(f.calls[1].limits.timeoutMs,1080000);assert.equal(f.calls[1].limits.maxBytes,2097152);assert.equal(f.calls[2].body.action,'complete');assert.deepEqual(f.calls[2].body.result,raw);
  }
});
test('duplicate/stale claim 409 never calls paid ASR or complete',async()=>{
  const f=fixture({claimStatus:409}),r=await f.handler(payload());assert.equal(r.code,'ignored');assert.equal(f.calls.length,1);
});
test('signed source origin/path, duration, model and provider timeout are strict before paid request',async()=>{
  for(const bad of [{...claim(),sourceUrl:'https://attacker.invalid/audio?token=synthetic'},{...claim(),sourceUrl:claim().sourceUrl.replace('/sign/','/public/')},{...claim(),sourceUrl:claim().sourceUrl.replace('https:','http:')},{...claim(),sourceUrl:claim().sourceUrl.replace('?token=synthetic','')},{...claim(),durationSeconds:10801},{...claim(),model:'other'},{...claim(),timeoutSeconds:1200}]){
    assert.equal(validClaim(bad),false);const f=fixture({claim:bad});assert.equal((await f.handler(payload())).code,'claim_invalid');assert.equal(f.calls.filter(x=>x.url.includes('polza')).length,0);assert.equal(f.calls.at(-1).body.code,'whole_asr_rejected');
  }
});
test('known provider failures map exact codes; unknown 5xx/network sends fail without ASR retry',async()=>{
  for(const [providerStatus,code] of [[400,'whole_asr_rejected'],[401,'polza_key_rejected'],[403,'polza_key_rejected'],[402,'polza_balance'],[429,'polza_busy'],[503,'whole_asr_unknown']]){
    const f=fixture({providerStatus});const r=await f.handler(payload());assert.equal(r.code,code);assert.equal(f.calls.filter(x=>x.url.includes('polza')).length,1);assert.equal(f.calls.at(-1).body.action,'fail');assert.equal(f.calls.at(-1).body.code,code);assert.deepEqual(f.logs,[code]);
  }
  const f=fixture({throwProvider:true});assert.equal((await f.handler(payload())).code,'whole_asr_unknown');assert.equal(f.calls.filter(x=>x.url.includes('polza')).length,1);assert.doesNotMatch(JSON.stringify(f.logs),/private|synthetic-polza-key/);
});
test('callback transient failure retries callback only; permanent/later callback has bounded terminal behavior',async()=>{
  let f=fixture({callbackFailures:2});assert.equal((await f.handler(payload())).code,'completed');assert.equal(f.calls.filter(x=>x.url.includes('polza')).length,1);assert.equal(f.calls.filter(x=>x.body.action==='complete').length,3);assert.deepEqual(f.pauses,[2000,2000]);
  f=fixture({callbackFailure:'network'});assert.equal((await f.handler(payload())).code,'callback_unconfirmed');assert.equal(f.calls.filter(x=>x.url.includes('polza')).length,1);assert.equal(f.calls.filter(x=>x.body.action==='complete').length,3);
  f=fixture({finalStatus:409});assert.equal((await f.handler(payload())).code,'ignored');assert.equal(f.calls.filter(x=>x.body.action==='complete').length,1);
});
test('oversized/malformed raw result never reaches complete; fixed configuration cannot redirect callback',async()=>{
  for(const value of [null,[],42,{text:'x'.repeat(MAX_RESULT_BYTES)}]){const f=fixture({raw:value});assert.equal((await f.handler(payload())).code,'whole_asr_unknown');assert.equal(f.calls.filter(x=>x.body.action==='complete').length,0);assert.equal(f.calls.at(-1).body.action,'fail');}
  const f=fixture({env:{CALLBACK_URL:'https://attacker.invalid'}});assert.equal((await f.handler(payload())).code,'worker_config');assert.equal(f.calls.length,0);
});
test('absolute timeouts leave bounded callback reserve and no output contains secrets/transcript',async()=>{
  assert.ok(3*15000+2*2000+ASR_TIMEOUT_MS+3*15000+2*2000<20*60000);
  const f=fixture({providerStatus:503});const r=await f.handler(payload());const output=JSON.stringify({result:r,logs:f.logs});assert.doesNotMatch(output,/synthetic-worker-secret|synthetic-polza-key|sourceUrl|Учебный/);
});
test('duplicate delivery races through one durable claim and issues a single ASR POST',async()=>{
  let claimed=false,asr=0;
  const handler=createWorker({env,sleep:async()=>{},log:()=>{},request:async(url,b)=>{
    if(b.action==='claim'){if(claimed)return {status:409};claimed=true;return {status:200,body:claim()};}
    if(url.includes('polza')){asr++;return {status:200,body:raw};}
    return {status:200,body:{ok:true}};
  }});
  const p=payload(),results=await Promise.all([handler(p),handler(p)]);assert.equal(asr,1);assert.deepEqual(results.map(x=>x.code).sort(),['completed','ignored']);
});
test('native HTTP transport caps response, enforces absolute deadline and never disables TLS or retries',async()=>{
  const https=require('node:https'),{EventEmitter}=require('node:events'),original=https.request;
  try{
    let n=0,destroyed=0;
    https.request=(url,options,respond)=>{
      n++;assert.equal(url,'https://example.invalid/');assert.equal(options.agent,false);assert.notEqual(options.rejectUnauthorized,false);
      const req=new EventEmitter();req.destroy=()=>{destroyed++};req.end=()=>{const res=new EventEmitter();res.statusCode=200;res.destroy=()=>{};respond(res);setImmediate(()=>{res.emit('data',Buffer.from('x'.repeat(10)));res.emit('end');});};return req;
    };
    await assert.rejects(()=>requestJson('https://example.invalid/',{synthetic:true},{timeoutMs:100,maxBytes:8}),/response_too_large/);assert.equal(n,1);assert.equal(destroyed,1);
    https.request=()=>{n++;const req=new EventEmitter();req.destroy=()=>{destroyed++};req.end=()=>{};return req;};
    await assert.rejects(()=>requestJson('https://example.invalid/',{}, {timeoutMs:5}),/transport_timeout/);assert.equal(n,2);assert.equal(destroyed,2);
  }finally{https.request=original;}
});
