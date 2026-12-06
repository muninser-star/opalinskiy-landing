# Recording ASR worker

ТЗ-004 v5 reviewed «Готово к разработке». Supabase transcription_jobs remains the source of statuses, rights and normalized results. This worker has no database/service_role key. It uses the existing Polza integration.

## Production contract

Stable Yandex TimerTrigger every five minutes invokes fixed tag recording-production. Timer JSON contains messages[0].details.payload string {kind:"recording-asr-tick-v1",token}, with token = base64url HMAC-SHA256(master,"asr-worker:tick:v1"). Event type alone is not authorization. Constant-time proof validation occurs before network access.

One callback request, timeout5s, no retry: {action:"claim_next",run:UUID,issuedAt:unixSeconds,token:HMAC(master,"asr-worker:claim-next:v1:"+run+":"+issuedAt)}. Empty200 {job:null} exits immediately. A200 job contains id,attempt,per-job token,sourceUrl,model,durationSeconds,timeoutSeconds. Edge atomically claims one eligible unstarted queued job; repeated run cannot claim another job. Edge rejects issuedAt outside ±300s; expiring the7day run ledger therefore does not reopen old proofs. Queue expires after10min; running deadline22min begins at claim. Worker validates proof/source/model before the only paid ASR POST. The worker has a conservative metadata ceiling10810.8s, but raw-media intake accepts only AAC padding up to10800.25s and clamps stored duration to10800s. Queue RPC retains its10800s canonical bound. The max(2s,0.1%) tolerance applies to actual ASR versus expected duration, not a larger upload limit; segment validation and timestamps are not rescaled. An uncertain poll is never retried.

Per-job proof is HMAC(master,"asr-worker:v1:"+id+":"+attempt). Legacy exact claim exists for isolated acceptance only. Complete/fail callbacks preserve the same attempt proof and server CAS; callback retry is bounded3×15s with2s pauses. Provider POST is never retried. Callback200 statusfailed reports result_rejected;409 reports ignored, never confirmed saved success.

Source is a25min signed URL under the exact private Supabase transcription-uploads path. Callback URL is fixed to https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker . Provider is https://polza.ai/api/v1/audio/transcriptions with model ai-sage/gigaam-v3-diarize, language ru, response_format verbose_json. Native HTTPS has an absolute18min deadline and2MiB raw response limit, normal TLS and no redirects/retries.

## Platform and permissions

Only recording-asr-worker (d4ebthmteouf5hgcq5bl) and its narrow recording-asr-invoker (ajes920kcno3pdvfecgi) are managed. nodejs22/index.handler,512MiB,20min,concurrency1, no runtimeSA/asyncInvocationConfig/provisioned instances. SA functions.functionInvoker is scoped only to this function. Deployment caller iam.serviceAccounts.user is scoped only to this newSA; no keys/folder roles. Public allUsers binding is removed before private timer acceptance. Function-scoped Timer permission must be confirmed by actual private invocation; broader folder permissions are not granted to cure403.

REST timer uses rule.timer.invokeFunction, explicitly InvokeFunctionOnce, not the separate invokeFunctionWithRetry oneof. InvokeFunctionOnce has no retrySettings field. Actual GET canonicalizes this to invokeFunctionWithRetry with retrySettings omitted; the documented omission means no retries. The helper accepts this canonical form and rejects configured retries. Durable job CAS still protects duplicate deliveries. Production timer pins recording-production, never $latest. Acceptance pins recording-acceptance-410 and cannot receive the ordinary queue.

platform.cjs status shows only sanitized metadata. deploy-acceptance creates a separate source build with static410s wait AFTER exact claim and rejects queue tick. Production source has no delay/config/request test hook. Use private --paused-no-active-confirmed only after backend pause and no-active-attempt verification; this removes only own allUsers binding and verifies platform403. timer-acceptance reads one exact proof from private-worker-acceptance.json outside package. delete-acceptance removes only its owned exact timer. deploy-production --acceptance-confirmed and timer-production are used only after successful410s acceptance. Timers use5min UTC cron and InvokeFunctionOnce. Resource names/ownership are checked and other function metadata compared unchanged.

## Secrets and cost

Only ASR_WORKER_SECRET, POLZA_API_KEY and CALLBACK_URL enter server environment. All private configs/builds/operations remain outside this package. The ZIP contains only index.js/package.json. Never commit or log token,payload proof,signed URL,provider body,audio or environment. Cloud version APIs return environment values: helpers capture responses and emit only explicit metadata. Safe error codes alone are logged.

Compute at6.48RUB/GB-hour: full20min512MiB≈1.08RUB beyond shared free allowance, separately Polza/traffic.5min timer means8640calls/30days: measured1s idle≈1.2GBh/7.78RUB;5s≈6GBh/38.88RUB plus cold init. Shared monthly free10GBh/1million calls may cover these; remaining allowance is not guaranteed. No subscription or always-on VM.

## Evidence, verification and rollback

v4 ordinaryHTTPS callback delivery failed on the single3h synthetic test. Polza completed once and1601segments were recovered separately; this does not prove worker continuation. Preview asyncInvocationConfig returned actual cloud403 after narrow SA/caller checks; no broad IAM workaround. Do not retry that3hASR. v5 combines privateTimer410s continuation+realshortASR acceptance, short production E2E and separate normalization of recovered3hJSON. These are separate checks, not a single3h production E2E/SLA.

Run npm test (mocked network, no paid requests) and npm run test:deploy (offline helper safety regressions). Test forbidden/empty/uncertain poll, domains/proof/source, oneASR, callback retries/late result, native TLS/deadline/size. Private Timer acceptance passed: exact synthetic30.929s job was claimed at22:30:57.659UTC and saved at22:37:50.856UTC,413.197s later, with4genuine ASR replicas/2stable voices. The isolated acceptance timer was deleted with read-back confirmation. Production version d4erpr5j77h7bkl2lkf3 pins recording-production; no static delay exists in production. Record actual idle timing/production E2E separately.

Old deploy.py/deploy-rest.py remain sanitized historical version deployment helpers, default ordinary config with no Preview settings; v5 tags/timer/private ingress are managed explicitly by platform.cjs. Rollback pauses/deletes only own timer and enables backend paused mode; source/attempts/results are retained. Never restore v4 paid dispatch as a silent fallback or automatically repeat unknown paid attempts.

References checked06.12.2026: https://yandex.cloud/en/docs/functions/triggers/api-ref/Trigger/create · https://yandex.cloud/en/docs/functions/operations/trigger/timer-create · https://yandex.cloud/en/docs/functions/concepts/trigger/timer · https://yandex.cloud/en/docs/functions/concepts/long-lived-functions · https://yandex.cloud/ru/docs/functions/pricing .

Final platform read-back: production Timer a1sa36le8dh2833frpv2 ACTIVE, cron0/5 * ? * * *, pinned recording-production→d4erpr5j77h7bkl2lkf3, own SAajes920kcno3pdvfecgi, public=false, scopedInvoker=true, noRetry=true; function/timer labels component=recording-asr,managed-by=codex. Acceptance Timer absent; historical versions retained for evidence/rollback, no provisioned compute.

Idle measurements are separate: paused auth/network baseline worker410ms / HTTPSwall2821ms (no queueRPC); after published Edgev57 mode=timer and SQLqueued0, exactly one authenticated pinnedproduction emptyRPC call returned200idle, worker553ms / HTTPSwall4148ms at2026-12-06T22:54:15.165Z. These are one-off HTTP observations, not Timer latency, cold-start breakdown, monthly bill or SLA. No recurring WARN telemetry was added. platform.cjs idle-probe --empty-queue-confirmed --mode=timer records the phase; it must run before any test upload and only after an authoritative empty-queue check.

## v5.1 diagnostic follow-up

The first production UI job failed with the old undifferentiated whole_asr_rejected. A separate exact claim_next HTTP capture passed the actual deployed validClaim and createWorker queue branch with mocked provider/callback and zeroASR. Provider history for the failed interval was empty, which does not establish that no HTTPPOST was sent. Production remains paused during investigation.

Safe production codes now distinguish whole_asr_claim_invalid from whole_asr_provider_http_NNN. Only numeric400..499 except408 use the known-rejection form; all other non200100..599 use NNN_unknown, including201/202/3xx/408/5xx. Network remains whole_asr_unknown. Native transport preserves non200status even with empty/nonJSONbody and never reads RAW in production. No assumption that201is success was introduced.

An isolated private diagnostic tag/version hardcodes one NEW synthetic9s jobID+attempt. It requires HTTP+IAM+exactHMAC before network, rejects timer/rawCLI/wrongid, and uses the same legacyclaim/provider/callbackCAS. Only that derived build captures up to8KiB for ANY non200, including201/202, with truncatedflag and base64bytes returned solely to its authenticated operator response. diagnostic-run.cjs validates sourcehash/versiontag, keeps the operator connection120s, makes one request with no redirect/retry, and writes the response outside this package to a privatefile without rawstdout. It requires actual rootgreen; the CLI flag alone is no authorization. Production source has no raw/testhook. Local guards/cap/privacy tests are included.

The sole permitted NEW9s diagnostic completed with providerHTTP200/2segments at23:19:59.042UTC. It did not reproduce the earlier failure; do not claim its cause is fixed or retry the old154s/3h source on that basis. No diagnostic errorbody was produced.21Node+2Python offline tests pass. Timer/mode remain paused pending the root decision. Private configs/builds/responses/source audio are never committed.
