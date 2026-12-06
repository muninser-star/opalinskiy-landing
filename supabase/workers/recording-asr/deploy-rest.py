"""REST fallback for CLI endpoint-discovery network failure. Same existing resources."""
from pathlib import Path
import base64
import hashlib
import io
import json
import subprocess
import sys
import time
import urllib.request
import urllib.error
import zipfile

ROOT = Path(__file__).resolve().parent
LOCAL = ROOT.parents[3]
FUNCTION = 'd4ebthmteouf5hgcq5bl'
ACCOUNT = 'ajes920kcno3pdvfecgi'
FOLDER = 'b1gmmoos9tnh5cv26ksc'
API = 'https://serverless-functions.api.cloud.yandex.net/functions/v1'
CALLBACK = 'https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker'
STAGE = 'initial'
REDACT = []


def http(url, method='GET', body=None, token=None):
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Content-Type': 'application/json', **({'Authorization': 'Bearer ' + token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        # Do not echo request, environment, response body or token.
        try:
            parsed = json.loads(error.read())
            message = str(parsed.get('message', ''))
            for value in REDACT:
                message = message.replace(value, '[REDACTED]')
            details = [{key: value for key, value in item.items() if key in ('@type', 'type', 'reason', 'domain', 'metadata')} for item in parsed.get('details', []) if isinstance(item, dict)]
            safe = json.dumps({'http': error.code, 'stage': STAGE, 'code': parsed.get('code'), 'message': message[:600], 'details': details})
            for value in REDACT:
                safe = safe.replace(value, '[REDACTED]')
            (LOCAL / 'worker-rest-error.json').write_text(safe, encoding='utf-8')
        except Exception:
            pass
        raise RuntimeError('HTTP_' + str(error.code)) from None


def deploy():
    global STAGE
    configure_async = '--configure-async' in sys.argv
    diagnostic = not configure_async
    runtime_account = '--runtime-account' in sys.argv
    cfg = json.loads((LOCAL / 'private-worker-config.json').read_text(encoding='utf-8'))
    env = {key: cfg[key] for key in ('ASR_WORKER_SECRET', 'POLZA_API_KEY', 'CALLBACK_URL')}
    REDACT.extend(env.values())
    assert env['CALLBACK_URL'] == CALLBACK and len(env['ASR_WORKER_SECRET']) >= 32 and env['POLZA_API_KEY'], 'CONFIG_INVALID'
    # This command reads the configured OAuth token locally; stdout is captured, never displayed.
    result = subprocess.run(['C:/Users/Денис/yandex-cloud/bin/yc.exe', '--config', 'C:/Users/Денис/.config/yandex-cloud/config.yaml', 'config', 'get', 'token'], capture_output=True, encoding='utf-8')
    if result.returncode == 0 and result.stdout.strip():
        oauth = result.stdout.strip()
        token = http('https://iam.api.cloud.yandex.net/iam/v1/tokens', 'POST', {'yandexPassportOauthToken': oauth})['iamToken']
    else:
        # Current yc may store login credentials outside YAML. Let its existing
        # credential provider mint a short-lived IAM token, still captured in RAM.
        token = None
        for attempt in range(3):
            try:
                result = subprocess.run(['C:/Users/Денис/yandex-cloud/bin/yc.exe', '--config', 'C:/Users/Денис/.config/yandex-cloud/config.yaml', '--retry', '0', 'iam', 'create-token'], capture_output=True, encoding='utf-8', timeout=20)
                if result.returncode == 0 and result.stdout.strip():
                    token = result.stdout.strip()
                    break
            except subprocess.TimeoutExpired:
                pass
            if attempt < 2:
                time.sleep(1)
        assert token, 'LOCAL_AUTH_FAILED'
    REDACT.append(token)
    STAGE = 'read_function'
    function = http(API + '/functions/' + FUNCTION, token=token)
    assert function['folderId'] == FOLDER and function.get('labels', {}).get('component') == 'recording-asr', 'FUNCTION_OWNERSHIP'
    operations = http(API + '/functions/' + FUNCTION + '/operations', token=token).get('operations', [])
    print(json.dumps({'operation_creators': sorted({o.get('createdBy') for o in operations if o.get('createdBy')})}))
    STAGE = 'list_functions'
    before = {f['id']: f for f in http(API + '/functions?folderId=' + FOLDER, token=token).get('functions', []) if f['id'] != FUNCTION}
    STAGE = 'list_versions'
    versions = http(API + '/versions?functionId=' + FUNCTION, token=token).get('versions', [])
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
        for name in ('index.js', 'package.json'):
            z.write(ROOT / name, name)
    source = archive.getvalue()
    description = 'Whole-file ASR v1 sha256:' + hashlib.sha256(source).hexdigest()[:16]
    expected = [v for v in versions if v.get('description') == description and v.get('environment') == env and v.get('runtime') == 'nodejs22' and v.get('executionTimeout') == '1200s' and v.get('status') in ('ACTIVE', 'CREATING') and
                (not v.get('asyncInvocationConfig') if diagnostic else v.get('asyncInvocationConfig', {}).get('serviceAccountId') == ACCOUNT) and
                (v.get('serviceAccountId') == ACCOUNT if runtime_account else not v.get('serviceAccountId'))]
    if expected:
        version_id = expected[-1]['id']
    else:
        STAGE = 'create_version'
        operation = http(API + '/versions', 'POST', {
            'functionId': FUNCTION, 'runtime': 'nodejs22', 'entrypoint': 'index.handler',
            **({'serviceAccountId': ACCOUNT} if runtime_account else {}),
            'resources': {'memory': str(512 * 1024 * 1024)}, 'executionTimeout': '1200s',
            'environment': env, 'content': base64.b64encode(source).decode(), 'concurrency': '1',
            **({} if diagnostic else {'asyncInvocationConfig': {'retriesCount': '0', 'serviceAccountId': ACCOUNT,
                                      'successTarget': {'emptyTarget': {}}, 'failureTarget': {'emptyTarget': {}}}}),
            'logOptions': {'folderId': FOLDER, 'minLevel': 'WARN'},
            'description': description,
        }, token=token)
        version_id = operation.get('metadata', {}).get('functionVersionId') or operation.get('metadata', {}).get('versionId')
        (LOCAL / 'worker-rest-operation.json').write_text(json.dumps({'operation_id': operation.get('id'), 'version_id': version_id}), encoding='utf-8')
        if not version_id:
            # A POST was accepted: inspect versions, never blindly re-submit.
            new = http(API + '/versions?functionId=' + FUNCTION, token=token).get('versions', [])
            eligible = [v for v in new if v.get('environment') == env and v['id'] not in {x['id'] for x in versions}]
            assert len(eligible) == 1, 'VERSION_CREATE_UNCERTAIN'
            version_id = eligible[0]['id']
    version = None
    for _ in range(24):
        version = http(API + '/versions/' + version_id, token=token)
        if version.get('status') == 'ACTIVE':
            break
        assert version.get('status') == 'CREATING', 'VERSION_FAILED'
        time.sleep(5)
    assert version and version.get('status') == 'ACTIVE', 'VERSION_NOT_READY'
    assert version.get('resources', {}).get('memory') == str(512 * 1024 * 1024), 'MEMORY_CHECK'
    assert version.get('executionTimeout') == '1200s' and version.get('runtime') == 'nodejs22', 'VERSION_SETTINGS'
    if not diagnostic:
        assert version.get('asyncInvocationConfig', {}).get('serviceAccountId') == ACCOUNT, 'ASYNC_CONFIG'
    after = {f['id']: f for f in http(API + '/functions?folderId=' + FOLDER, token=token).get('functions', []) if f['id'] != FUNCTION}
    assert before == after, 'OTHER_FUNCTION_CHANGED'
    metadata = {'function_id': FUNCTION, 'version_id': version_id, 'runtime': version['runtime'],
                'memory': version['resources']['memory'], 'timeout': version['executionTimeout'],
                'status': version['status'], 'async_service_account_id': None if diagnostic else ACCOUNT,
                'runtime_service_account_id': version.get('serviceAccountId'),
                'async_max_retries': version.get('asyncInvocationConfig', {}).get('retriesCount', '0'),
                'url': 'https://functions.yandexcloud.net/' + FUNCTION + ('?integration=async' if configure_async else ''),
                'other_functions_unchanged': True, 'invocation': 'preview_async' if configure_async else 'sync_https',
                'transport': 'REST after CLI endpoint-discovery failure'}
    (LOCAL / 'worker-deployment.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(metadata, ensure_ascii=False))


if __name__ == '__main__':
    try:
        deploy()
    except Exception as error:
        safe = str(error)
        if not (safe.startswith('HTTP_') or safe in ('CONFIG_INVALID', 'LOCAL_AUTH_FAILED', 'FUNCTION_OWNERSHIP', 'VERSION_CREATE_UNCERTAIN', 'VERSION_FAILED', 'VERSION_NOT_READY', 'MEMORY_CHECK', 'VERSION_SETTINGS', 'ASYNC_CONFIG', 'OTHER_FUNCTION_CHANGED')):
            safe = type(error).__name__
        print(json.dumps({'deployed': False, 'stage': STAGE, 'reason': safe}), file=sys.stderr)
        sys.exit(1)
