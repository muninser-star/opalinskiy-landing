import type { Segment } from './gemini.ts';
import { providerHttpClient } from './provider-model.ts';

export class WholeAsrError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

export function parseDiarizedResult(raw: unknown, expectedDuration: number) {
  const result = raw as {text?: unknown; duration?: unknown; segments?: unknown};
  if (!result || typeof result.text !== 'string' || typeof result.duration !== 'number' ||
      !Number.isFinite(result.duration) || result.duration <= 0 ||
      Math.abs(result.duration - expectedDuration) > Math.max(2,expectedDuration*0.001) ||
      !Array.isArray(result.segments)) throw new WholeAsrError('whole_asr_invalid', 502);
  const text = result.text.replace(/\s+/g, ' ');
  const labels = [...text.matchAll(/\[(S\d{1,3})\]/g)].map(match=>({offset:match.index!,speaker:match[1]}));
  let cursor=0,labelCursor=-1;
  const segments: Segment[]=[];
  for (const part of result.segments) {
    if (typeof part?.text !== 'string') throw new WholeAsrError('whole_asr_invalid',502);
    const phrase=part.text.trim().replace(/\s+/g,' ');
    if (!phrase) continue;
    if (!Number.isFinite(part.start) || !Number.isFinite(part.end) || part.start < 0 || part.start >= result.duration || part.end <= part.start ||
        part.end > result.duration + 1) throw new WholeAsrError('whole_asr_invalid',502);
    const position=text.indexOf(phrase,cursor);
    let speaker: string|null=null;
    if (position>=0) {
      while(labelCursor+1<labels.length && labels[labelCursor+1].offset<=position)labelCursor++;
      const label=labels[labelCursor];
      // Do not assign one speaker to a segment spanning an explicit speaker change.
      const crosses=labels[labelCursor+1]?.offset<position+phrase.length;
      if (label && !crosses) speaker='speaker_'+Number(label.speaker.slice(1));
      cursor=position+phrase.length;
    }
    segments.push({start:part.start,end:Math.min(part.end,result.duration),text:part.text.trim(),speaker});
  }
  if (!segments.length && result.text.replace(/\[S\d+\]/g,'').trim()) throw new WholeAsrError('whole_asr_invalid',502);
  return {duration:result.duration,segments:segments.sort((a,b)=>a.start-b.start||a.end-b.end)};
}

export async function recognizeWholeRecording(key: string, signedUrl: string, duration: number, timeout=120_000) {
  let response:Response;
  try {
    response=await fetch('https://polza.ai/api/v1/audio/transcriptions',{
      method:'POST',client:providerHttpClient,
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify({model:'ai-sage/gigaam-v3-diarize',file:signedUrl,language:'ru',response_format:'verbose_json'}),
      signal:AbortSignal.timeout(timeout),redirect:'error',
    });
  } catch {throw new WholeAsrError('whole_asr_unknown',502);}
  if (!response.ok) {
    await response.body?.cancel().catch(()=>{});
    const code=response.status===401||response.status===403?'polza_key_rejected':response.status===402?'polza_balance':
      response.status===429?'polza_busy':response.status>=500?'whole_asr_unknown':'whole_asr_rejected';
    throw new WholeAsrError(code,response.status);
  }
  const raw=await response.json().catch(()=>null);
  return parseDiarizedResult(raw,duration);
}

export function isWholeCandidate(job: {source_kind:string;parts_done:number;part_piece:number;piece_offset_seconds:number;segments:unknown[]}) {
  return job.source_kind==='raw' && job.parts_done===0 && job.part_piece===0 && job.piece_offset_seconds===0 && job.segments.length===0;
}

export const wholeProcessingEnabled=(mode:string|undefined)=>mode==='timer';
export function resumableUnstartedWhole(job:{error_code:string|null;asr_attempt:string|null;provider_id:string|null;
  source_kind:string;parts_done:number;part_piece:number;piece_offset_seconds:number;segments:unknown[]},mode:string|undefined){
  return wholeProcessingEnabled(mode) && isWholeCandidate(job) && job.provider_id===null &&
    (job.error_code==='whole_asr_paused'&&job.asr_attempt===null || job.error_code==='whole_asr_queue_expired');
}

export function wholeAttemptExpired(job:{error_code:string|null;part_lease:string|null;updated_at:string},now=Date.now()){
  return job.error_code==='whole_asr_started' && (!job.part_lease || now-Date.parse(job.updated_at)>=155_000);
}
