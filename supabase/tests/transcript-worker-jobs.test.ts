import assert from 'node:assert/strict';
import type {SupabaseClient} from 'npm:@supabase/supabase-js@2.58.0';
import {dispatchWholeWorker,handleWorkerAction,validWorkerProof,workerProof} from '../functions/recording-transcribe/worker-jobs.ts';

const id='11111111-1111-4111-8111-111111111111';
const attempt='22222222-2222-4222-8222-222222222222';
const other='33333333-3333-4333-8333-333333333333';
const secret='synthetic-server-worker-secret-1234567890';
const endpoint='https://functions.yandexcloud.net/d4ebthmteouf5hgcq5bl';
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
      then(resolve: (value:unknown)=>unknown,reject:(reason:unknown)=>unknown){return Promise.resolve(execute()).then(resolve,reject);}};
    return query;}} as unknown as SupabaseClient;
  return {row,db,queries:()=>queries};
}
const raw={duration:151,text:'[S0] Первый. [S1] Второй.',segments:[{start:0,end:2,text:'Первый.'},{start:145,end:150,text:'Второй.'}]};

Deno.test('worker proof binds both job and attempt and rejects malformed/foreign authorization',async()=>{
  const token=await workerProof(secret,id,attempt);
  assert.equal(await validWorkerProof(secret,id,attempt,token),true);
  assert.equal(await validWorkerProof(secret,other,attempt,token),false);
  assert.equal(await validWorkerProof(secret,id,other,token),false);
  const f=fixture();
  const denied=await handleWorkerAction(f.db,{action:'claim',id,attempt,token:'invalid'},secret,async()=>null,async()=>{});
  assert.equal(denied.status,403);assert.equal(f.queries(),0);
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
