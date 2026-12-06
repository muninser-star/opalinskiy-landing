import { appendAudioWindow, recognizeAudioWindow, GeminiError } from '../functions/recording-transcribe/gemini.ts';
import { generateJson } from '../functions/recording-transcribe/summary-model.ts';
import { providerHttpClient, resumableRawSubmission, shouldReduceAudioWindow } from '../functions/recording-transcribe/provider-model.ts';

function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(JSON.stringify({actual,expected}));
}
const window = {start: 0,boundary: 0,end: 10};
Deno.test('an identical utterance split at a window boundary is merged without deleting deliberate repetitions',()=>{
  const prior=[{speaker:'speaker_1',start:118,end:120,text:'Я пришлю приглашение сегодня.'}];
  const current=[{speaker:'speaker_1',start:120,end:120.75,text:'Я пришлю приглашение сегодня.'}];
  equal(appendAudioWindow(prior,current,120),[{speaker:'speaker_1',start:118,end:120.75,text:'Я пришлю приглашение сегодня.'}]);
  equal(prior[0].end,120);
  equal(appendAudioWindow(prior,[{...current[0],start:123,end:125}],120).length,2);
  equal(appendAudioWindow(prior,[{...current[0],speaker:'speaker_2'}],120).length,2);
});
Deno.test('manual recovery only accepts untouched raw fallback failures, never async legacy or saved progress',()=>{
  const raw={source_kind:'raw',part_count:10,provider_id:null,parts_done:0,part_piece:0,piece_offset_seconds:0,segments:[],error_code:'submission_unknown'};
  equal(resumableRawSubmission(raw),true);
  for(const patch of [{source_kind:'legacy'},{part_count:null},{provider_id:'gen_accepted'},{parts_done:1},{part_piece:1},{piece_offset_seconds:15},{segments:[{}]},{error_code:'other'}]) equal(resumableRawSubmission({...raw,...patch}),false);
});
Deno.test('provider outage keeps window size; only incomplete output or timeout reduces it',()=>{
  equal(shouldReduceAudioWindow(120,'chunk_interrupted','http_503'),false);
  equal(shouldReduceAudioWindow(120,'chunk_interrupted','TypeError'),false);
  equal(shouldReduceAudioWindow(120,'chunk_incomplete','MAX_TOKENS'),true);
  equal(shouldReduceAudioWindow(120,'chunk_interrupted','TimeoutError'),true);
  equal(shouldReduceAudioWindow(15,'chunk_interrupted','TimeoutError'),false);
});
Deno.test('audio uses an available model and preserves speaker/time/text', async () => {
  const original=globalThis.fetch;
  globalThis.fetch=async (url, init)=>{
    equal(String(url),'https://polza.ai/api/v1beta/models/google/gemini-2.5-flash-lite:generateContent');
    equal((init as RequestInit & {client?: Deno.HttpClient})?.client === providerHttpClient,true);
    const body=JSON.parse(String(init?.body));
    equal(body.contents[0].parts[1].inlineData.mimeType,'audio/wav');
    return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({segments:[{speaker:'speaker_1',start:1,end:3,text:'Согласуем план.'}]})}]}}]});
  };
  try {equal(await recognizeAudioWindow('synthetic-key',new Uint8Array([0]),window,[],false,1000,'audio/wav'),[{speaker:'speaker_1',start:1,end:3,text:'Согласуем план.'}]);} finally {globalThis.fetch=original;}
});
Deno.test('summary and questions share the supported model endpoint', async()=>{
  const original=globalThis.fetch;
  globalThis.fetch=async (url,init)=>{
    equal(String(url),'https://polza.ai/api/v1beta/models/google/gemini-2.5-flash-lite:generateContent');
    equal((init as RequestInit & {client?: Deno.HttpClient})?.client === providerHttpClient,true);
    return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"answer":"Тест"}'}]}}]});
  };
  try {equal(await generateJson('synthetic-key','test',{}, {type:'OBJECT',properties:{answer:{type:'STRING'}},required:['answer']}),{answer:'Тест'});} finally {globalThis.fetch=original;}
});
Deno.test('provider HTTP status is preserved without logging response content',async()=>{
  const original=globalThis.fetch;
  globalThis.fetch=async()=>Response.json({error:{message:'untrusted private body'}},{status:503});
  try {await recognizeAudioWindow('synthetic-key',new Uint8Array([0]),window,[],false);throw new Error('expected rejection');}
  catch(e){if(!(e instanceof GeminiError))throw e;equal(e.status,503);equal(e.reason,'http_503');}
  finally{globalThis.fetch=original;}
});
Deno.test('network exception has a safe reason without message or URL',async()=>{
  const original=globalThis.fetch;
  globalThis.fetch=async()=>{throw new DOMException('secret URL and key','TimeoutError');};
  try{await recognizeAudioWindow('synthetic-key',new Uint8Array([0]),window,[],false);throw new Error('expected rejection');}
  catch(e){if(!(e instanceof GeminiError))throw e;equal(e.reason,'TimeoutError');}
  finally{globalThis.fetch=original;}
});
Deno.test('out-of-window continuation is not saved as duplicate zero-length boundary utterances',async()=>{
  const original=globalThis.fetch;
  globalThis.fetch=async()=>Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({segments:[
    {speaker:'speaker_1',start:8,end:12,text:'Фраза до конца окна.'},
    {speaker:'speaker_1',start:10,end:15,text:'Лишнее продолжение за пределами аудио.'},
    {speaker:'speaker_1',start:12,end:16,text:'Повтор за пределами окна.'},
  ]})}]}}]});
  try{equal(await recognizeAudioWindow('synthetic-key',new Uint8Array([0]),window,[],false),[
    {speaker:'speaker_1',start:8,end:10,text:'Фраза до конца окна.'},
  ]);}finally{globalThis.fetch=original;}
});
