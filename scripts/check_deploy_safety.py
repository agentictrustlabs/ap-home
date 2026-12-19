"""Offline checks for Worker configuration and deploy environment. Requires Python 3.11+."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
import tomllib

ROOT = Path(__file__).resolve().parents[1]
APPS = ('agent-runtime', 'vault', 'edge', 'home-mcp', 'estate')
FLAGS = {
    'DEMO_PERSONAS_ENABLED', 'DEMO_PERSONA_SYSTEM_SIGNING', 'DEMO_CONNECT_ENABLED',
    'DEMO_ALLOW_SERVER_MINT', 'DEMO_OAUTH_MINT_ENABLED', 'DEMO_VAULT_PROVISION_ENABLED',
    'DEMO_VAULT_PROVISION_SKIP_PROOF', 'NEXT_PUBLIC_ENABLE_DEMO_PEOPLE', 'DEV_OTP_ECHO',
}
# These are the existing development exceptions. Open minting, skipped proof checks
# and other local-only switches remain forbidden in every deployed environment.
DEV_ALLOWED = {
    'DEMO_PERSONAS_ENABLED', 'DEMO_PERSONA_SYSTEM_SIGNING', 'DEMO_CONNECT_ENABLED',
    'NEXT_PUBLIC_ENABLE_DEMO_PEOPLE', 'DEMO_VAULT_PROVISION_ENABLED',
    'DEMO_APPROVAL_STEWARD', 'LEGACY_VAULT_KEY_BINDINGS',
}
# Production relay and session providers are independent of spec 441 D4 person custody.
ENVELOPE_BACKENDS = {'agentic-kms', 'gcp-kms'}
RELAY_BACKENDS = ENVELOPE_BACKENDS
SECRET_BINDINGS = {'A2A_MASTER_PRIVATE_KEY', 'A2A_INTERACTIONS_SESSION_PRIVATE_KEY', 'A2A_CUSTODY_ROOT_KEY', 'A2A_SESSION_SECRET',
                   'SESSION_JWT_SECRETS', 'A2A_MAC_SECRET', 'AKCS_TOKEN', 'GCP_SERVICE_ACCOUNT_JSON'}
ROSTER_FLAGS = ('DEMO_PERSONAS_ENABLED', 'DEMO_PERSONA_SYSTEM_SIGNING')
CREDENTIAL = re.compile(r'^(?:NEXT_PUBLIC_)?DEMO_(?:PERSONA_KEYS.*|.*(?:PRIVATE_KEY|SECRET|PASSWORD|TOKEN|MNEMONIC))$')
PRODUCTION = re.compile(r'^(?:prod|production)(?:[-_.]|$)', re.I)


def forbidden(values, development=False, plaintext=False):
    # Report setting names only. Unsupported spellings are never interpreted as false.
    for key, value in values.items():
        if key in SECRET_BINDINGS and value not in (None, ''):
            if plaintext or key in ('A2A_MASTER_PRIVATE_KEY', 'A2A_INTERACTIONS_SESSION_PRIVATE_KEY'):
                yield key
        elif key == 'A2A_RELAYER_KMS_BACKEND' and not development and value not in RELAY_BACKENDS:
            yield key
        elif CREDENTIAL.fullmatch(key) and value not in (None, ''):
            if plaintext or not development or key.startswith('NEXT_PUBLIC_'):
                yield key
        elif not development or key not in DEV_ALLOWED:
            if key in FLAGS or key.startswith('A2A_ALLOW_LOCAL_'):
                if value not in ('false', False, ''):
                    yield key
            elif key == 'A2A_KMS_BACKEND' and str(value).strip().lower() == 'local-aes':
                yield key
            elif key in ('DEMO_APPROVAL_STEWARD', 'LEGACY_VAULT_KEY_BINDINGS') and value:
                yield key


def declarations(root):
    result = {}
    for path in sorted((root / 'estates').glob('*.estate.json')):
        if path.is_symlink():
            raise ValueError('Invalid estate declaration')
        d = json.loads(path.read_text())
        name = d['id']
        if name in result or path.name != name + '.estate.json':
            raise ValueError('Inconsistent estate declaration')
        result[name] = d
    return result


def problems(root, env, app=None, target=None, demo_only=False):
    estates = declarations(root)
    if target and (target not in estates or not re.fullmatch(r'[a-zA-Z0-9_-]+', target)):
        yield 'undeclared deployment target'
        return
    development = set()
    demos = set()
    for name, d in estates.items():
        stage = d.get('stage')
        settings = d.get('homeSettings', {})
        if stage not in ('development', 'production') or (PRODUCTION.match(name) and stage != 'production'):
            yield f'{name}: invalid estate stage'
        elif stage == 'development':
            development.add(name)
            if settings.get('DEMO_PERSONAS_ENABLED') == 'true':
                demos.add(name)
        for flag in ROSTER_FLAGS:
            if settings.get(flag) not in ('true', 'false'):
                yield f'{name}: explicitly declare {flag}'
        if settings.get('DEMO_PERSONA_SYSTEM_SIGNING') == 'true' and name not in demos:
            yield f'{name}: system signing requires development demos'
        for section in ('homeSettings', 'runtimeSettings', 'vaultSettings', 'extras'):
            for key in forbidden(d.get(section, {}), name in development, plaintext=True):
                yield f'{name}.{section}: {key}'
    if demo_only and target not in demos:
        yield 'demo provisioning requires an opted-in development estate'
    if env.get('ESTATE_STAGE') and target and env['ESTATE_STAGE'] != estates[target].get('stage'):
        yield 'deployment environment stage differs from declaration'
    for key in forbidden(env, target in demos):
        yield 'deploy environment: ' + key
    for product in [app] if app else APPS:
        path = root / 'apps' / product / 'wrangler.toml'
        if path.is_symlink() or not path.is_file():
            yield f'{product}: missing wrangler.toml'
            continue
        config = tomllib.loads(path.read_text())
        blocks = config.get('env', {})
        if app and target and target not in blocks:
            yield f'{product}: missing target block'
        for name, block in [(None, config), *blocks.items()]:
            scope = product + (f'.env.{name}.vars' if name else '.vars')
            values = block.get('vars', {})
            build = block.get('build', {})
            if build and (product != 'agent-runtime' or not name
                          or build != {'command': f'npx tsx scripts/deploy.mts --preflight-only --env {name}'}):
                yield scope + ': unexpected Worker build command'
            if name and name not in estates and not PRODUCTION.match(name):
                yield scope + ': undeclared environment'
            if name in estates and (product in ('agent-runtime', 'vault', 'home-mcp') or 'ESTATE_STAGE' in values):
                if values.get('ESTATE_STAGE') != estates[name].get('stage'):
                    yield scope + ': missing or mismatched ESTATE_STAGE'
            elif name not in development and values.get('ESTATE_STAGE') == 'development':
                yield scope + ': unexpected development stage'
            # Named development estates keep their declared session flows and local custody.
            dev = name in development and values.get('ESTATE_STAGE') == 'development'
            if product == 'agent-runtime' and name:
                if values.get('A2A_ALLOW_LOCAL_MASTER_KEY', 'false') != 'false':
                    yield scope + ': set A2A_ALLOW_LOCAL_MASTER_KEY to false for scoped subject custody'
                if values.get('A2A_CUSTODY_KMS_BACKEND') != 'local-aes':
                    yield scope + ': require explicit existing estate subject custody under spec 441 D4'
                backend = values.get('A2A_KMS_BACKEND')
                relay = values.get('A2A_RELAYER_KMS_BACKEND', backend)
                if backend not in ENVELOPE_BACKENDS or relay not in RELAY_BACKENDS:
                    yield scope + ': missing or unsupported managed envelope or relay provider'
                required = []
                if 'agentic-kms' in (backend, relay):
                    required.extend(['AKCS_BASE_URL', 'AKCS_TENANT_ID'])
                    if not str(values.get('AKCS_BASE_URL', '')).startswith('https://'):
                        yield scope + ': require HTTPS for AKCS_BASE_URL'
                    levels = str(values.get('AKCS_ACCEPTED_PROTECTION_LEVELS', 'CVM_WRAPPED,CVM_DERIVED'))
                    if any(level.strip() not in ('CVM_WRAPPED','CVM_DERIVED','AZURE_HSM_DIRECT') for level in levels.split(',')):
                        yield scope + ': invalid AKCS_ACCEPTED_PROTECTION_LEVELS'
                if relay == 'agentic-kms':
                    required.append('AKCS_RELAY_KEY_ID')
                elif relay == 'gcp-kms':
                    required.append('GCP_KMS_KEY_NAME')
                if backend == 'gcp-kms':
                    required.append('GCP_KMS_ENCRYPT_KEY_NAME')
                for field in required:
                    if not isinstance(values.get(field), str) or not values[field].strip():
                        yield scope + ': missing ' + field
            if product == 'agent-runtime' and name and not dev:
                if 'PAYMASTER' in values:
                    for key in ('PAYMASTER', 'PAYMASTER_VERIFYING_SIGNER'):
                        addr = values.get(key)
                        if not isinstance(addr, str) or not re.fullmatch(r'0x[0-9a-fA-F]{40}', addr) or int(addr, 16) == 0:
                            yield scope + ': missing or invalid ' + key
                    stores = [v for v in block.get('d1_databases', []) if v.get('binding') == 'OPS']
                    if (len(stores) != 1 or not isinstance(stores[0].get('database_id'), str)
                            or not stores[0]['database_id'].strip()):
                        yield scope + ': require one bound OPS database for deployment limits'
                maps = [v for v in block.get('kv_namespaces', []) if v.get('binding') == 'SUBJECT_SA_MAP']
                if (len(maps) != 1 or not isinstance(maps[0].get('id'), str)
                        or not maps[0]['id'].strip()):
                    yield scope + ': require one bound SUBJECT_SA_MAP'
            for key in forbidden(values, dev, plaintext=True):
                yield scope + ': ' + key
            if dev and name not in demos and values.get('DEMO_CONNECT_ENABLED') == 'true':
                yield scope + ': demo connect requires an opted-in estate'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', choices=APPS)
    parser.add_argument('--target')
    parser.add_argument('--require-demo', action='store_true')
    args = parser.parse_args()
    if (args.app or args.require_demo) and not args.target:
        parser.error('a named target is required')
    try:
        errors = list(problems(ROOT, os.environ, args.app, args.target, args.require_demo))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # TOML, JSON and parser exceptions can include sensitive values.
        sys.exit('Deployment refused. Check declaration and Worker configuration syntax.')
    if errors:
        sys.exit('\n'.join('unsafe-prod-flag: ' + error for error in errors))
    print('Checked deployment settings against declared stages.')


if __name__ == '__main__':
    main()
