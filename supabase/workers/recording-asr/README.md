# Recording ASR worker

Implementation plan and contract: ТЗ-004 v3, approved separately before coding. This package only waits for whole-file ASR; statuses, permissions, source and normalized result stay in Supabase. It does not have a database/service_role key. It uses the existing Polza integration.

## Runtime and limits

- New function recording-asr-worker; nodejs22, entrypoint index.handler, 512 MB, timeout 20m, concurrency 1, no provisioned instances.
- Current v4 candidate uses ordinary HTTPS POST, without ?integration=async, runtime service account or platform async config. Edge waits at most 15s and never blindly repeats dispatch; the durable claim and the callback remain authoritative. Continued execution after client disconnect is a hypothesis requiring the long synthetic test, not a claimed platform SLA.
- Original Preview async configuration returned cloud API403 and is not enabled. The task created a narrow recording-asr-invoker service account with only functions.functionInvoker on this worker, plus scoped iam.serviceAccounts.user for the deployment caller on that new account. No keys/folder roles were created; unused bindings/account are removed after the v4 test. Existing funvoyage resources are untouched. The old serverless.functions.invoker role is deprecated.
- One provider POST, 18m deadline including response read; max raw response 2 MiB. Callback at most 3 attempts × 15s with 2s pauses. Combined worst-case claim + ASR + completion is under 20m.
- Compute upper estimate at 6.48 RUB/GB×hour: 0.5 GB × 20/60 hour = **1.08 RUB per full-timeout invocation**, before monthly free allowance, plus provider cost/possible traffic. No subscription or always-on server. This is a cost estimate, not a three-hour acceptance claim.

## Authorization and work sequence

Dispatch JSON {id,attempt,token}, where token is base64url(HMAC-SHA256(ASR_WORKER_SECRET, "asr-worker:v1:" + id + ":" + attempt)). The worker constant-time verifies before any callback or provider request. Async requests have raw bodies without HTTP headers; string, Buffer and object forms are accepted. A synchronous HTTP request returns 403 for invalid auth. Async HTTP transport itself returns 202, but invalid payload never reaches ASR.

Callback URL is fixed by environment to https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker . First callback {action:"claim",id,attempt,token}. Only HTTP200 with validated sourceUrl/model/duration/timeout permits ASR. HTTP409 means duplicate/stale attempt and stops. Edge durably claims the attempt before returning a 25-minute signed URL. Source URL must be HTTPS, exact project host and private transcription-uploads signed path.

One POST to https://polza.ai/api/v1/audio/transcriptions: {model:"ai-sage/gigaam-v3-diarize",file:sourceUrl,language:"ru",response_format:"verbose_json"}. The Node native HTTPS client uses HTTP/1.1 with the explicit 18-minute absolute deadline; no automatic retries or redirects. Result is returned with {action:"complete",id,attempt,token,result:rawJSON}; Edge validates/normalizes and CAS-saves it. Provider errors are mapped to bounded codes and sent via action fail. Network/5xx/timeout/invalid or oversized response have unknown outcome. Neither timeout nor callback failure repeats paid ASR. Edge's 22-minute attempt deadline is the final watchdog.

## Secrets and logging

Only ASR_WORKER_SECRET, POLZA_API_KEY and CALLBACK_URL are deployed as server environment. The local private-worker-config.json is outside this package and must never be copied into git/archive. Neither input, signed source URL, transcript, provider error body nor secret is logged. Only safe error codes are logged. The deploy helper captures and sanitizes CLI output because function version metadata includes environment values.

## Tests and deployment

Run `npm test` (Node built-in test runner, no third-party dependencies). Tests use synthetic payloads and fully mocked transport, including duplicate delivery, HMAC, source URL validation, callback retry, timeout and result size limits. Cloud verification and actual tested audio/size limits are recorded separately after deployment. Do not claim three-hour or 50 MB acceptance based on a short synthetic sample.

`npm run test:deploy` runs two offline Python regressions with synthetic config and fully mocked CLI/HTTP: default deployment never creates/attaches an async service account, REST payload omits both SA fields, output excludes secrets, archive contains only index.js/package.json, and the existing payment function stays unchanged.

`deploy.py` is the CLI path; `deploy-rest.py` is a sanitized REST fallback for yc SDK endpoint-discovery failures. Both capture secrets in memory without printing them. Ordinary sync HTTPS is the default; `--configure-async` is reserved for a future explicitly enabled Preview configuration. REST resume checks source archive digest, environment and runtime/async settings before reusing a creating/active version. Local deployment metadata/config/error files live outside this package and are excluded from the git commit. The current diagnostic version must not be announced as ready for Preview async dispatch.

Rollback is a previous worker version / disabling the new dispatch in Edge; never revert recordings or job results. A process kill has no in-worker recovery guarantee; Edge attempt deadline preserves source and terminates unknown. Late callbacks and duplicate deliveries must be rejected/idempotently acknowledged by Edge.

References checked 06.12.2026: https://yandex.cloud/en/docs/functions/concepts/long-lived-functions · https://yandex.cloud/en/docs/functions/concepts/limits · https://yandex.cloud/en/docs/functions/operations/function/function-invoke-async · https://yandex.cloud/ru/docs/functions/pricing .
