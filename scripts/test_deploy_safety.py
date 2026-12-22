"""Synthetic Worker declarations. No provider calls or operator credentials."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from check_deploy_safety import APPS, ROOT, problems


class SafetyTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / 'estates').mkdir()
        self.config = self.root / 'apps/vault/wrangler.toml'
        self.config.parent.mkdir(parents=True)
        self.config.write_text('[env.production.vars]\nESTATE_STAGE = "production"\n')
        self.declare('production', 'production', 'false')

    def declare(self, name, stage, setting):
        data = {'id': name, 'stage': stage, 'homeSettings': {
            'DEMO_PERSONAS_ENABLED': setting, 'DEMO_PERSONA_SYSTEM_SIGNING': setting}}
        (self.root / 'estates' / (name + '.estate.json')).write_text(json.dumps(data))

    def check(self, env=None, name='production', demo=False):
        return list(problems(self.root, env or {}, 'vault', name, demo))

    def test_production_file_blocks_each_flag_independently(self):
        for key in ['DEMO_ALLOW_SERVER_MINT', 'A2A_ALLOW_LOCAL_MASTER_KEY', 'A2A_ALLOW_LOCAL_OTHER',
                    'A2A_KMS_BACKEND', 'DEMO_OAUTH_MINT_ENABLED', 'DEMO_VAULT_PROVISION_ENABLED',
                    'DEMO_VAULT_PROVISION_SKIP_PROOF', 'DEMO_CONNECT_ENABLED', 'DEMO_PERSONAS_ENABLED',
                    'DEMO_PERSONA_SYSTEM_SIGNING', 'DEV_OTP_ECHO']:
            with self.subTest(key=key):
                value = '"local-aes"' if key == 'A2A_KMS_BACKEND' else 'true'
                self.config.write_text('[env."production".vars]\nESTATE_STAGE = "production"\n'
                                       f'"{key}" = {value} # active\n')
                self.assertIn(f'vault.env.production.vars: {key}', self.check())

    def test_no_secret_values_or_fallback_to_stage_in_environment(self):
        for key in ['DEMO_SIGNER_SECRET', 'DEMO_PERSONA_KEYS_FUTURE', 'DEMO_VAULT_LOCAL_KEK_SECRET']:
            findings = self.check({'ESTATE_STAGE': 'development', key: 'synthetic-placeholder'})
            self.assertIn('deploy environment: ' + key, findings)
            self.assertNotIn('synthetic-placeholder', str(findings))
        self.assertTrue(self.check(name='missing'))
        self.assertTrue(self.check(demo=True))

    def test_top_level_and_declaration_drift(self):
        self.assertEqual([], self.check())
        self.config.write_text('[vars]\nDEMO_CONNECT_ENABLED="true"\n[env.production.vars]\nESTATE_STAGE="development"\n')
        self.assertIn('vault.vars: DEMO_CONNECT_ENABLED', self.check())
        self.assertTrue(any('mismatched' in err for err in self.check()))
        self.declare('production', 'development', 'true')
        self.assertTrue(self.check())

    def test_explicit_development_only_and_no_plaintext(self):
        self.declare('example', 'development', 'true')
        text = '[env.example.vars]\nESTATE_STAGE="development"\nDEMO_CONNECT_ENABLED = "true"\n'
        self.config.write_text(text)
        self.assertEqual([], self.check(name='example', demo=True))
        self.config.write_text(text + 'DEMO_VAULT_PROVISION_SKIP_PROOF = "true"\n')
        self.assertTrue(self.check(name='example'))
        self.config.write_text(text + 'DEMO_PERSONA_KEYS_EXTRA="synthetic-placeholder"\n')
        self.assertEqual(['vault.env.example.vars: DEMO_PERSONA_KEYS_EXTRA'], self.check(name='example'))

    def test_production_requires_managed_envelopes_relays_and_identity_map(self):
        worker = self.root / 'apps/agent-runtime/wrangler.toml'
        worker.parent.mkdir()
        base = '[env.production.vars]\nESTATE_STAGE="production"\nA2A_KMS_BACKEND="agentic-kms"\n'
        base += 'A2A_CUSTODY_KMS_BACKEND="local-aes"\nA2A_ALLOW_LOCAL_MASTER_KEY="false"\n'
        base += 'AKCS_BASE_URL="https://kms.example"\nAKCS_TENANT_ID="estate"\nAKCS_RELAY_KEY_ID="relay"\n'
        binding = '[[env.production.kv_namespaces]]\nbinding="SUBJECT_SA_MAP"\nid="test-id"\n'

        def inspect(text, env=None):
            worker.write_text(text)
            return list(problems(self.root, env or {}, 'agent-runtime', 'production'))

        self.assertEqual([], inspect(base + binding))
        pm = base + 'PAYMASTER="0x' + 'a' * 40 + '"\n'
        signer = 'PAYMASTER_VERIFYING_SIGNER="0x' + 'b' * 40 + '"\n'
        ops = '[[env.production.d1_databases]]\nbinding="OPS"\ndatabase_id="test-ops"\n'
        self.assertTrue(inspect(pm + binding + ops))
        self.assertTrue(inspect(pm + signer + binding))
        self.assertTrue(inspect(pm + signer.replace('b', '0') + binding + ops))
        self.assertEqual([], inspect(pm + signer + binding + ops))
        self.assertTrue(inspect(base))
        self.assertTrue(inspect(base + binding + binding))
        for key in ['A2A_CUSTODY_KMS_BACKEND', 'AKCS_BASE_URL', 'AKCS_TENANT_ID', 'AKCS_RELAY_KEY_ID']:
            self.assertTrue(inspect(''.join(x for x in base.splitlines(True) if not x.startswith(key)) + binding))
        self.assertEqual([], inspect(base.replace('A2A_ALLOW_LOCAL_MASTER_KEY="false"', '') + binding))
        self.assertTrue(inspect(base.replace('https://','http://') + binding))
        self.assertTrue(inspect(base + 'AKCS_ACCEPTED_PROTECTION_LEVELS="DEV_LOCAL"\n' + binding))
        self.assertTrue(inspect(base.replace('="false"','="true"') + binding))
        self.assertTrue(inspect(base + binding, {'A2A_INTERACTIONS_SESSION_PRIVATE_KEY':'synthetic'}))
        for value in ['unknown', '', 'local-aes', 'aws-kms']:
            self.assertTrue(inspect(base.replace('agentic-kms', value) + binding))
            self.assertTrue(inspect(base + f'A2A_RELAYER_KMS_BACKEND="{value}"\n' + binding))
        self.assertTrue(inspect(base + binding, {'A2A_MASTER_PRIVATE_KEY':'synthetic'}))
        for key in ['A2A_MASTER_PRIVATE_KEY', 'A2A_CUSTODY_ROOT_KEY', 'A2A_MAC_SECRET',
                    'A2A_SESSION_SECRET', 'GCP_SERVICE_ACCOUNT_JSON', 'AKCS_TOKEN']:
            findings = inspect(base + f'{key}="synthetic"\n' + binding)
            self.assertIn('agent-runtime.env.production.vars: ' + key, findings)
            self.assertNotIn('synthetic', str(findings))

    def test_checked_in_configurations(self):
        if not (ROOT / 'estates').is_dir():
            self.skipTest('Private deployment declarations are excluded from source snapshots')
        self.assertFalse(list(problems(ROOT, {})))
        for app in APPS:
            self.assertFalse(list(problems(ROOT, {}, app, 'faithnet')))


if __name__ == '__main__':
    unittest.main()
