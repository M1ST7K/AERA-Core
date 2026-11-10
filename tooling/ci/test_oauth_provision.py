"""Synthetic, offline checks for the interactive OAuth runtime credential handoff."""

import contextlib
import importlib.util
import io
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / 'infra/deploy/provision_oauth_credentials.py'
spec = importlib.util.spec_from_file_location('aera_provision_oauth', SCRIPT)
assert spec and spec.loader
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class OAuthProvisionTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tempdir.cleanup)
        self.path = Path(self.tempdir.name) / 'runtime.env'
        self.path.write_text('AERA_OAUTH_STATE_SECRET=' + 'c' * 64 + '\nOTHER_SECRET=synthetic\n')
        self.path.chmod(0o600)

    def capture(self, provider, client_id, secret):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            module.provision(provider, client_id, self.path, lambda _: secret)
        self.assertNotIn(secret, output.getvalue())

    def test_atomic_both_provider_triplets_and_preserve_other_keys(self):
        self.capture('airtable', '15c5b474-a140-4eb0-ba73-dc46e4ac61a5', 'a' * 64)
        self.capture('shopify', '514cf3e026135a147e1b29b6f63707b2', 'shpss_' + 'b' * 32)
        contents = self.path.read_text()
        self.assertIn('OTHER_SECRET=synthetic', contents)
        self.assertIn('AIRTABLE_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/airtable', contents)
        self.assertIn('SHOPIFY_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/shopify', contents)
        self.assertEqual(contents.count('AERA_OAUTH_STATE_SECRET='), 1)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)

    def test_yandex_metrica_provisions_exact_website_callback_without_exposing_secret(self):
        self.capture('airtable', '15c5b474-a140-4eb0-ba73-dc46e4ac61a5', 'a' * 64)
        self.capture('yandex_metrica', 'yandexMetricaClientID012345678901', 'YandexSecret012345678901234567890')
        contents = self.path.read_text()
        self.assertIn('YANDEX_METRICA_CLIENT_ID=yandexMetricaClientID012345678901', contents)
        self.assertIn('YANDEX_METRICA_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/yandex_metrica', contents)
        self.assertIn('AIRTABLE_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/airtable', contents)
        self.assertEqual(contents.count('YANDEX_METRICA_CLIENT_SECRET='), 1)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)

    def test_yandex_direct_provisions_hyphenated_callback_and_keeps_metrica(self):
        self.capture('yandex_metrica', 'MetricaClientID012345678901234567', 'MetricaSecret0123456789012345')
        self.capture('yandex_direct', 'DirectClientID0123456789012345678', 'DirectSecret01234567890123456')
        contents = self.path.read_text()
        self.assertIn('YANDEX_DIRECT_CLIENT_ID=DirectClientID0123456789012345678', contents)
        self.assertIn('YANDEX_DIRECT_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/yandex-direct', contents)
        self.assertIn('YANDEX_METRICA_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/yandex_metrica', contents)
        self.assertEqual(contents.count('YANDEX_DIRECT_CLIENT_SECRET='), 1)
        self.assertEqual(contents.count('YANDEX_METRICA_CLIENT_SECRET='), 1)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)

    def test_yandex_direct_rejects_invalid_secret_and_duplicate_key(self):
        original = self.path.read_bytes()
        with self.assertRaisesRegex(ValueError, 'Client Secret format'):
            module.provision('yandex_direct', 'DirectClientID0123456789012345678', self.path, lambda _: 'invalid\nBAD=value')
        self.assertEqual(self.path.read_bytes(), original)
        with self.path.open('a') as output:
            output.write('YANDEX_DIRECT_CLIENT_ID=a\nYANDEX_DIRECT_CLIENT_ID=b\n')
        original = self.path.read_bytes()
        with self.assertRaisesRegex(ValueError, 'Duplicate environment key'):
            module.provision('yandex_direct', 'DirectClientID0123456789012345678', self.path, lambda _: 'DirectSecret01234567890123456')
        self.assertEqual(self.path.read_bytes(), original)

    def test_yandex_metrica_rejects_secret_injection_without_writing(self):
        original = self.path.read_bytes()
        with self.assertRaisesRegex(ValueError, 'Client Secret format'):
            module.provision('yandex_metrica', 'yandexMetricaClientID012345678901', self.path, lambda _: 'abc\\nINJECTED=true')
        self.assertEqual(self.path.read_bytes(), original)


    def test_planfix_provisions_confidential_client_with_exact_callback(self):
        self.capture('planfix', 'pf-client_0123-abc', 'planfix-secr+/et==')
        contents = self.path.read_text()
        self.assertIn('PLANFIX_CLIENT_ID=pf-client_0123-abc', contents)
        self.assertIn('PLANFIX_CLIENT_SECRET=planfix-secr+/et==', contents)
        self.assertIn('PLANFIX_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/planfix', contents)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)

    def test_planfix_rejects_env_injection_without_writing(self):
        original = self.path.read_bytes()
        for malicious in ('line\nINJECTED=1', 'secret$ENV', 'secret with spaces'):
            with self.subTest(malicious=malicious):
                with self.assertRaisesRegex(ValueError, 'Client Secret format'):
                    module.provision('planfix', 'pf-client_0123-abc', self.path, lambda _: malicious)
                self.assertEqual(self.path.read_bytes(), original)


    def test_intercom_provisions_exact_callback_and_preserves_other_keys(self):
        cid = 'fa086577-6da6-49b5-a338-111111111111'
        self.capture('intercom', cid, 'intercom-fixture-secret_+/==')
        contents = self.path.read_text()
        self.assertIn('INTERCOM_CLIENT_ID=' + cid, contents)
        self.assertIn('INTERCOM_REDIRECT_URI=https://aera-platform.ru/api/connect/callback/intercom', contents)
        self.assertIn('OTHER_SECRET=synthetic', contents)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)

    def test_intercom_rejects_secret_injection_without_writing(self):
        original = self.path.read_bytes()
        cid = 'fa086577-6da6-49b5-a338-111111111111'
        for value in ('line\nBAD=1', 'secret$INJECT', 'space in secret'):
            with self.subTest(value=value):
                with self.assertRaisesRegex(ValueError, 'Client Secret format'):
                    module.provision('intercom', cid, self.path, lambda _: value)
                self.assertEqual(self.path.read_bytes(), original)

    def test_refresh_overwrites_one_provider_and_preserves_others(self):
        aid = '15c5b474-a140-4eb0-ba73-dc46e4ac61a5'
        self.capture('airtable', aid, 'a' * 64)
        self.capture('shopify', '514cf3e026135a147e1b29b6f63707b2', 'shpss_' + 'b' * 32)
        self.capture('airtable', aid, 'e' * 64)
        contents = self.path.read_text()
        self.assertEqual(contents.count('AIRTABLE_CLIENT_SECRET='), 1)
        self.assertIn('AIRTABLE_CLIENT_SECRET=' + 'e' * 64, contents)
        self.assertIn('SHOPIFY_CLIENT_SECRET=shpss_' + 'b' * 32, contents)

    def test_invalid_secret_does_not_modify_runtime(self):
        original = self.path.read_bytes()
        with self.assertRaisesRegex(ValueError, 'Client Secret format'):
            module.provision('airtable', '15c5b474-a140-4eb0-ba73-dc46e4ac61a5', self.path, lambda _: 'invalid')
        self.assertEqual(self.path.read_bytes(), original)

    def test_reject_duplicate_existing_key(self):
        with self.path.open('a') as output:
            output.write('SHOPIFY_CLIENT_ID=a\nSHOPIFY_CLIENT_ID=b\n')
        original = self.path.read_bytes()
        with self.assertRaisesRegex(ValueError, 'Duplicate environment key'):
            module.provision('shopify', '514cf3e026135a147e1b29b6f63707b2', self.path, lambda _: 'shpss_' + 'a' * 32)
        self.assertEqual(self.path.read_bytes(), original)

    def test_reject_insecure_file_and_symlink(self):
        self.path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, '0600'):
            module.provision('airtable', '15c5b474-a140-4eb0-ba73-dc46e4ac61a5', self.path, lambda _: 'a' * 64)
        self.path.chmod(0o600)
        link = Path(self.tempdir.name) / 'linked.env'
        link.symlink_to(self.path)
        with self.assertRaisesRegex(ValueError, 'symlink'):
            module.provision('airtable', '15c5b474-a140-4eb0-ba73-dc46e4ac61a5', link, lambda _: 'a' * 64)

    def test_cli_refuses_noninteractive_input(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), 'airtable', '15c5b474-a140-4eb0-ba73-dc46e4ac61a5'],
            input='do-not-use-piped-secrets',
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('interactive trusted SSH session', result.stderr)
        self.assertNotIn('do-not-use-piped-secrets', result.stderr)


if __name__ == '__main__':
    unittest.main()
