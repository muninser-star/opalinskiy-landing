import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.58.0';
import { isWholeCandidate, parseDiarizedResult } from './whole-asr.ts';
import { providerHttpClient } from './provider-model.ts';

export type WorkerJob = {
  id:string;state:string;error_code:string|null;asr_attempt:string|null;part_lease:string|null;
  retry_at:string|null;duration_seconds:number|null;audio_path:string;audio_removed:boolean;part_count:number|null;
  source_kind:'raw'|'legacy';parts_done:number;part_piece:number;piece_offset_seconds:number;segments:unknown[];
};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isWorkerPending=(code:string|null)=>code==='whole_worker_dispatched'||code==='whole_worker_started';
export const isWorkerQueued=(code:string|null)=>code==='whole_worker_queued';
export function workerSnapshotFields(job:{error_code:string|null;retry_at:string|null}){
  return {processingMode:isWorkerQueued(job.error_code)?'whole_queue':isWorkerPending(job.error_code)?'whole_worker':
    job.error_code==='whole_asr_started'?'whole_edge':'legacy_chunks',
    ...(isWorkerPending(job.error_code)||isWorkerQueued(job.error_code)?{processingDeadline:job.retry_at}:{}),
  };
}
export async function advanceWorkerLifecycle(db:SupabaseClient,job:WorkerJob,now=Date.now()):Promise<WorkerJob>{
  if(!(isWorkerPending(job.error_code)||isWorkerQueued(job.error_code))||job.retry_at&&Date.parse(job.retry_at)>now)return job;
  let query=db.from('transcription_jobs').update({state:'failed',
    error_code:isWorkerQueued(job.error_code)?'whole_asr_queue_expired':'whole_asr_unknown',
    part_lease:null,retry_at:null,updated_at:new Date(now).toISOString(),
  }).eq('id',job.id).eq('state',job.state).eq('error_code',job.error_code!);
  query=job.asr_attempt===null?query.is('asr_attempt',null):query.eq('asr_attempt',job.asr_attempt);
  query=job.part_lease===null?query.is('part_lease',null):query.eq('part_lease',job.part_lease);
  query=job.retry_at===null?query.is('retry_at',null):query.eq('retry_at',job.retry_at);
  const {data,error}=await query.select('*').maybeSingle();
  if(error)throw error;
  if(data)return data as WorkerJob;
  const fresh=await db.from('transcription_jobs').select('*').eq('id',job.id).maybeSingle();
  if(fresh.error)throw fresh.error;
  return fresh.data as WorkerJob??job;
}
const bytes=(text:string)=>new TextEncoder().encode(text);
const b64=(buffer:ArrayBuffer)=>btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
async function signingKey(secret:string){
  return await crypto.subtle.importKey('raw',bytes(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}
export async function workerProof(secret:string,id:string,attempt:string){
  return b64(await crypto.subtle.sign('HMAC',await signingKey(secret),bytes('asr-worker:v1:'+id+':'+attempt)));
}
export async function validWorkerProof(secret:string,id:unknown,attempt:unknown,token:unknown){
  if(secret.length<32||typeof id!=='string'||!uuid.test(id)||typeof attempt!=='string'||!uuid.test(attempt)||
    typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token))return false;
  try{
    const signature=Uint8Array.from(atob(token.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
    return await crypto.subtle.verify('HMAC',await signingKey(secret),signature,bytes('asr-worker:v1:'+id+':'+attempt));
  }catch{return false;}
}
const reply=(body:object,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
const failure=(code:string,status:number)=>reply({code},status);

export function safeWorkerFailureCode(value:unknown){
  const allowed=['whole_asr_unknown','whole_asr_claim_invalid','polza_balance','polza_busy','polza_key_rejected','whole_asr_rejected'];
  if(typeof value!=='string')return 'whole_asr_unknown';
  if(allowed.includes(value))return value;
  const match=/^whole_asr_provider_http_([1-5]\d{2})(_unknown)?$/.exec(value);
  if(!match)return 'whole_asr_unknown';
  const status=Number(match[1]),known=status>=400&&status<500&&status!==408;
  return known?!match[2]?value:'whole_asr_unknown':match[2]?value:'whole_asr_unknown';
}

export async function claimNextProof(secret:string,run:string,issuedAt:number){
  return b64(await crypto.subtle.sign('HMAC',await signingKey(secret),bytes('asr-worker:claim-next:v1:'+run+':'+issuedAt)));
}
export async function validClaimNextProof(secret:string,body:Record<string,unknown>,now=Date.now()){
  const {run,issuedAt,token}=body;
  if(secret.length<32||typeof run!=='string'||!uuid.test(run)||!Number.isSafeInteger(issuedAt)||
    Math.abs(now/1000-Number(issuedAt))>300||typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token))return false;
  try{
    const signature=Uint8Array.from(atob(token.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
    return await crypto.subtle.verify('HMAC',await signingKey(secret),signature,
      bytes('asr-worker:claim-next:v1:'+run+':'+issuedAt));
  }catch{return false;}
}
export async function enqueueWholeWorker(db:SupabaseClient,job:WorkerJob){
  const {error}=await db.from('transcription_jobs').update({asr_attempt:job.part_lease,
    error_code:'whole_worker_queued',retry_at:new Date(Date.now()+10*60_000).toISOString(),
    updated_at:new Date().toISOString(),
  }).eq('id',job.id).eq('state',job.state).eq('part_lease',job.part_lease!);
  if(error)throw error;
}
export async function handleClaimNext(db:SupabaseClient,body:Record<string,unknown>,secret:string,mode:string|undefined,
  sourceUrl:(path:string)=>Promise<string|null>){
  if(!await validClaimNextProof(secret,body))return failure('forbidden',403);
  if(mode!=='timer')return reply({job:null});
  const {data,error}=await db.rpc('claim_next_transcription_worker',{p_run:body.run});
  if(error)throw error;
  const job=(Array.isArray(data)?data[0]:null)as WorkerJob|undefined;
  if(!job)return reply({job:null});
  const signed=await sourceUrl(job.audio_path);
  if(!signed){
    const {error:failed}=await db.from('transcription_jobs').update({state:'failed',error_code:'storage_signing',part_lease:null,retry_at:null,updated_at:new Date().toISOString()})
      .eq('id',job.id).eq('state','processing').eq('asr_attempt',job.asr_attempt!)
      .eq('error_code','whole_worker_started');
    if(failed)throw failed;
    return failure('storage_signing',502);
  }
  return reply({job:{id:job.id,attempt:job.asr_attempt,token:await workerProof(secret,job.id,job.asr_attempt!),
    sourceUrl:signed,model:'ai-sage/gigaam-v3-diarize',durationSeconds:job.duration_seconds,timeoutSeconds:1080}});
}

export async function dispatchWholeWorker(db:SupabaseClient,job:WorkerJob,url:string,secret:string){
  const parsed=new URL(url);
  if(parsed.protocol!=='https:'||parsed.hostname!=='functions.yandexcloud.net'||parsed.username||parsed.password||
    parsed.pathname!=='/d4ebthmteouf5hgcq5bl'||parsed.search||parsed.hash||secret.length<32)throw new Error('worker_configuration');
  const attempt=job.part_lease!;
  const deadline=new Date(Date.now()+22*60_000).toISOString();
  const {data:marked,error}=await db.from('transcription_jobs').update({
    asr_attempt:attempt,error_code:'whole_worker_dispatched',retry_at:deadline,updated_at:new Date().toISOString(),
  }).eq('id',job.id).eq('state',job.state).eq('part_lease',attempt).select('id').maybeSingle();
  if(error)throw error;
  if(!marked)return;
  let accepted=false;
  try{
    const response=await fetch(url,{method:'POST',client:providerHttpClient,
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:job.id,attempt,token:await workerProof(secret,job.id,attempt)}),
      redirect:'error',signal:AbortSignal.timeout(15_000)});
    accepted=response.ok;
    await response.body?.cancel().catch(()=>{});
  }catch{/* Unknown acceptance is never an instruction to dispatch again. */}
  if(!accepted){
    // A worker might already have claimed it despite a lost invocation response.
    const {error:failed}=await db.from('transcription_jobs').update({
      state:'failed',error_code:'whole_asr_unknown',retry_at:null,part_lease:null,updated_at:new Date().toISOString(),
    }).eq('id',job.id).eq('asr_attempt',attempt).eq('state','processing').eq('error_code','whole_worker_dispatched');
    if(failed)throw failed;
  }
}

export async function handleWorkerAction(db:SupabaseClient,body:Record<string,unknown>,secret:string,
  sourceUrl:(path:string)=>Promise<string|null>,removeAudio:(job:WorkerJob)=>Promise<unknown>){
  const {id,attempt,token,action}=body;
  if(!await validWorkerProof(secret,id,attempt,token))return failure('forbidden',403);
  if(!['claim','complete','fail'].includes(String(action)))return failure('invalid_request',400);
  const {data,error}=await db.from('transcription_jobs').select('*').eq('id',id).maybeSingle();
  if(error)throw error;
  const job=data as WorkerJob|null;
  if(!job||job.asr_attempt!==attempt)return failure('forbidden',403);
  if(job.state==='completed')return action==='claim'?failure('already_claimed',409):reply({status:'already_completed'});
  if(job.state==='failed')return action==='fail'?reply({status:'already_failed'}):failure('attempt_closed',409);
  if(job.state!=='processing'||job.part_lease!==attempt||!isWorkerPending(job.error_code)||
    !job.retry_at||Date.parse(job.retry_at)<=Date.now())return failure('attempt_closed',409);
  if(action==='claim'){
    if(job.error_code!=='whole_worker_dispatched'||!isWholeCandidate(job)||job.audio_removed||!job.duration_seconds)
      return failure('already_claimed',409);
    const signed=await sourceUrl(job.audio_path);
    if(!signed)return failure('storage_signing',502);
    const {data:claimed,error:claimError}=await db.from('transcription_jobs').update({
      error_code:'whole_worker_started',updated_at:new Date().toISOString(),
    }).eq('id',id).eq('asr_attempt',attempt).eq('state','processing').eq('part_lease',attempt)
      .eq('error_code','whole_worker_dispatched').select('id').maybeSingle();
    if(claimError)throw claimError;
    if(!claimed)return failure('already_claimed',409);
    return reply({sourceUrl:signed,model:'ai-sage/gigaam-v3-diarize',durationSeconds:job.duration_seconds,timeoutSeconds:1080});
  }
  if(job.error_code!=='whole_worker_started')return failure('attempt_not_started',409);
  let patch:Record<string,unknown>;
  if(action==='complete'){
    try{
      const result=parseDiarizedResult(body.result,job.duration_seconds!);
      patch={state:'completed',segments:result.segments,parts_done:job.part_count,
        provider_result_duration:result.duration,provider_result_saved:true,error_code:null,retry_count:0};
    }catch{patch={state:'failed',error_code:'whole_asr_invalid'};}
  }else{
    patch={state:'failed',error_code:safeWorkerFailureCode(body.code)};
  }
  const {data:saved,error:saveError}=await db.from('transcription_jobs').update({...patch,
    part_lease:null,retry_at:null,updated_at:new Date().toISOString(),
  }).eq('id',id).eq('asr_attempt',attempt).eq('state','processing').eq('part_lease',attempt)
    .eq('error_code','whole_worker_started').select('*').maybeSingle();
  if(saveError)throw saveError;
  if(!saved)return failure('attempt_closed',409);
  if(saved.state==='completed')await removeAudio(saved as WorkerJob);
  return reply({status:saved.state});
}
