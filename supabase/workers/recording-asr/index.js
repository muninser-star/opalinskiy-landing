'use strict';
// Dedicated long-lived worker. No database or service_role access.
const https = require('node:https');
const {createHmac,timingSafeEqual,randomUUID} = require('node:crypto');
const CALLBACK = 'https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker';
const PROVIDER = 'https://polza.ai/api/v1/audio/transcriptions';
const SOURCE_PREFIX = '/storage/v1/object/sign/transcription-uploads/';
const MODEL = 'ai-sage/gigaam-v3-diarize';
const ASR_TIMEOUT_MS = 18 * 60 * 1000;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function parseEvent(event) {
  let value = event;
  if(value && Array.isArray(value.messages)){
    if(value.messages.length!==1 || value.messages[0]?.event_metadata?.event_type!=='yandex.cloud.events.serverless.triggers.TimerMessage')return null;
    value=value.messages[0]?.details?.payload;
  }
  if (value && typeof value === 'object' && 'httpMethod' in value) {
    if(value.httpMethod!=='POST' || value.isBase64Encoded) return null;
    value=value.body;
  }
  if(Buffer.isBuffer(value))value=value.toString('utf8');
  if(typeof value==='string'){
    if(Buffer.byteLength(value)>4096)return null;
    try{value=JSON.parse(value);}catch{return null;}
  }
  if(value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).sort().join(',')==='kind,token' && value.kind==='recording-asr-tick-v1' && typeof value.token==='string' && /^[A-Za-z0-9_-]{43}$/.test(value.token))return {kind:value.kind,token:value.token};
  if(!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).sort().join(',')!=='attempt,id,token' ||
    typeof value.id!=='string' || typeof value.attempt!=='string' || !UUID.test(value.id) || !UUID.test(value.attempt) ||
    typeof value.token!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token))return null;
  return {id:value.id,attempt:value.attempt,token:value.token};
}
function validToken(payload,secret){
  if(!payload || typeof secret!=='string' || secret.length<32)return false;
  const expected=createHmac('sha256',secret).update(payload.kind==='recording-asr-tick-v1'?'asr-worker:tick:v1':'asr-worker:v1:'+payload.id+':'+payload.attempt).digest('base64url');
  const a=Buffer.from(expected),b=Buffer.from(payload.token);return a.length===b.length&&timingSafeEqual(a,b);
}
function validClaim(body){
  if(!body || body.model!==MODEL || typeof body.sourceUrl!=='string' || body.timeoutSeconds!==1080 ||
    // Container timestamp/padding tolerance only; Edge validates upload and actual ASR duration.
    !Number.isFinite(body.durationSeconds)||body.durationSeconds<=0||body.durationSeconds>10810.8)return false;
  try{
    const u=new URL(body.sourceUrl);
    return u.protocol==='https:' && u.hostname==='cuhplpukqhdfutcymtmv.supabase.co' && !u.port && !u.username && !u.password &&
      !u.hash && u.pathname.startsWith(SOURCE_PREFIX) && u.pathname.length>SOURCE_PREFIX.length && !!u.searchParams.get('token');
  }catch{return false;}
}
function providerError(status){
  if(!Number.isInteger(status)||status<100||status>599||status===200)return 'whole_asr_unknown';
  const knownRejection=status>=400&&status<=499&&status!==408;
  return 'whole_asr_provider_http_'+status+(knownRejection?'':'_unknown');
}
// Native HTTP/1.1: no implicit five-minute fetch/undici headers timeout and no retry.
function requestJson(url,payload,{timeoutMs,maxBytes=MAX_RESULT_BYTES,headers={}}={}){
  return new Promise((resolve,reject)=>{
    const body=JSON.stringify(payload);let settled=false,req,timer;
    const finish=(error,result)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(new Error(error)):resolve(result);};
    try{
      req=https.request(url,{method:'POST',agent:false,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),...headers}},res=>{
        const status=res.statusCode||0;
        // Error bodies may contain private provider details. Do not retain or log them.
        // Preserve every non-200 status even with an empty/non-JSON body; no raw error body is read.
        if(status!==200){res.destroy();finish(null,{status,body:null});return;}
        let bytes=0;const chunks=[];
        res.on('data',chunk=>{bytes+=chunk.length;if(bytes>maxBytes){res.destroy();req.destroy();finish('response_too_large');}else chunks.push(chunk);});
        res.on('error',()=>finish('transport_error'));
        res.on('aborted',()=>finish('transport_error'));
        res.on('end',()=>{try{finish(null,{status,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});}catch{finish('invalid_json');}});
      });
      req.on('error',()=>finish('transport_error'));
      timer=setTimeout(()=>{req.destroy();finish('transport_timeout');},timeoutMs);
      req.end(body);
    }catch{if(req)req.destroy();finish('transport_error');}
  });
}
function createWorker({env=process.env,request=requestJson,sleep=ms=>new Promise(r=>setTimeout(r,ms)),log=code=>console.warn(code)}={}){
  return async function handler(event){
    const started=Date.now();
    const http=!!(event&&typeof event==='object'&&'httpMethod' in event);
    const response=(status,code,extra={})=>http?{statusCode:status,headers:{'Content-Type':'application/json'},body:JSON.stringify({code,...extra})}:{code,...extra};
    let payload=parseEvent(event);
    if(!validToken(payload,env.ASR_WORKER_SECRET))return response(403,'forbidden');
    if(env.CALLBACK_URL!==CALLBACK || typeof env.POLZA_API_KEY!=='string'||!env.POLZA_API_KEY)return response(503,'worker_config');
    let queuedClaim=null;
    if(payload.kind==='recording-asr-tick-v1'){
      const run=randomUUID(),issuedAt=Math.floor(Date.now()/1000),token=createHmac('sha256',env.ASR_WORKER_SECRET).update('asr-worker:claim-next:v1:'+run+':'+issuedAt).digest('base64url');
      // Exactly one bounded poll: an uncertain response may already have claimed a job.
      try{
        const next=await request(CALLBACK,{action:'claim_next',run,issuedAt,token},{timeoutMs:5000,maxBytes:65536});
        if(next.status!==200){log('worker_poll_unconfirmed');return response(200,'poll_unconfirmed');}
        if(next.body?.job===null)return response(200,'idle',{durationMs:Date.now()-started});
        const job=next.body?.job,proof=parseEvent(job&&{id:job.id,attempt:job.attempt,token:job.token});
        if(!validToken(proof,env.ASR_WORKER_SECRET)){log('worker_poll_invalid');return response(200,'poll_invalid');}
        payload=proof;queuedClaim={status:200,body:job};
      }catch{log('worker_poll_unconfirmed');return response(200,'poll_unconfirmed');}
    }
    const callback=async(action,extra={})=>{
      for(let attempt=0;attempt<3;attempt++){
        try{
          const r=await request(CALLBACK,{action,...payload,...extra},{timeoutMs:15000,maxBytes:65536});
          if(r.status<500&&r.status!==429)return r;
        }catch{}
        if(attempt<2)await sleep(2000);
      }
      return null;
    };
    try{
      const claim=queuedClaim||await callback('claim');
      if(claim?.status===409)return response(200,'ignored');
      if(claim?.status!==200){log('worker_claim_unconfirmed');return response(200,'claim_unconfirmed');}
      if(!validClaim(claim.body)){
        await callback('fail',{code:'whole_asr_claim_invalid'});log('worker_claim_invalid');return response(200,'claim_invalid');
      }
      // Acceptance builds insert a static delay here; production has no delay hook.
      let raw,code;
      try{
        const r=await request(PROVIDER,{model:MODEL,file:claim.body.sourceUrl,language:'ru',response_format:'verbose_json'},
          {timeoutMs:ASR_TIMEOUT_MS,maxBytes:MAX_RESULT_BYTES,headers:{Authorization:'Bearer '+env.POLZA_API_KEY}});
        if(r.status!==200)code=providerError(r.status);
        else if(!r.body||typeof r.body!=='object'||Array.isArray(r.body)||Buffer.byteLength(JSON.stringify(r.body))>MAX_RESULT_BYTES)code='whole_asr_unknown';
        else raw=r.body;
      }catch{code='whole_asr_unknown';}
      if(code){
        await callback('fail',{code});log(code);return response(200,code);
      }
      const result=await callback('complete',{result:raw});
      if(result?.status===200)return response(200,result.body?.status==='failed'?'result_rejected':'completed');
      if(result?.status===409)return response(200,'ignored');
      // Callback can be retried, ASR can never be repeated. Edge deadline terminates unknown.
      log('worker_callback_unconfirmed');return response(200,'callback_unconfirmed');
    }catch{
      // No exception messages, input, URLs or provider bodies are emitted.
      log('worker_internal');return response(200,'worker_internal');
    }
  };
}
module.exports={handler:createWorker(),createWorker,parseEvent,validToken,validClaim,providerError,requestJson,ASR_TIMEOUT_MS,MAX_RESULT_BYTES};
