// Keep audio, summaries and follow-up questions on the same supported native API.
// Polza retired google/gemini-2.5-flash; verified with a synthetic request on 2026-12-06.
export const geminiEndpoint = 'https://polza.ai/api/v1beta/models/google/gemini-2.5-flash-lite:generateContent';

// Some edge-to-provider HTTP/2 requests stall while the same payload works locally.
// Use the runtime's HTTP/1 transport with normal certificate verification.
export const providerHttpClient = (() => {
  try {
    const client = Deno.createHttpClient({ http2: false });
    console.info('transcription_transport', 'http1');
    return client;
  } catch {
    console.warn('transcription_transport', 'default');
    return undefined;
  }
})();

export function shouldReduceAudioWindow(seconds: number, code: string, reason: string) {
  return seconds > 15 && (code === 'chunk_incomplete' || reason === 'TimeoutError' || reason === 'AbortError');
}

export function resumableRawSubmission(job: {
  source_kind: string; part_count: number | null; provider_id: string | null;
  parts_done: number; part_piece: number; piece_offset_seconds: number;
  segments: unknown[]; error_code: string | null;
}) {
  // A manual resume uses the chunked native API; never repeat an unknown async POST.
  return job.error_code === 'submission_unknown' && job.source_kind === 'raw' && job.part_count !== null &&
    job.provider_id === null && job.parts_done === 0 && job.part_piece === 0 &&
    job.piece_offset_seconds === 0 && job.segments.length === 0;
}
