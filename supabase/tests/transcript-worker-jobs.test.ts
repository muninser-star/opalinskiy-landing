import assert from 'node:assert/strict';
import type {SupabaseClient} from 'npm:@supabase/supabase-js@2.58.0';
import {advanceWorkerLifecycle,claimNextProof,dispatchWholeWorker,enqueueWholeWorker,handleClaimNext,handleWorkerAction,safeWorkerFailureCode,validClaimNextProof,validWorkerProof,workerProof,workerSnapshotFields} from '../functions/recording-transcribe/worker-jobs.ts';

const id='11111111-1111-4111-8111-111111111111';
const attempt='22222222-2222-4222-8222-222222222222';
const other='33333333-3333-4333-8333-333333333333';
const secret='synthetic-server-worker-secret-1234567890';
const endpoint='https://functions.yandexcloud.net/d4ebthmteouf5hgcq5bl';
Deno.test('worker diagnostic codes preserve exact bounded HTTP status without claiming ambiguous outcomes are unpaid',()=>{
 for(const code of ['whole_asr_claim_invalid','whole_asr_provider_http_400','whole_asr_provider_http_415','whole_asr_provider_http_202_unknown','whole_asr_provider_http_302_unknown','whole_asr_provider_http_408_unknown','whole_asr_provider_http_503_unknown'])assert.equal(safeWorkerFailureCode(code),code);
 for(const value of ['whole_asr_provider_http_408','whole_asr_provider_http_503','whole_asr_provider_http_600_unknown','whole_asr_provider_http_400_unknown','whole_asr_provider_http_400 secret-url','https://secret.invalid',{},null])assert.equal(safeWorkerFailureCode(value),'whole_asr_unknown');
});
function fixture(){
  const row:Record<string,unknown>={id,state:'processing',error_code:'whole_worker_dispatched',asr_attempt:attempt,
    part_lease:attempt,retry_at:new Date(Date.now()+22*60_000).toISOString(),duration_seconds:151,
    audio_path:'recordings/synthetic.m4a',audio_removed:false,part_count:1,source_kind:'raw',
    parts_done:0,part_piece:0,piece_offset_seconds:0,segments:[]};
  let queries=0;
  const db={from(){queries++;const filters:[string,unknown][]=[];let patch:Record<string,unknown>|null=null;
    const execute=()=>{if(!filters.every(([key,value])=>row[key]===value))return{data:null,error:null};
      if(patch)Object.assign(row,patch);return{data:structuredClone(row),error:null};};
    const query={select(){return query;},update(value:Record<string,unknown>){patch=value;return query;},
      eq(key:string,value:unknown){filters.push([key,value]);return query;},maybeSingle:async()=>execute(),
      is(key:string,value:unknown){filters.push([key,value]);return query;},
      then(resolve: (value:unknown)=>unknown,reject:(reason:unknown)=>unknown){return Promise.resolve(execute()).then(resolve,reject);}};
    return query;}} as unknown as SupabaseClient;
  return {row,db,queries:()=>queries};
}
const raw={duration:151,text:'[S0] Первый. [S1] Второй.',segments:[{start:0,end:2,text:'Первый.'},{start:145,end:150,text:'Второй.'}]};

Deno.test('authenticated diagnostic callbacks retain the source and reject arbitrary provider strings',async()=>{
 const token=await workerProof(secret,id,attempt);
 for(const code of ['whole_asr_claim_invalid','whole_asr_provider_http_400','whole_asr_provider_http_415','whole_asr_provider_http_202_unknown','whole_asr_provider_http_408_unknown','whole_asr_provider_http_503_unknown','secret provider body']){
  const f=fixture();f.row.error_code='whole_worker_started';
  const r=await handleWorkerAction(f.db,{action:'fail',id,attempt,token,code},secret,async()=>{throw new Error('no source access');},async()=>{throw new Error('no source deletion');});
  assert.equal(r.status,200);assert.equal(f.row.state,'failed');assert.equal(f.row.audio_removed,false);
  assert.equal(f.row.error_code,safeWorkerFailureCode(code));assert.equal(f.row.part_lease,null);
 }
});

Deno.test('worker proof binds both job and attempt and rejects malformed/foreign authorization',async()=>{
  const token=await workerProof(secret,id,attempt);
  assert.equal(await validWorkerProof(secret,id,attempt,token),true);
  assert.equal(await validWorkerProof(secret,other,attempt,token),false);
  assert.equal(await validWorkerProof(secret,id,other,token),false);
  const f=fixture();
  const denied=await handleWorkerAction(f.db,{action:'claim',id,attempt,token:'invalid'},secret,async()=>null,async()=>{});
  assert.equal(denied.status,403);assert.equal(f.queries(),0);
});
Deno.test('actual worker snapshot and lifecycle preserve future queue deadline and expire only unchanged queue',async()=>{
  const f=fixture();f.row.error_code='whole_worker_queued';
  const future=structuredClone(f.row);
  const fields=workerSnapshotFields(future as never);
  assert.equal(fields.processingMode,'whole_queue');assert.equal(fields.processingDeadline,f.row.retry_at);
  await advanceWorkerLifecycle(f.db,future as never);assert.equal(f.queries(),0);
  f.row.retry_at=new Date(1).toISOString();
  const expired=await advanceWorkerLifecycle(f.db,structuredClone(f.row)as never);
  assert.equal(expired.error_code,'whole_asr_queue_expired');assert.equal(expired.state,'failed');
  assert.equal(expired.part_lease,null);
});
Deno.test('stale queue expiry cannot overwrite an RPC claim; stale running expiry cannot overwrite completion',async()=>{
  const f=fixture();f.row.error_code='whole_worker_queued';f.row.retry_at=new Date(1).toISOString();
  const oldQueue=structuredClone(f.row);
  f.row.error_code='whole_worker_started';f.row.retry_at=new Date(Date.now()+22*60_000).toISOString();
  const fresh=await advanceWorkerLifecycle(f.db,oldQueue as never);
  assert.equal(fresh.error_code,'whole_worker_started');assert.equal(f.row.state,'processing');
  f.row.retry_at=new Date(1).toISOString();const oldStarted=structuredClone(f.row);
  f.row.state='completed';f.row.error_code=null;f.row.part_lease=null;
  const completed=await advanceWorkerLifecycle(f.db,oldStarted as never);
  assert.equal(completed.state,'completed');assert.equal(f.row.error_code,null);
});
Deno.test('claim_next proof expires independently of the seven-day run ledger',async()=>{
  const issuedAt=Math.floor(Date.now()/1000),token=await claimNextProof(secret,other,issuedAt);
  const body={run:other,issuedAt,token};
  assert.equal(await validClaimNextProof(secret,body,issuedAt*1000),true);
  assert.equal(await validClaimNextProof(secret,body,(issuedAt+301)*1000),false);
  assert.equal(await validClaimNextProof(secret,body,(issuedAt+7*86400)*1000),false);
  assert.equal(await validClaimNextProof(secret,{...body,issuedAt:issuedAt+1},issuedAt*1000),false);
});
Deno.test('paused claim_next cannot touch RPC or source; active claim signs only a successfully claimed job',async()=>{
  const issuedAt=Math.floor(Date.now()/1000),token=await claimNextProof(secret,other,issuedAt);
  const body={run:other,issuedAt,token};let rpcCalls=0,sourceCalls=0,hasClaimed=false;
  const f=fixture();
  const db={rpc:async()=>{rpcCalls++;hasClaimed=true;return{data:[f.row],error:null};}}as unknown as SupabaseClient;
  const source=async()=>{assert.equal(hasClaimed,true);sourceCalls++;return'https://example.invalid/signed';};
  assert.deepEqual(await(await handleClaimNext(db,body,secret,'paused',source)).json(),{job:null});
  assert.equal(rpcCalls,0);assert.equal(sourceCalls,0);
  const result=await handleClaimNext(db,body,secret,'timer',source);
  assert.equal(result.status,200);assert.equal((await result.json()).job.id,id);
  assert.equal(rpcCalls,1);assert.equal(sourceCalls,1);
});
Deno.test('enqueue stores a ten-minute unstarted queue without any network dispatch',async()=>{
  const f=fixture();f.row.error_code=null;let called=false;const original=globalThis.fetch;
  globalThis.fetch=async()=>{called=true;throw new Error('must not dispatch');};
  try{
    await enqueueWholeWorker(f.db,f.row as never);
    assert.equal(f.row.error_code,'whole_worker_queued');assert.equal(f.row.asr_attempt,attempt);
    assert.ok(Date.parse(String(f.row.retry_at))-Date.now()<=600000);assert.equal(called,false);
  }finally{globalThis.fetch=original;}
});
Deno.test('only one authenticated claim receives the source; repeated completion is idempotent',async()=>{
  const f=fixture();const token=await workerProof(secret,id,attempt);let signed=0,removed=0;
  const sign=async()=>{signed++;return'https://example.invalid/signed-synthetic';};
  const remove=async()=>{removed++;};
  const claim=await handleWorkerAction(f.db,{action:'claim',id,attempt,token},secret,sign,remove);
  assert.equal(claim.status,200);assert.equal((await claim.json()).timeoutSeconds,1080);
  const duplicate=await handleWorkerAction(f.db,{action:'claim',id,attempt,token},secret,sign,remove);
  assert.equal(duplicate.status,409);assert.equal(signed,1);
  const result=await handleWorkerAction(f.db,{action:'complete',id,attempt,token,result:raw},secret,sign,remove);
  assert.equal(result.status,200);assert.equal(f.row.state,'completed');assert.equal(f.row.part_lease,null);
  assert.equal(f.row.asr_attempt,attempt);assert.equal(removed,1);
  const saved=JSON.stringify(f.row.segments);
  const repeated=await handleWorkerAction(f.db,{action:'complete',id,attempt,token,result:{malformed:true}},secret,sign,remove);
  assert.equal(repeated.status,200);assert.equal(JSON.stringify(f.row.segments),saved);assert.equal(removed,1);
});
Deno.test('late or stale callbacks cannot replace terminal or newer attempts',async()=>{
  const f=fixture();const token=await workerProof(secret,id,attempt);
  f.row.state='failed';f.row.error_code='whole_asr_unknown';
  assert.equal((await handleWorkerAction(f.db,{action:'complete',id,attempt,token,result:raw},secret,async()=>null,async()=>{})).status,409);
  f.row.state='processing';f.row.asr_attempt=other;
  assert.equal((await handleWorkerAction(f.db,{action:'complete',id,attempt,token,result:raw},secret,async()=>null,async()=>{})).status,403);
  assert.deepEqual(f.row.segments,[]);
});
Deno.test('unknown dispatch acceptance is terminal, but does not overwrite a worker that already claimed',async()=>{
  const original=globalThis.fetch;
  try{
    const f=fixture();globalThis.fetch=async()=>{throw new TypeError('lost response');};
    await dispatchWholeWorker(f.db,f.row as never,endpoint,secret);
    assert.equal(f.row.state,'failed');assert.equal(f.row.error_code,'whole_asr_unknown');
    const live=fixture();
    globalThis.fetch=async()=>{live.row.error_code='whole_worker_started';throw new TypeError('lost accepted response');};
    await dispatchWholeWorker(live.db,live.row as never,endpoint,secret);
    assert.equal(live.row.state,'processing');assert.equal(live.row.error_code,'whole_worker_started');
  }finally{globalThis.fetch=original;}
});
Deno.test('dispatch accepts only the configured own HTTPS function and never the unavailable async Preview query',async()=>{
  const f=fixture();
  for(const url of [endpoint+'?integration=async',endpoint+'#fragment',endpoint.replace('https:','http:'),
    'https://functions.yandexcloud.net/another-function','https://example.invalid/d4ebthmteouf5hgcq5bl']){
    await assert.rejects(dispatchWholeWorker(f.db,f.row as never,url,secret),/worker_configuration/);
  }
  assert.equal(f.queries(),0);
});
