"""Offline deployment regressions. No cloud requests or real credentials."""
from contextlib import redirect_stdout
from importlib.util import spec_from_file_location, module_from_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
import io
import json
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def load(name, filename):
    spec = spec_from_file_location(name, ROOT / filename)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class DeploymentDefaults(TestCase):
    def test_cli_default_only_changes_worker_and_uses_no_service_account_or_async(self):
        module = load('worker_deploy_cli_test', 'deploy.py')
        calls = []
        other = {'id': 'existing-pay', 'name': 'funvoyage-pay', 'status': 'ACTIVE'}
        worker = {'id': 'own-worker', 'name': module.FUNCTION, 'labels': {'component': 'recording-asr'}}

        def fake_run(*args):
            calls.append(args)
            if args[:3] == ('serverless', 'function', 'list'):
                return [other, worker]
            if args[:4] == ('serverless', 'function', 'version', 'create'):
                return {'id': 'synthetic-version', 'runtime': 'nodejs22', 'execution_timeout': '1200s', 'resources': {'memory': '536870912'}}
            if args[:3] == ('serverless', 'function', 'add-access-binding'):
                return {}
            self.fail('unexpected resource command')

        module.run = fake_run
        with TemporaryDirectory() as tmp:
            module.LOCAL = Path(tmp)
            module.PRIVATE = Path(tmp) / 'synthetic-config.json'
            module.PRIVATE.write_text(json.dumps({'ASR_WORKER_SECRET': 'synthetic-secret-' * 3, 'POLZA_API_KEY': 'synthetic-key', 'CALLBACK_URL': module.EXPECTED_CALLBACK}), encoding='utf-8')
            output = io.StringIO()
            original_argv = sys.argv
            try:
                sys.argv = ['deploy.py']
                with redirect_stdout(output):
                    module.deploy()
            finally:
                sys.argv = original_argv
            version = next(args for args in calls if args[:4] == ('serverless', 'function', 'version', 'create'))
            self.assertNotIn('--async-service-account-id', version)
            self.assertNotIn('--async-max-retries', version)
            self.assertNotIn('--service-account-id', version)
            self.assertFalse(any(args[0] == 'iam' for args in calls))
            self.assertEqual(json.loads(output.getvalue())['url'], 'https://functions.yandexcloud.net/own-worker')
            self.assertNotIn('synthetic-secret', output.getvalue())
            self.assertNotIn('synthetic-key', output.getvalue())
            with zipfile.ZipFile(Path(tmp) / 'recording-asr-worker.zip') as archive:
                self.assertEqual(sorted(archive.namelist()), ['index.js', 'package.json'])

    def test_rest_default_body_omits_runtime_and_async_service_accounts(self):
        module = load('worker_deploy_rest_test', 'deploy-rest.py')
        body_sent = []
        fake_cfg = {'ASR_WORKER_SECRET': 'synthetic-secret-' * 3, 'POLZA_API_KEY': 'synthetic-key', 'CALLBACK_URL': module.CALLBACK}
        module.subprocess = SimpleNamespace(run=lambda *a, **k: SimpleNamespace(returncode=0, stdout='synthetic-oauth'))

        def fake_http(url, method='GET', body=None, token=None):
            if '/iam/v1/tokens' in url:
                return {'iamToken': 'synthetic-iam'}
            if url.endswith('/functions/' + module.FUNCTION):
                return {'id': module.FUNCTION, 'folderId': module.FOLDER, 'labels': {'component': 'recording-asr'}}
            if url.endswith('/operations'):
                return {'operations': []}
            if '/functions?folderId=' in url:
                return {'functions': [{'id': 'existing-pay', 'name': 'funvoyage-pay'}]}
            if url.endswith('/versions') and method == 'POST':
                body_sent.append(body)
                return {'metadata': {'functionVersionId': 'synthetic-version'}}
            if '/versions?functionId=' in url:
                return {'versions': []}
            if url.endswith('/versions/synthetic-version'):
                return {'id': 'synthetic-version', 'status': 'ACTIVE', 'runtime': 'nodejs22', 'resources': {'memory': '536870912'}, 'executionTimeout': '1200s'}
            self.fail('unexpected network URL')

        module.http = fake_http
        with TemporaryDirectory() as tmp:
            module.LOCAL = Path(tmp)
            (Path(tmp) / 'private-worker-config.json').write_text(json.dumps(fake_cfg), encoding='utf-8')
            original_argv = sys.argv
            output = io.StringIO()
            try:
                sys.argv = ['deploy-rest.py']
                with redirect_stdout(output):
                    module.deploy()
            finally:
                sys.argv = original_argv
            self.assertEqual(len(body_sent), 1)
            self.assertNotIn('asyncInvocationConfig', body_sent[0])
            self.assertNotIn('serviceAccountId', body_sent[0])
            metadata = json.loads(output.getvalue().splitlines()[-1])
            self.assertEqual(metadata['url'], 'https://functions.yandexcloud.net/' + module.FUNCTION)
            self.assertNotIn('synthetic-secret', output.getvalue())
            self.assertNotIn('synthetic-key', output.getvalue())
