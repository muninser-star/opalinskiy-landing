set lock_timeout = '5s';
create table public.transcription_worker_runs (
  run uuid primary key,
  created_at timestamptz not null default now(),
  job_id uuid,
  attempt uuid
);
alter table public.transcription_worker_runs enable row level security;
revoke all on public.transcription_worker_runs from public, anon, authenticated;
grant select,insert,update,delete on public.transcription_worker_runs to service_role;
create index transcription_worker_runs_created_at_idx on public.transcription_worker_runs(created_at);
create index transcription_jobs_whole_queue_idx on public.transcription_jobs(updated_at,id)
  where state='processing' and error_code='whole_worker_queued';

create function public.claim_next_transcription_worker(p_run uuid)
returns setof public.transcription_jobs
language plpgsql security invoker
set search_path = public, pg_temp
as $$
declare
  claimed public.transcription_jobs%rowtype;
  inserted_count integer;
begin
  if p_run is null then return; end if;
  delete from public.transcription_worker_runs where created_at < now()-interval '7 days';
  insert into public.transcription_worker_runs(run) values(p_run) on conflict do nothing;
  get diagnostics inserted_count = row_count;
  if inserted_count=0 then return; end if;

  select * into claimed from public.transcription_jobs
  where state='processing' and source_kind='raw' and error_code='whole_worker_queued'
    and retry_at>now() and audio_removed=false
    and asr_attempt is not null and part_lease=asr_attempt
    and part_count is not null and duration_seconds>0 and duration_seconds<=10800
    and parts_done=0 and part_piece=0 and piece_offset_seconds=0 and segments='[]'::jsonb
  order by updated_at,id for update skip locked limit 1;
  if not found then return; end if;

  update public.transcription_jobs set error_code='whole_worker_started',
    retry_at=now()+interval '22 minutes',updated_at=now()
  where id=claimed.id and state='processing' and error_code='whole_worker_queued'
    and asr_attempt=claimed.asr_attempt and part_lease=claimed.part_lease
  returning * into claimed;
  if not found then return; end if;
  update public.transcription_worker_runs set job_id=claimed.id,attempt=claimed.asr_attempt where run=p_run;
  return next claimed;
end;
$$;
revoke all on function public.claim_next_transcription_worker(uuid) from public, anon, authenticated;
grant execute on function public.claim_next_transcription_worker(uuid) to service_role;
comment on table public.transcription_worker_runs is 'Opaque ASR timer claim run deduplication; service-only; seven-day retention; no audio or transcript';
