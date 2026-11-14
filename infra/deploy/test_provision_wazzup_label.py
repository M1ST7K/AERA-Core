"""Wazzup partner provisioning tests: no real credentials, network or privileged paths."""
from contextlib import redirect_stdout
import io
import os
from pathlib import Path
import tempfile
import unittest

from provision_wazzup_label import CALLBACK, provision, provision_from_protected_pending

CLIENT_ID = '39046f76-9d3e-4295-830b-6bd426b52b23'
EMAIL = 'partner@example.invalid'
PASSWORD = "fixture$$SHOULD_NOT_EXPAND#quo'ted"


class WazzupPartnerProvisionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name, 'runtime.env')
        self.original = 'AERA_OAUTH_STATE_SECRET=' + 'a' * 40 + '\nOTHER_KEY=safe\n'
        self.path.write_text(self.original, encoding='utf-8')
        self.path.chmod(0o600)

    def stage(self, client_id=CLIENT_ID, email=EMAIL, password=PASSWORD):
        log = io.StringIO()
        with redirect_stdout(log):
            provision(
                client_id,
                path=self.path,
                read_email=lambda _: email,
                read_secret=lambda _: password,
            )
        return log.getvalue()

    def test_atomic_0600_and_literal_quoted_password_without_logging(self):
        output = self.stage()
        content = self.path.read_text(encoding='utf-8')
        self.assertIn(f'WAZZUP_LABEL_CLIENT_ID={CLIENT_ID}', content)
        self.assertIn(f'WAZZUP_LABEL_REDIRECT_URI={CALLBACK}', content)
        self.assertIn(f'WAZZUP_LABEL_PARTNER_EMAIL={EMAIL}', content)
        self.assertIn(
            "WAZZUP_LABEL_PARTNER_PASSWORD='fixture$$SHOULD_NOT_EXPAND#quo\\'ted'",
            content,
        )
        self.assertIn('OTHER_KEY=safe', content)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(PASSWORD, output)
        self.assertNotIn(EMAIL, output)
        self.assertNotIn(CLIENT_ID, output)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ['runtime.env'])

    def test_reprovision_replaces_exact_four_fields_without_duplicates(self):
        self.stage()
        self.stage(password='another-strong-fixture')
        raw = self.path.read_text(encoding='utf-8')
        self.assertEqual(raw.count('WAZZUP_LABEL_PARTNER_PASSWORD='), 1)
        self.assertEqual(raw.count('WAZZUP_LABEL_CLIENT_ID='), 1)
        self.assertNotIn('SHOULD_NOT_EXPAND', raw)

    def test_rejects_bad_state_id_password_email_without_mutation(self):
        cases = [
            (CLIENT_ID.replace('3', 'X', 1), EMAIL, PASSWORD),
            (CLIENT_ID, 'not-email', PASSWORD),
            (CLIENT_ID, EMAIL, 'short'),
            (CLIENT_ID, EMAIL, 'no\\backslash-allowed'),
            (CLIENT_ID, EMAIL, 'injection\nKEY=evil'),
        ]
        for client_id, email, password in cases:
            with self.subTest(client_id=client_id[:8], email=email):
                with self.assertRaises(ValueError):
                    self.stage(client_id, email, password)
                self.assertEqual(self.path.read_text(encoding='utf-8'), self.original)

    def test_refuses_missing_state_duplicate_key_symlink_or_insecure_file(self):
        self.path.write_text('OTHER_KEY=1\n', encoding='utf-8')
        with self.assertRaises(ValueError):
            self.stage()
        self.path.write_text(self.original + 'WAZZUP_LABEL_CLIENT_ID=old\nWAZZUP_LABEL_CLIENT_ID=new\n', encoding='utf-8')
        with self.assertRaises(ValueError):
            self.stage()
        self.path.chmod(0o644)
        with self.assertRaises(ValueError):
            self.stage()
        self.path.chmod(0o600)
        link = self.path.parent / 'link.env'
        os.symlink(self.path, link)
        with self.assertRaises(ValueError):
            with redirect_stdout(io.StringIO()):
                provision(CLIENT_ID, path=link, read_email=lambda _: EMAIL, read_secret=lambda _: PASSWORD)


    def test_pre_staged_provision_is_one_time_never_logs_credentials(self):
        pending = Path(self.temp.name, 'partner.pending')
        pending.write_text(
            'WAZZUP_LABEL_PARTNER_EMAIL=' + EMAIL + '\n'
            'WAZZUP_LABEL_PARTNER_PASSWORD=' + PASSWORD + '\n',
            encoding='utf-8',
        )
        pending.chmod(0o600)
        output = io.StringIO()
        with redirect_stdout(output):
            provision_from_protected_pending(CLIENT_ID, path=self.path, pending=pending)
        self.assertFalse(pending.exists())
        raw = self.path.read_text(encoding='utf-8')
        self.assertIn('WAZZUP_LABEL_CLIENT_ID=' + CLIENT_ID, raw)
        self.assertIn('WAZZUP_LABEL_PARTNER_EMAIL=' + EMAIL, raw)
        self.assertNotIn(PASSWORD, output.getvalue())
        self.assertNotIn(EMAIL, output.getvalue())
        self.assertNotIn(CLIENT_ID, output.getvalue())
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_pre_staged_provision_decodes_balanced_single_quoted_password(self):
        pending = Path(self.temp.name, 'partner.pending')
        pending.write_text(
            'WAZZUP_LABEL_PARTNER_EMAIL=' + EMAIL + '\n'
            "WAZZUP_LABEL_PARTNER_PASSWORD='" + PASSWORD + "'\n",
            encoding='utf-8',
        )
        pending.chmod(0o600)
        output = io.StringIO()
        with redirect_stdout(output):
            provision_from_protected_pending(CLIENT_ID, path=self.path, pending=pending)
        raw = self.path.read_text(encoding='utf-8')
        self.assertFalse(pending.exists())
        self.assertIn('WAZZUP_LABEL_PARTNER_PASSWORD=' + PASSWORD + '\n', raw)
        self.assertNotIn("WAZZUP_LABEL_PARTNER_PASSWORD='" + PASSWORD + "'", raw)
        self.assertNotIn(PASSWORD, output.getvalue())

    def test_pre_staged_provision_rejects_unsafe_file_without_mutation(self):
        pending = Path(self.temp.name, 'partner.pending')
        valid = ('WAZZUP_LABEL_PARTNER_EMAIL=' + EMAIL + '\n'
                 'WAZZUP_LABEL_PARTNER_PASSWORD=' + PASSWORD + '\n')
        for body in [
            valid + 'EXTRA_FIELD=unexpected\n',
            valid + 'WAZZUP_LABEL_PARTNER_PASSWORD=duplicate\n',
            'WAZZUP_LABEL_PARTNER_EMAIL=' + EMAIL + '\n',
            'WAZZUP_LABEL_PARTNER_EMAIL="quoted"\nWAZZUP_LABEL_PARTNER_PASSWORD=' + PASSWORD + '\n',
            "WAZZUP_LABEL_PARTNER_EMAIL=" + EMAIL + "\nWAZZUP_LABEL_PARTNER_PASSWORD='unclosed\n",
            "WAZZUP_LABEL_PARTNER_EMAIL=" + EMAIL + "\nWAZZUP_LABEL_PARTNER_PASSWORD='nested'quote'\n",
        ]:
            pending.write_text(body, encoding='utf-8')
            pending.chmod(0o600)
            with self.assertRaises(ValueError):
                provision_from_protected_pending(CLIENT_ID, path=self.path, pending=pending)
            self.assertEqual(self.path.read_text(encoding='utf-8'), self.original)
            self.assertTrue(pending.exists())
        pending.write_text(valid, encoding='utf-8')
        pending.chmod(0o644)
        with self.assertRaises(ValueError):
            provision_from_protected_pending(CLIENT_ID, path=self.path, pending=pending)
        self.assertEqual(self.path.read_text(encoding='utf-8'), self.original)
        pending.chmod(0o600)
        link = Path(self.temp.name, 'pending-symlink')
        os.symlink(pending, link)
        with self.assertRaises((OSError, ValueError)):
            provision_from_protected_pending(CLIENT_ID, path=self.path, pending=link)
        self.assertEqual(self.path.read_text(encoding='utf-8'), self.original)



if __name__ == '__main__':
    unittest.main()
