-- A durable attempt identifier survives completion and lease cleanup for callback idempotence.
-- Nullable and without a default: existing recordings and clients remain compatible.
set lock_timeout = '5s';
alter table public.transcription_jobs add column if not exists asr_attempt uuid;
comment on column public.transcription_jobs.asr_attempt is 'Server ASR worker attempt used for authenticated claim/callback CAS and idempotence; not an access secret';
