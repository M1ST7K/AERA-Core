# Runbook: Windows release

## Unsigned test build

`desktop-windows-build.yml` is a manual GitHub Actions fallback. It runs the native Windows gate,
builds an unsigned NSIS installer and uploads it as `aera-windows-unsigned-<sha>`. It is **not** a
release: SmartScreen will warn, and it must not be distributed to customers.

For a local production-shaped smoke build, set a non-local HTTPS `VITE_AERA_API_URL` and run
`pnpm build:desktop:release`. The release builder validates the URL and injects the production CSP.
Without `AERA_WINDOWS_CERT_THUMBPRINT` it intentionally produces an unsigned smoke artifact only.

### Cross-building on Linux (optional)

Useful when CI is unavailable. Produces an unsigned installer only.

```bash
sudo apt-get install -y nsis lld llvm clang
rustup target add x86_64-pc-windows-msvc
cargo install cargo-xwin --locked
cd apps/desktop
pnpm tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis
# -> src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/AERA_<version>_x64-setup.exe
```

`cargo-xwin` downloads the MSVC CRT and Windows SDK on first use; by doing so you accept the
Microsoft license terms.

## Signed release

1. Obtain an Authenticode code-signing certificate (OV or EV) as a `.pfx`.
2. Add repository secrets (Settings → Secrets and variables → Actions):
   - `WINDOWS_CERTIFICATE` — `base64 -w0 cert.pfx`
   - `WINDOWS_CERTIFICATE_PASSWORD`
3. Bump the version in `apps/desktop/src-tauri/tauri.conf.json` and `Cargo.toml`.
4. Push a tag `v*` (e.g. `git tag v0.1.0 && git push origin v0.1.0`), or run
   **Actions → Release Windows → Run workflow**. The job uses the `production` environment, so
   reviewers can be required there.

The workflow:

- fails at the gate job if either secret is missing;
- imports the certificate into the runner's user store, passes its thumbprint to Tauri
  (`sha256`, RFC 3161 timestamp);
- verifies the installer with `Get-AuthenticodeSignature` (must be `Valid`);
- removes the certificate from the runner and publishes a **draft** GitHub release.

## Never

- Commit `.pfx`, private keys or passwords.
- Publish an unsigned installer as a release.
- Put provider credentials into the desktop build — `ci.yml` greps client bundles to enforce this.
