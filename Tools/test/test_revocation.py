"""Revocation lists are only ever written signed, and unsigned or altered lists fail the check."""

import json
import os
import subprocess
import sys
import tempfile
import unittest

CLI = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tessera_cli.py")
LID = "11111111-2222-3333-4444-555555555555"


def cli(*args):
    return subprocess.run([sys.executable, CLI, *args], capture_output=True, text=True)


class RevocationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.apps = os.path.join(tmp.name, "apps")
        licensing = os.path.join(self.apps, "demo", "licensing")
        os.makedirs(licensing)
        keys = os.path.join(tmp.name, "keys")
        out = cli("generate-keypair", "--output-dir", keys)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.private = os.path.join(keys, "private.pem")
        self.public = os.path.join(licensing, "public_key.txt")
        with open(self.public, "w") as f:
            f.write(out.stdout.strip().splitlines()[-1].strip() + "\n")
        self.revoked = os.path.join(licensing, "revoked.json")

    def check(self):
        return cli("verify-revocations", "--apps-dir", self.apps)

    def revoke(self, *extra):
        return cli("revoke", "--license-id", LID, "--revoked-file", self.revoked, *extra)

    def test_revoke_without_key_writes_nothing(self):
        self.assertNotEqual(self.revoke().returncode, 0)
        self.assertFalse(os.path.exists(self.revoked))

    def test_signed_list_verifies(self):
        self.assertEqual(self.revoke("--private-key", self.private).returncode, 0)
        out = self.check()
        self.assertEqual(out.returncode, 0, out.stderr)

    def test_unsigned_list_fails(self):
        with open(self.revoked, "w") as f:
            json.dump({"revoked": [LID], "updated": "2026-01-01T00:00:00Z"}, f)
        out = self.check()
        self.assertNotEqual(out.returncode, 0)
        self.assertIn("not signed", out.stderr)

    def test_altered_list_fails(self):
        self.revoke("--private-key", self.private)
        with open(self.revoked) as f:
            data = json.load(f)
        data["revoked"] = []
        with open(self.revoked, "w") as f:
            json.dump(data, f)
        self.assertNotEqual(self.check().returncode, 0)

    def test_one_app_can_be_checked_alone(self):
        self.revoke("--private-key", self.private)
        os.makedirs(os.path.join(self.apps, "other", "licensing"))
        self.assertNotEqual(self.check().returncode, 0)
        out = cli("verify-revocations", "--apps-dir", self.apps, "--app", "demo")
        self.assertEqual(out.returncode, 0, out.stderr)

    def test_missing_public_key_fails(self):
        self.revoke("--private-key", self.private)
        os.remove(self.public)
        self.assertNotEqual(self.check().returncode, 0)


if __name__ == "__main__":
    unittest.main()
