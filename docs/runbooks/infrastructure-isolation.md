# AERA infrastructure isolation audit — 2026-09-26

## Verified on HOME-PC

- Repository: `E:\AERA`; worktree initially clean. No server changes or deployments performed.
- Legacy API hostname `aera-api.213-171-12-246.sslip.io` resolves to `213.171.12.246` (local DNS lookup).
- That hostname was active in `deploy/production/deploy.sh`, `nginx-aera.conf`, and the production/self-test runbooks. The historical IP also appears in `.ai/HANDOFF.md`.
- No Cosmoexpert references were found in the original repository source/config/docs scan. The original production Compose already named its project, network and PostgreSQL data volume for AERA, used database/user `aera`, and did not publish the database port. These names do NOT prove a dedicated server or PostgreSQL instance in the live infrastructure.
- Only `.env.example` was found in the repository, including ignored env-file paths. No live production environment or credentials were available for verification.
- Windows SSH directory contained filenames `cosmoexpert_timeweb`, `cosmoexpert_timeweb.pub`, and known-hosts files. Their contents were NOT read or copied. No existing SSH config or separate AERA identity was present.
- A new Ed25519 identity was generated at `C:\Users\Max\.ssh\aera_home_pc_ed25519`; public key is the adjacent `.pub` file. Fingerprint: `SHA256:p49MiYvPf61X7VYzwK4WzAsOmuugbLip9j54aPWo0Wo`. The private key has no passphrase; its ACL grants only Max and SYSTEM. No private key material entered this repository or report.
- Inactive SSH template: `C:\Users\Max\.ssh\aera.config.template`. No active alias was installed and no SSH connection attempted.

## Determination and limits

The old endpoint is definitely tied to the old IP. Whether this VM also runs Cosmoexpert is UNVERIFIED: no provider-console inventory or authorized independent AERA server evidence was available. Treat the old IP and every hostname resolving to it as forbidden. A separate VPS has NOT been provisioned or proven to exist in this task. Live users, services, DB roles, passwords, disks and backups therefore remain unverified. The prior task preview is historical context, not proof of isolation.

The new supported deploy helper fails closed before Docker mutations, migrations and HTTP checks. It verifies a root-owned VPS identity record, OS machine-id, local IPv4, dedicated system account/path, DNS, local Docker socket, container inventory, and the resolved Compose configuration including all three application database URLs. It rejects Cosmoexpert names and the old IP, remote Docker overrides, shared/external storage/network configuration, bind mounts, host networking, public PostgreSQL, unexpected services and mismatched credentials. Desktop release builds reject the known forbidden endpoint too.

These are deployment accident-prevention checks, not an OS sandbox against an administrator deliberately bypassing the helper. Raw Docker, manual SQL and existing older binaries can bypass repository checks. Naming checks cannot prove that a password was never used elsewhere: generate fresh secrets on the new VM. Provider-level ownership and exclusivity must be verified before writing the identity record. Never copy an old VM image, environment, database, Docker volume or SSH private key to establish the new installation.

## Remaining provisioning evidence

1. New VPS provider instance ID, public IPv4, confirmation it is exclusively AERA and not the old VM; separate AERA provider project/account and firewall where available. The current guard intentionally supports direct public IPv4 only (no proxy/CDN, NAT or IPv6 DNS).
2. Create dedicated system user `aera-deploy`, checkout `/srv/aera`, config `/etc/aera`; record actual `/etc/machine-id`. These are required future names, not claims that an account exists today.
3. Install only the NEW AERA public key for that user. Obtain SSH host fingerprint through the provider console and populate `known_hosts_aera`. Fill and review the inactive SSH template before using it with `ssh -F`; do not inherit unrelated global SSH identities/proxies.
4. New dedicated domain/API origin, A record pointing exclusively to the new IPv4, and TLS certificate on that VPS. Replace `aera-api.invalid` in the nginx template only after verification.
5. New PostgreSQL container and empty AERA volume/network on that VPS, DB/user `aera`, newly generated random password (at least 32 characters), fresh vault/auth secrets and AERA-only backup destination/account. Do not attach any existing/shared instance or data directory.
6. Complete `/etc/aera/isolation.json` from the checked-in template using provider-console evidence; root owns it and only root may write it. Populate `/etc/aera/aera.env` with new secrets, readable by the deploy account, not world-readable. Run the guarded deploy only after review of these concrete values.
7. Rebuild the desktop for the new verified HTTPS origin, then verify health SHA and the complete self-test wizard/sync/dashboard flow. Existing installed binaries were not rebuilt or changed in this audit.

## Local verification

`pnpm test:deploy-contract` covers isolated configuration, rejection cases, an unprovisioned-host refusal and mocked deployment health/SHA behavior. No tests contact a real database or remote server. Hosted CI remains opt-in; tests are also wired into the existing local foundation gate.
