#!/usr/bin/env python3
"""Interactive, owner-side OAuth secret handoff for AERA's protected server runtime.

Run directly in a trusted interactive SSH terminal. Secrets are never CLI arguments,
passed to ChatGPT, or sent through GitHub. This does not approve an OAuth app.
"""

from __future__ import annotations

import argparse
import getpass
import os
import re
import stat
import sys
import tempfile
from pathlib import Path
from typing import Callable

RUNTIME_ENV = Path('/home/aera-deploy/.config/aera/runtime.env')
PROVIDERS = {
    'airtable': (r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', r'[0-9a-fA-F]{64}'),
    'shopify': (r'[0-9a-fA-F]{32}', r'shpss_[0-9a-fA-F]{32}'),
    # Yandex ID client formats are treated as opaque ASCII tokens. Restrict to shell/env-safe
    # characters while allowing provider-side changes in the exact identifier length.
    'yandex_metrica': (r'[A-Za-z0-9_-]{12,128}', r'[A-Za-z0-9_-]{16,256}'),
    'yandex_direct': (r'[A-Za-z0-9_-]{12,128}', r'[A-Za-z0-9_-]{16,256}'),
    # Planfix does not document fixed credential lengths. Accept opaque ASCII tokens,
    # but exclude whitespace, interpolation and line breaks from Docker env values.
    'planfix': (r'[A-Za-z0-9._~:-]{1,256}', r'[A-Za-z0-9._~+/=-]{1,512}'),
    # Intercom uses UUID Client IDs and opaque ASCII secrets; exclude dotenv injection.
    'intercom': (r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', r'[A-Za-z0-9._~+/=-]{8,512}'),
}


def provision(
    provider: str,
    client_id: str,
    path: Path = RUNTIME_ENV,
    read_secret: Callable[[str], str] = getpass.getpass,
) -> None:
    if provider not in PROVIDERS:
        raise ValueError('Unsupported OAuth provider')
    id_pattern, secret_pattern = PROVIDERS[provider]
    if re.fullmatch(id_pattern, client_id) is None:
        raise ValueError('Client ID format is invalid')
    if path.is_symlink():
        raise ValueError('Refusing a symlinked runtime env')
    metadata = path.stat()
    if not stat.S_ISREG(metadata.st_mode) or stat.S_IMODE(metadata.st_mode) != 0o600:
        raise ValueError('Runtime env must be a regular file with mode 0600')
    if metadata.st_uid != os.geteuid():
        raise PermissionError('Runtime env must be owned by the current SSH user')
    raw = path.read_text(encoding='utf-8')
    if len(re.findall(r'(?m)^AERA_OAUTH_STATE_SECRET=.+$', raw)) != 1:
        raise ValueError('Existing OAuth state key is missing or ambiguous')
    prefix = provider.upper()
    fields = ('CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI')
    keys = tuple(f'{prefix}_{field}' for field in fields)
    for key in keys:
        if len(re.findall(rf'(?m)^{re.escape(key)}=', raw)) > 1:
            raise ValueError(f'Duplicate environment key: {key}')
    secret = read_secret(f'{provider} OAuth Client Secret (hidden): ')
    if re.fullmatch(secret_pattern, secret) is None:
        raise ValueError('Client Secret format is invalid; no changes made')
    # The Direct provider's public Website callback uses a hyphen, while env keys and CLI use underscores.
    callback_provider = 'yandex-direct' if provider == 'yandex_direct' else provider
    callback = f'https://aera-platform.ru/api/connect/callback/{callback_provider}'
    kept = [line for line in raw.splitlines() if line.partition('=')[0] not in keys]
    content = '\n'.join([*kept, f'{keys[0]}={client_id}', f'{keys[1]}={secret}', f'{keys[2]}={callback}']) + '\n'
    fd, candidate = tempfile.mkstemp(prefix='.aera-oauth-', dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as destination:
            destination.write(content)
            destination.flush()
            os.fsync(destination.fileno())
        os.replace(candidate, path)
    finally:
        if os.path.exists(candidate):
            os.unlink(candidate)
    print(f'{prefix}: three protected runtime fields stored; values not displayed; deploy not performed')


def main() -> int:
    parser = argparse.ArgumentParser(description='Securely set one AERA OAuth client on the VPS')
    parser.add_argument('provider', choices=tuple(PROVIDERS))
    parser.add_argument('client_id', help='public client ID; never pass a secret as an argument')
    args = parser.parse_args()
    if not (sys.stdin.isatty() and sys.stderr.isatty()):
        parser.error('Use an interactive trusted SSH session; no pipe or automated secret input')
    try:
        provision(args.provider, args.client_id)
    except (OSError, ValueError) as error:
        print(f'Provisioning refused: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
