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
PROTECTED_PENDING = RUNTIME_ENV.with_name('wazzup-label-partner.pending')
CALLBACK = 'https://aera-platform.ru/api/connect/callback/wazzup'
UUID = re.compile(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}')
EMAIL = re.compile(r'[^\s@:]+@[^\s@:]+')
# Docker Compose env_file interpolates $ in unquoted credentials, while
# single-quoted values are literal. Escape the single quote only; reject
# control characters and backslashes until their exact round-trip is proven.
# This allows passwords with $ or # without interpolation.
CONTROL = re.compile(r'[\x00-\x1f\x7f]')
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
    if len(password) < 8 or len(password) > 512 or CONTROL.search(password) or '\\' in password:
        raise ValueError('Password contains unsupported control/escape characters; no changes made')
    # Compose env_file single-quoted values are literal, including dollar signs.
    quoted_password = "'" + password.replace("'", "\\'") + "'"
    existing = [line for line in original.splitlines() if line.partition('=')[0] not in KEYS]
    updated = '\n'.join([
        *existing,
        f'{KEYS[0]}={client_id}',
        f'{KEYS[1]}={CALLBACK}',
        f'{KEYS[2]}={email}',
        f'{KEYS[3]}={quoted_password}',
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


def provision_from_protected_pending(
    client_id: str,
    path: Path = RUNTIME_ENV,
    pending: Path = PROTECTED_PENDING,
) -> None:
    """Stage the pre-existing 0600 partner pair, without prompting or logging secrets.

    The pending file is an approved one-time server-only handoff and must hold
    precisely the two documented KEY=value lines. Deleting it after the atomic
    runtime replacement avoids retaining two plaintext copies of the password.
    """
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_CLOEXEC', 0)
    fd = os.open(pending, flags)
    with os.fdopen(fd, 'rb') as source:
        meta = os.fstat(source.fileno())
        if (not stat.S_ISREG(meta.st_mode) or stat.S_IMODE(meta.st_mode) != 0o600
                or meta.st_uid != os.geteuid() or meta.st_size > 2048):
            raise ValueError('Protected partner pending file is not trusted')
        raw = source.read(2049)
    if len(raw) > 2048:
        raise ValueError('Protected partner pending file is oversized')
    try:
        lines = raw.decode('utf-8', errors='strict').splitlines()
    except UnicodeError as exc:
        raise ValueError('Protected partner pending file encoding is invalid') from exc
    expected = {'WAZZUP_LABEL_PARTNER_EMAIL', 'WAZZUP_LABEL_PARTNER_PASSWORD'}
    entries: dict[str, str] = {}
    for line in lines:
        key, separator, value = line.partition('=')
        if not separator or key not in expected or key in entries or not value:
            raise ValueError('Protected partner pending file structure is invalid')
        entries[key] = value
    if set(entries) != expected:
        raise ValueError('Protected partner pending file is incomplete')
    def decode_pending(value: str) -> str:
        # The established secure handoff may use simple shell-style single
        # quotes around a password. Treat exactly one balanced pair as an
        # encoding wrapper, not part of the authentication secret. Never eval,
        # expand variables, interpret backslashes or accept nested quoting.
        if value.startswith("'"):
            if len(value) < 3 or not value.endswith("'") or "'" in value[1:-1]:
                raise ValueError('Protected partner pending contains ambiguous quoting')
            value = value[1:-1]
        elif value.startswith('"') or value.endswith(('"', "'")):
            raise ValueError('Protected partner pending contains ambiguous quoting')
        if not value or CONTROL.search(value):
            raise ValueError('Protected partner pending contains ambiguous content')
        return value

    entries = {key: decode_pending(value) for key, value in entries.items()}
    provision(
        client_id,
        path=path,
        read_email=lambda _: entries['WAZZUP_LABEL_PARTNER_EMAIL'],
        read_secret=lambda _: entries['WAZZUP_LABEL_PARTNER_PASSWORD'],
    )
    # Only delete the original pending handoff after a verified atomic replace.
    if pending.is_symlink() or pending.stat().st_ino != meta.st_ino:
        raise ValueError('Protected pending file changed during provisioning')
    pending.unlink()
    print('Protected Wazzup partner pending consumed. No API restart or deploy performed.')


def main() -> int:
    if len(sys.argv) == 3 and sys.argv[1] == '--from-protected-pending':
        try:
            provision_from_protected_pending(sys.argv[2])
        except (OSError, ValueError) as error:
            print(f'Wazzup provisioning refused: {error}', file=sys.stderr)
            return 1
        return 0
    if len(sys.argv) != 1:
        print('Usage: provision_wazzup_label.py [--from-protected-pending CLIENT_UUID]', file=sys.stderr)
        return 1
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
