const {test}=require('node:test'),assert=require('node:assert/strict'),{createHmac,randomUUID}=require('node:crypto');
const {createWorker,validClaim,parseEvent,providerError,requestJson,ASR_TIMEOUT_MS,MAX_RESULT_BYTES}=require('../index.js');
const secret='synthetic-worker-secret-for-unit-tests-only';
const env={ASR_WORKER_SECRET:secret,POLZA_API_KEY:'synthetic-polza-key',CALLBACK_URL:'https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker'};
const payload=()=>{const p={id:randomUUID(),attempt:randomUUID()};return {...p,token:createHmac('sha256',secret).update('asr-worker:v1:'+p.id+':'+p.attempt).digest('base64url')}};
const claim=()=>({sourceUrl:'https://cuhplpukqhdfutcymtmv.supabase.co/storage/v1/object/sign/transcription-uploads/test/synthetic.m4a?token=synthetic',model:'ai-sage/gigaam-v3-diarize',durationSeconds:154.6,timeoutSeconds:1080});
const raw={text:'[S1] Учебный первый голос. [S2] Учебный второй голос.',duration:154.6,segments:[{start:0,end:3,text:'Учебный первый голос.'},{start:121,end:125,text:'Учебный второй голос.'}]};
const tick=()=>({messages:[{event_metadata:{event_type:'yandex.cloud.events.serverless.triggers.TimerMessage'},details:{payload:JSON.stringify({kind:'recording-asr-tick-v1',token:createHmac('sha256',secret).update('asr-worker:tick:v1').digest('base64url')})}}]});

test('timer wrapper is not authorization; bad proof, multiple messages and wrong event cause zero network',async()=>{
  const bad=tick();bad.messages[0].details.payload=JSON.stringify({kind:'recording-asr-tick-v1',token:'x'.repeat(43)});
  const wrong=tick();wrong.messages[0].event_metadata.event_type='fake';
  const multiple=tick();multiple.messages.push(multiple.messages[0]);
  for(const event of [bad,wrong,multiple]){const f=fixture();assert.equal((await f.handler(event)).code,'forbidden');assert.equal(f.calls.length,0);}
});
test('idle poll has domain separated run proof, one five second request and no source/provider calls',async()=>{
  const calls=[];const handler=createWorker({env,log:()=>{},request:async(u,b,o)=>{calls.push({u,b,o});return {status:200,body:{job:null}};}});
  assert.equal((await handler(tick())).code,'idle');assert.equal(calls.length,1);
  const {b,o}=calls[0];assert.equal(b.action,'claim_next');assert.equal(o.timeoutMs,5000);
  assert.ok(Number.isInteger(b.issuedAt)&&Math.abs(b.issuedAt-Math.floor(Date.now()/1000))<2);
  assert.equal(b.token,createHmac('sha256',secret).update('asr-worker:claim-next:v1:'+b.run+':'+b.issuedAt).digest('base64url'));
  assert.notEqual(b.token,createHmac('sha256',secret).update('asr-worker:claim-next:v1:'+b.run+':'+(b.issuedAt-301)).digest('base64url'));
});
test('uncertain poll never retries or invokes paid ASR; invalid returned job proof cannot invoke ASR',async()=>{
  for(const reply of [null,{status:503},{status:200,body:{}},{status:200,body:{job:{...claim(),...payload(),token:'x'.repeat(43)}}}]){
    let count=0;const handler=createWorker({env,log:()=>{},sleep:async()=>assert.fail('poll retry sleep'),request:async()=>{count++;if(!reply)throw Error('network');return reply;}});
    const r=await handler(tick());assert.ok(['poll_unconfirmed','poll_invalid'].includes(r.code));assert.equal(count,1);
  }
});
test('claimed queue job skips legacy claim, validates source, issues one ASR and exact attempt callback',async()=>{
  for(const badSource of [false,true]){
    const p=payload(),calls=[];const handler=createWorker({env,log:()=>{},request:async(u,b,o)=>{calls.push({u,b,o});if(b.action==='claim_next')return {status:200,body:{job:{...claim(),...p,...(badSource?{sourceUrl:'https://bad.invalid/source'}:{})}}};if(u.includes('polza'))return {status:200,body:raw};return {status:200,body:{status:'completed'}};}});
    assert.equal((await handler(tick())).code,badSource?'claim_invalid':'completed');
    assert.equal(calls.filter(c=>c.b.action==='claim').length,0);assert.equal(calls.filter(c=>c.u.includes('polza')).length,badSource?0:1);
    assert.equal(calls.at(-1).b.id,p.id);assert.equal(calls.at(-1).b.attempt,p.attempt);assert.equal(calls.at(-1).b.token,p.token);
  }
});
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
  assert.equal(validClaim({...claim(),durationSeconds:10800.018866}),true);
  assert.equal(validClaim({...claim(),durationSeconds:10810.8}),true);
  for(const bad of [{...claim(),sourceUrl:'https://attacker.invalid/audio?token=synthetic'},{...claim(),sourceUrl:claim().sourceUrl.replace('/sign/','/public/')},{...claim(),sourceUrl:claim().sourceUrl.replace('https:','http:')},{...claim(),sourceUrl:claim().sourceUrl.replace('?token=synthetic','')},{...claim(),durationSeconds:10810.80001},{...claim(),model:'other'},{...claim(),timeoutSeconds:1200}]){
    assert.equal(validClaim(bad),false);const f=fixture({claim:bad});assert.equal((await f.handler(payload())).code,'claim_invalid');assert.equal(f.calls.filter(x=>x.url.includes('polza')).length,0);assert.equal(f.calls.at(-1).body.code,'whole_asr_claim_invalid');
  }
});
test('known provider failures map exact codes; unknown 5xx/network sends fail without ASR retry',async()=>{
  for(const [providerStatus,code] of [[201,'whole_asr_provider_http_201_unknown'],[202,'whole_asr_provider_http_202_unknown'],[302,'whole_asr_provider_http_302_unknown'],[400,'whole_asr_provider_http_400'],[401,'whole_asr_provider_http_401'],[403,'whole_asr_provider_http_403'],[402,'whole_asr_provider_http_402'],[415,'whole_asr_provider_http_415'],[408,'whole_asr_provider_http_408_unknown'],[429,'whole_asr_provider_http_429'],[503,'whole_asr_provider_http_503_unknown']]){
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
test('native transport preserves non-200 status without parsing or retaining a private error body',async()=>{
  const https=require('node:https'),{EventEmitter}=require('node:events'),original=https.request;
  try{
    for(const status of [201,202,302,400,415,408,503]){
      let destroyed=false,read=false;
      https.request=(_,__,respond)=>{
        const req=new EventEmitter();req.destroy=()=>{};req.end=()=>{
          const res=new EventEmitter();res.statusCode=status;res.destroy=()=>{destroyed=true};
          const originalOn=res.on.bind(res);res.on=(name,fn)=>{if(name==='data')read=true;return originalOn(name,fn)};
          respond(res);setImmediate(()=>{res.emit('data',Buffer.from('private secret URL and invalid JSON'));res.emit('end');});
        };return req;
      };
      assert.deepEqual(await requestJson('https://example.invalid/',{}, {timeoutMs:100}),{status,body:null});
      assert.equal(destroyed,true);assert.equal(read,false);
    }
    for(const status of [-1,0,600,NaN,Infinity,'400',200])assert.equal(providerError(status),'whole_asr_unknown');
  }finally{https.request=original;}
});
