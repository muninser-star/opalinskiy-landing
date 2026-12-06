import assert from 'node:assert/strict';
import {isWholeCandidate,parseDiarizedResult,recognizeWholeRecording,WholeAsrError,wholeAttemptExpired,wholeProcessingEnabled,resumableUnstartedWhole} from '../functions/recording-transcribe/whole-asr.ts';

Deno.test('whole ASR aligns stable labels only to exact sequential segment text',()=>{
  const raw={duration:151,text:'[S0] Привет! [S1] Привет! [S0] До встречи.',segments:[
    {start:0,end:2,text:'Привет!'},{start:20,end:23,text:'Привет!'},{start:140,end:149,text:'До встречи.'},
  ]};
  const result=parseDiarizedResult(raw,151.02);
  assert.deepEqual(result.segments.map(s=>s.speaker),['speaker_0','speaker_1','speaker_0']);
  assert.deepEqual(result.segments.map(s=>[s.start,s.end]),[[0,2],[20,23],[140,149]]);
});
Deno.test('unmatched text never inherits a guessed speaker; later exact match can recover',()=>{
  const result=parseDiarizedResult({duration:12,text:'[S0] Первый. [S1] Второй.',segments:[
    {start:0,end:2,text:'Первый.'},{start:3,end:5,text:'Несопоставленное.'},{start:7,end:10,text:'Второй.'},
  ]},12);
  assert.deepEqual(result.segments.map(s=>s.speaker),['speaker_0',null,'speaker_1']);
});
Deno.test('truncated duration, invalid timing and missing segments cannot become completed results',()=>{
  for(const raw of [null,{duration:10,text:'[S0] Текст',segments:[]},{duration:151,text:'Текст'},
    {duration:151,text:'[S0] Текст',segments:[{start:0,end:0,text:'Текст'}]},
    {duration:151,text:'[S0] Текст',segments:[{start:151.2,end:151.5,text:'Текст'}]}]){
    assert.throws(()=>parseDiarizedResult(raw,151),e=>e instanceof WholeAsrError&&e.code==='whole_asr_invalid');
  }
});
Deno.test('only untouched raw recordings choose whole-file recognition',()=>{
  const base={source_kind:'raw',parts_done:0,part_piece:0,piece_offset_seconds:0,segments:[]};
  assert.equal(isWholeCandidate(base),true);
  for(const patch of [{source_kind:'legacy'},{parts_done:1},{part_piece:1},{piece_offset_seconds:15},{segments:[{}]}])
    assert.equal(isWholeCandidate({...base,...patch}),false);
});
Deno.test('expired whole-file lease requires a terminal unknown outcome rather than another paid POST',()=>{
  const job={error_code:'whole_asr_started',part_lease:'lease',updated_at:new Date(1000).toISOString()};
  assert.equal(wholeAttemptExpired(job,155999),false);
  assert.equal(wholeAttemptExpired(job,156000),true);
  assert.equal(wholeAttemptExpired({...job,part_lease:null},1001),true);
  assert.equal(wholeAttemptExpired({...job,error_code:null},200000),false);
});
Deno.test('signed source URL and verbose diarized model are sent once; a timeout is never silently repeated',async()=>{
  const previous=globalThis.fetch;let calls=0;
  try{
    globalThis.fetch=async(url,init)=>{
      calls++;assert.equal(String(url),'https://polza.ai/api/v1/audio/transcriptions');
      const body=JSON.parse(String(init?.body));
      assert.equal(body.model,'ai-sage/gigaam-v3-diarize');assert.equal(body.response_format,'verbose_json');
      assert.equal(body.file,'https://example.invalid/signed-synthetic-source');
      throw new DOMException('untrusted secret message','TimeoutError');
    };
    await assert.rejects(recognizeWholeRecording('synthetic-key','https://example.invalid/signed-synthetic-source',151,100),
      e=>e instanceof WholeAsrError&&e.code==='whole_asr_unknown');
    assert.equal(calls,1);
  }finally{globalThis.fetch=previous;}
});
Deno.test('known provider rejection differs from ambiguous server failure',async()=>{
  const previous=globalThis.fetch;
  try{
    for(const [status,code]of [[402,'polza_balance'],[429,'polza_busy'],[400,'whole_asr_rejected'],[503,'whole_asr_unknown']]as const){
      globalThis.fetch=async()=>Response.json({error:'not logged'},{status});
      await assert.rejects(recognizeWholeRecording('synthetic-key','https://example.invalid/test',151),
        e=>e instanceof WholeAsrError&&e.code===code);
    }
  }finally{globalThis.fetch=previous;}
});
Deno.test('container duration tolerance keeps actual PCM timing and rejects material truncation',()=>{
  const full={duration:10796.8145,text:'[S0] Начало. [S1] Конец.',segments:[{start:0.08,end:7.97,text:'Начало.'},{start:10791.06,end:10796.82,text:'Конец.'}]};
  const result=parseDiarizedResult(full,10800);
  assert.equal(result.duration,10796.8145);assert.equal(result.segments[0].start,0.08);
  assert.equal(result.segments[1].end,10796.8145);
  assert.throws(()=>parseDiarizedResult({...full,duration:10780},10800),/whole_asr_invalid/);
});
Deno.test('only timer mode enables a new whole-file attempt; paused is the default and cannot silently fall back',()=>{
  for(const mode of [undefined,'','paused','https','active'])assert.equal(wholeProcessingEnabled(mode),false);
  assert.equal(wholeProcessingEnabled('timer'),true);
});
Deno.test('paused continuation is allowed only after activation and without an earlier started attempt or progress',()=>{
  const job={error_code:'whole_asr_paused',asr_attempt:null,provider_id:null,source_kind:'raw',parts_done:0,part_piece:0,piece_offset_seconds:0,segments:[]};
  assert.equal(resumableUnstartedWhole(job,'paused'),false);
  assert.equal(resumableUnstartedWhole(job,'timer'),true);
  for(const patch of [{asr_attempt:'previous-started'},{provider_id:'previous-provider'},{parts_done:1},{segments:[{}]},{error_code:'whole_asr_unknown'}])
    assert.equal(resumableUnstartedWhole({...job,...patch},'timer'),false);
});
