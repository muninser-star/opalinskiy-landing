"""Deploy this narrow worker; never print CLI environment/secret output."""
from pathlib import Path
import json
import subprocess
import sys
import zipfile
import re

YC = Path('C:/Users/Денис/yandex-cloud/bin/yc.exe')
CONFIG = Path('C:/Users/Денис/.config/yandex-cloud/config.yaml')
FOLDER = 'b1gmmoos9tnh5cv26ksc'
FUNCTION = 'recording-asr-worker'
ACCOUNT = 'recording-asr-invoker'
ROLE = 'functions.functionInvoker'
ROOT = Path(__file__).resolve().parent
LOCAL = ROOT.parents[3]
PRIVATE = LOCAL / 'private-worker-config.json'
EXPECTED_CALLBACK = 'https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker'
REDACT = []


def run(*arguments):
    args = [str(YC), '--config', str(CONFIG), '--folder-id', FOLDER, '--format', 'json', *arguments]
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding='utf-8', errors='replace')
    if result.returncode:
        # stderr can include the original request/environment. Only fixed diagnostic codes escape.
        reason = next((x for x in ('PERMISSION_DENIED', 'UNAUTHENTICATED', 'RESOURCE_EXHAUSTED', 'INVALID_ARGUMENT', 'NOT_FOUND') if x in result.stderr.upper()), 'CLI_FAILURE')
        diagnostic = result.stderr
        for value in REDACT:
            diagnostic = diagnostic.replace(value, '[REDACTED]')
        diagnostic = re.sub(r'(?i)(bearer\s+|token[=:]\s*|oauth[=:]\s*)[^\s,]+', r'\1[REDACTED]', diagnostic)
        # Keep diagnostic local, outside the package/git. No CLI stdout is stored.
        (LOCAL / 'worker-deploy-error.txt').write_text('operation=' + ' '.join(arguments[:4]) + '\n' + diagnostic, encoding='utf-8')
        raise RuntimeError(reason)
    try:
        return json.loads(result.stdout) if result.stdout.strip() else {}
    except ValueError:
        raise RuntimeError('CLI_INVALID_JSON') from None


def deploy():
    configure_async = '--configure-async' in sys.argv
    secrets = json.loads(PRIVATE.read_text(encoding='utf-8'))
    REDACT.extend(value for value in secrets.values() if isinstance(value, str) and value)
    assert set(('ASR_WORKER_SECRET', 'POLZA_API_KEY', 'CALLBACK_URL')) <= set(secrets), 'CONFIG_KEYS'
    assert len(secrets['ASR_WORKER_SECRET']) >= 32 and secrets['POLZA_API_KEY'], 'CONFIG_VALUES'
    assert secrets['CALLBACK_URL'] == EXPECTED_CALLBACK, 'CALLBACK_CONFIG'
    for key in ('ASR_WORKER_SECRET', 'POLZA_API_KEY', 'CALLBACK_URL'):
        assert isinstance(secrets[key], str) and not any(c in secrets[key] for c in ',\r\n'), 'CONFIG_ENCODING'
    functions = run('serverless', 'function', 'list')
    before = {f['id']: f for f in functions if f.get('name') != FUNCTION}
    found = [f for f in functions if f.get('name') == FUNCTION]
    if found:
        function = found[0]
        assert function.get('labels', {}).get('component') == 'recording-asr', 'FUNCTION_OWNERSHIP'
    else:
        function = run('serverless', 'function', 'create', FUNCTION, '--description', 'Dedicated whole-file audio worker; no family database access', '--labels', 'component=recording-asr,managed-by=codex')
    fid = function['id']
    aid = None
    if configure_async:
        accounts = run('iam', 'service-account', 'list')
        found = [a for a in accounts if a.get('name') == ACCOUNT]
        if found:
            account = found[0]
            assert account.get('labels', {}).get('component') == 'recording-asr', 'ACCOUNT_OWNERSHIP'
        else:
            account = run('iam', 'service-account', 'create', ACCOUNT, '--description', 'Async invoke only recording-asr-worker; no keys or folder roles', '--labels', 'component=recording-asr,managed-by=codex')
        aid = account['id']
        run('serverless', 'function', 'add-access-binding', fid, '--role', ROLE, '--service-account-id', aid)
    # Public transport is required by Edge; payload HMAC is checked before any ASR.
    run('serverless', 'function', 'add-access-binding', fid, '--role', ROLE, '--subject', 'system:allUsers')
    archive = LOCAL / 'recording-asr-worker.zip'
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
        for name in ('index.js', 'package.json'):
            z.write(ROOT / name, name)
    environment = ','.join(key + '=' + secrets[key] for key in ('ASR_WORKER_SECRET', 'POLZA_API_KEY', 'CALLBACK_URL'))
    version = run('serverless', 'function', 'version', 'create', '--function-id', fid,
                  '--runtime', 'nodejs22', '--entrypoint', 'index.handler', '--memory', '512MB',
                  '--execution-timeout', '1200s', '--source-path', str(archive),
                  '--environment', environment, '--concurrency', '1',
                  '--min-log-level', 'warn', '--description', 'Whole-file Polza ASR, HMAC+claim, one provider POST, 18m deadline',
                  *(['--async-max-retries', '0', '--async-service-account-id', aid] if configure_async else []))
    assert version.get('runtime') == 'nodejs22', 'RUNTIME_CHECK'
    assert str(version.get('execution_timeout')) in ('1200s', '1200'), 'TIMEOUT_CHECK'
    after = {f['id']: f for f in run('serverless', 'function', 'list') if f.get('name') != FUNCTION}
    assert before == after, 'OTHER_FUNCTION_CHANGED'
    metadata = {
        'function_id': fid, 'version_id': version['id'], 'runtime': version['runtime'],
        'memory': version.get('resources', {}).get('memory'), 'timeout': version['execution_timeout'],
        'async_service_account_id': aid, 'async_max_retries': 0,
        'url': 'https://functions.yandexcloud.net/' + fid + ('?integration=async' if configure_async else ''),
        'invocation': 'preview_async' if configure_async else 'sync_https',
        'other_functions_unchanged': True,
    }
    (LOCAL / 'worker-deployment.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(metadata, ensure_ascii=False))


if __name__ == '__main__':
    try:
        deploy()
    except Exception as error:
        # Do not echo argv, CLI stdout/stderr, config or exception repr.
        safe = str(error) if str(error) in ('PERMISSION_DENIED', 'UNAUTHENTICATED', 'RESOURCE_EXHAUSTED', 'INVALID_ARGUMENT', 'NOT_FOUND', 'CLI_FAILURE', 'CLI_INVALID_JSON', 'RUNTIME_CHECK', 'TIMEOUT_CHECK', 'OTHER_FUNCTION_CHANGED', 'FUNCTION_OWNERSHIP', 'ACCOUNT_OWNERSHIP', 'CONFIG_KEYS', 'CONFIG_VALUES', 'CALLBACK_CONFIG', 'CONFIG_ENCODING') else type(error).__name__
        print(json.dumps({'deployed': False, 'reason': safe}), file=sys.stderr)
        sys.exit(1)
