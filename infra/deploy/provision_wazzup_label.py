#!/usr/bin/env python3
"""Owner-side interactive Wazzup Label partner Basic provisioning.

Run from an authorized SSH terminal on the VPS. This writes only to the
protected, existing runtime env; never pass partner credentials via CLI,
GitHub, ChatGPT, log files or a CI secret.

Provisioning does not activate customer OAuth and does not deploy anything.
"""
from __future__ import annotations

import getpass
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
from typing import Callable

RUNTIME_ENV = Path('/home/aera-deploy/.config/aera/runtime.env')
CALLBACK = 'https://aera-platform.ru/api/connect/callback/wazzup'
UUID = re.compile(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}')
EMAIL = re.compile(r'[^\s@:]+@[^\s@:]+')
# Quotes, dollar-sign expansion, spaces and backslashes are deliberately
# excluded: Docker Compose env_file uses its own quoting/interpolation rules.
# Reject unsupported values rather than silently changing a live password.
SAFE_PASSWORD = re.compile(r'[A-Za-z0-9._~!@%&*()+,/:;=?^|\-]{8,512}')
KEYS = (
    'WAZZUP_LABEL_CLIENT_ID',
    'WAZZUP_LABEL_REDIRECT_URI',
    'WAZZUP_LABEL_PARTNER_EMAIL',
    'WAZZUP_LABEL_PARTNER_PASSWORD',
)


def provision(
    client_id: str,
    path: Path = RUNTIME_ENV,
    read_email: Callable[[str], str] = input,
    read_secret: Callable[[str], str] = getpass.getpass,
) -> None:
    if UUID.fullmatch(client_id) is None:
        raise ValueError('Invalid partner client ID format')
    if path.is_symlink():
        raise ValueError('Refusing symlinked runtime env')
    meta = path.stat()
    if not stat.S_ISREG(meta.st_mode) or stat.S_IMODE(meta.st_mode) != 0o600:
        raise ValueError('Runtime env must be a regular file with mode 0600')
    if meta.st_uid != os.geteuid():
        raise PermissionError('Runtime env must be owned by current SSH user')

    original = path.read_text(encoding='utf-8')
    if len(re.findall(r'(?m)^AERA_OAUTH_STATE_SECRET=.+$', original)) != 1:
        raise ValueError('Existing OAuth state signing key is missing or ambiguous')
    for key in KEYS:
        if len(re.findall(rf'(?m)^{re.escape(key)}=', original)) > 1:
            raise ValueError(f'Duplicate runtime field: {key}')
    email = read_email('Wazzup partner email: ').strip()
    password = read_secret('Wazzup partner password (hidden): ')
    if not EMAIL.fullmatch(email) or len(email) > 254:
        raise ValueError('Invalid partner email; no changes made')
    if SAFE_PASSWORD.fullmatch(password) is None:
        raise ValueError(
            'Password cannot be represented safely in an unquoted env file; '
            'no changes made'
        )
    existing = [line for line in original.splitlines() if line.partition('=')[0] not in KEYS]
    updated = '\n'.join([
        *existing,
        f'{KEYS[0]}={client_id}',
        f'{KEYS[1]}={CALLBACK}',
        f'{KEYS[2]}={email}',
        f'{KEYS[3]}={password}',
    ]) + '\n'

    fd, temp_path = tempfile.mkstemp(prefix='.aera-wazzup-', dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as target:
            target.write(updated)
            target.flush()
            os.fsync(target.fileno())
        os.replace(temp_path, path)
        # Ensure directory entry is durable after atomic replacement.
        dir_fd = os.open(path.parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        if os.path.exists(temp_path):
            os.unlink(temp_path)
    print('Wazzup Label partner config securely staged for API; no deploy performed.')


def main() -> int:
    if not (sys.stdin.isatty() and sys.stderr.isatty()):
        print('Use a trusted interactive SSH terminal; no piped secrets.', file=sys.stderr)
        return 1
    client_id = input('Wazzup Label client ID (not secret): ').strip()
    try:
        provision(client_id)
    except (OSError, ValueError) as error:
        print(f'Wazzup provisioning refused: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
