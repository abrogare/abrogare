# Security Policy

## Reporting a Vulnerability

If you discover a security or privacy vulnerability in Abrogare — especially anything that could leak personal information (PII), weaken encryption at rest or in transit, bypass the search-first privacy-minimization gate, or expose credentials — **please do not open a public GitHub issue**.

Instead, report it privately via **GitHub Private Vulnerability Reporting** (under this repository's **Security → Advisories** tab).

Include as much detail as you safely can without attaching real personal data: affected package/file, reproduction steps with synthetic data (`@example.com`, fake names), and potential impact. We aim to acknowledge reports within **72 hours** and guarantee an initial maintainer response within **14 calendar days** (OpenSSF `[vulnerability_report_response]` / `OSPS-VM-01.01`).

We also publish an RFC 9116 security contact file at `https://abrogare.org/.well-known/security.txt`.

### Vulnerability Response Process (`[vulnerability_response_process]`) & Reporter Credit (`[vulnerability_report_credit]`)

1. **Intake & Acknowledgment (≤ 72 hours target, ≤ 14 calendar days guaranteed):** Maintainers review private GitHub Security Advisories, confirm receipt, and assign severity using CVSS v3.1 / privacy-impact triage.
2. **Reproduction & Coordinated Remediation:** Maintainers develop and verify a fix plus a regression test in the private advisory fork before public disclosure.
3. **Coordinated Disclosure & Release:** A patched SemVer release is published with a GitHub Security Advisory, CVE request (when applicable), and a `Security` entry in [`CHANGELOG.md`](./CHANGELOG.md).
4. **Reporter Credit:** Every reporter of a resolved vulnerability is credited by name or handle in the GitHub Security Advisory and [`CHANGELOG.md`](./CHANGELOG.md) unless they request anonymity.

## Supported Versions & End-of-Life Policy (`OSPS-DO-04.01`, `OSPS-DO-05.01`)

| Release Line | Supported | Security Updates |
|---|---|---|
| Latest SemVer release & `main` | Yes | Full security fixes, dependency patches, and CVE advisories |
| Previous releases / unmaintained tags | No (EOL) | Users must upgrade to the latest release or `ghcr.io/abrogare/abrogare:latest` |

When a release line reaches end-of-life or a major breaking release supersedes it, the status is updated here and announced in [`CHANGELOG.md`](./CHANGELOG.md) and GitHub Releases.

## Vulnerability Remediation Thresholds & SLAs (`OSPS-VM-05.01..06.02`)

- **Critical / High vulnerabilities** in Abrogare code or production dependencies: prioritized for immediate patch and release; CI blocks merge/publish on any fixed HIGH or CRITICAL container library CVE (Trivy) and any MODERATE+ production npm CVE (`npm audit --omit=dev --audit-level=moderate`).
- **Medium / Moderate publicly known vulnerabilities:** remediated within **≤ 60 days** (OpenSSF `[vulnerabilities_fixed_60_days]`).
- **Static & dynamic analysis findings (CodeQL, Semgrep, OpenSSF Scorecard, zizmor, `fast-check` fuzzing):** every confirmed exploitable finding is fixed before release; verified non-exploitable alerts are documented and dismissed with an auditable rationale per `OSPS-VM-06.02`.

## Dependency Selection, Tracking & Secrets Policy (`OSPS-DO-06.01`, `OSPS-BR-07.02`)

- **Dependency selection:** New runtime dependencies must be actively maintained, OSI/FSF-compatible with AGPL-3.0-only, free of known unpatched CVEs, and checked against our zero-telemetry / zero-paid-CAPTCHA-farm policy. All ecosystems (`npm`, `github-actions`, `docker`, `cargo`) are tracked via lockfiles and weekly `.github/dependabot.yml` updates with a 7-day cooldown.
- **Secrets management:** Production secrets, vault passphrases, email credentials, and API keys are never committed to source control, CI logs, or container images. Runtime secrets live exclusively in the local AES-256-GCM vault or Bitwarden Secrets Manager (`BWS_ACCESS_TOKEN`). GitHub Secret Scanning with push protection and full-history Gitleaks scans prevent credential leaks.

## Scope

The entire Abrogare codebase is in scope, with highest priority on:

- `packages/core` — household PII store encryption (`AES-256-GCM` + `scrypt`), Bitwarden Secrets Manager (`bws`) integration, search-first privacy-minimization gate (`engine.ts`), candidate matcher, built-in `patchright` solver SSRF & isolation controls, SMTP/IMAPS email deletion engine, and non-PII `.runs.jsonl` log scrubber.
- `apps/web` — HTTPS/TLS auto-provisioning, session cookie & inactivity auto-lock lifecycle, CSRF/Origin/CSP headers, brute-force unlock throttling, and vault settings masking.
- Container & CI supply chain — `Dockerfile`, `compose.yml`, and `.github/workflows/`.

See [THREAT_MODEL.md](./THREAT_MODEL.md) and [docs/SECURITY_BENCHMARKS.md](./docs/SECURITY_BENCHMARKS.md) for our threat model, anti-bot policy, and CIS Docker / DISA ASD STIG hardening matrix.

## Out of Scope

- Anti-bot / CAPTCHA defenses operated by third-party data brokers themselves (brokers actively block automation; Abrogare intentionally fails closed on unresolved challenges and never uses paid third-party CAPTCHA-solving APIs).
- Denial of service against third-party broker websites (please never test against real broker endpoints in ways that exceed normal single-user traffic).
- Compromise of the host machine where the user stores their own passphrase, `BWS_ACCESS_TOKEN`, or unlocked browser session.

## Security Practices & Automated CI Gates

Every pull request and push to `main` is gated by:

- **Strict local + CI verification (`npm run verify`):** TypeScript strict build + typecheck, 69-rule Rslint (`@rslint/core`), Vitest unit/integration suite, and frontend syntax validation.
- **Deterministic repo-hygiene & architecture tests:** Fails CI if hardcoded secrets, non-synthetic emails, real PII patterns, unpinned GitHub Action references, or banned third-party CAPTCHA dependencies appear anywhere in the repo.
- **Dependency vulnerability scanning:** `npm audit --omit=dev --audit-level=moderate` plus automated Dependabot version and security updates across `npm`, `github-actions`, `docker`, and `cargo`.
- **Secret history scanning:** Pinned Gitleaks (`v8.30.1`, SHA-256 verified) across full git history plus GitHub Secret Scanning and Push Protection.
- **Static analysis (SAST) & supply-chain audits:** Semgrep OSS (`p/typescript`, `p/nodejs`, `p/security-audit`), GitHub CodeQL (`javascript-typescript` + `actions`), `actionlint`, `zizmor`, and **OpenSSF Scorecard** on `main` and pull requests.
- **Advisory third-party review:** CodeRabbit AI review (`.coderabbit.yaml`, with Gitleaks and Presidio PII detection enabled) and SonarQube Cloud automatic analysis (`.sonarcloud.properties`) on pull requests. CodeRabbit skips PRs that change only excluded paths (lockfiles, captured fixtures, vendored or generated files). Their findings get triaged like any other scanner finding, but they are not required merge gates.
- **Dynamic & property-based security fuzzing:** `fast-check` fuzzing suite (`packages/core/src/security-fuzz.test.ts`) exercising confirmation-link SSRF checks, solver URL validation, anti-enrichment invariants, E2EE sync envelope validation, and HTML parsers.
- **Container & desktop release provenance:** Pinned Trivy (`v0.77.0`) library CVE gate, CIS-hardened runtime smoke tests (`USER pwuser`, `--cap-drop=ALL`, `--read-only`, `--security-opt=no-new-privileges:true`, verified default HTTPS), **SLSA build provenance attestations** (`actions/attest-build-provenance`), **CycloneDX SBOM attestations** (`actions/attest-sbom`), **keyless Sigstore Cosign signatures** on every published GHCR digest, and **`SHA256SUMS.txt`** manifests on every native Tauri desktop installer bundle.

### Verifying Published Releases & GHCR Images (`OSPS-DO-03.01`, `OSPS-DO-03.02`)

```bash
# 1. Verify GitHub SLSA build provenance attestation on GHCR
gh attestation verify oci://ghcr.io/abrogare/abrogare:latest --owner abrogare

# 2. Verify CycloneDX SBOM attestation on GHCR
gh attestation verify oci://ghcr.io/abrogare/abrogare:latest \
  --owner abrogare \
  --predicate-type https://cyclonedx.org/bom

# 3. Verify keyless Sigstore Cosign signature (OIDC + Rekor)
cosign verify ghcr.io/abrogare/abrogare:latest \
  --certificate-identity-regexp='^https://github\.com/abrogare/abrogare/\.github/workflows/publish-ghcr\.yml@refs/(heads/main|tags/v.*)$' \
  --certificate-oidc-issuer='https://token.actions.githubusercontent.com'

# 4. Verify GitHub Release source archive & SHA256SUMS.txt keyless Cosign signatures + SLSA provenance
cosign verify-blob SHA256SUMS.txt \
  --bundle SHA256SUMS.txt.sigstore.json \
  --certificate-identity-regexp='^https://github\.com/abrogare/abrogare/\.github/workflows/release\.yml@refs/heads/main$' \
  --certificate-oidc-issuer='https://token.actions.githubusercontent.com'
gh attestation verify abrogare-v0.1.0-source.tar.gz --owner abrogare
sha256sum -c SHA256SUMS.txt
```

## Release signing & verification status

Official Abrogare releases built from automated GitHub Actions workflows in this repository ship with the following cryptographic verification artifacts:

- **In-app desktop updates (`latest.json`):** verified with **Tauri Ed25519 minisign** signatures before installation.
- **Release checksums & source archives:** `SHA256SUMS.txt` and source tarballs are signed with **keyless Sigstore Cosign** (`*.sigstore.json`) and accompanied by **SLSA Build Provenance** (`*.intoto.jsonl`).
- **Container images (`ghcr.io/abrogare/abrogare`):** multi-arch (`amd64` + `arm64`) OCI digests are signed with **keyless Sigstore Cosign** and attested with **SLSA Build Provenance** and a **CycloneDX SBOM**.
- **Windows Authenticode & macOS notarization:** desktop installers are **not yet Authenticode-signed or Apple-notarized**, so Windows Defender SmartScreen and macOS Gatekeeper may show an unknown-publisher warning on first browser download. Verify downloaded installers against the Cosign-signed `SHA256SUMS.txt` before running them.

### Privacy & network egress policy

Abrogare will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

Specifically, Abrogare has **zero telemetry**, **zero analytics**, **zero crash reporting**, and **zero central Abrogare servers**. Outbound network connections occur exclusively when explicitly configured or initiated by the user:
- Broker search, verification, and opt-out requests to public data-broker websites or official state registries (user-triggered or via the user's opt-in local re-check schedule).
- Deletion request emails, reply checks, and copies of sent letters in the user's own Sent folder, via the user's own configured TLS SMTP/IMAPS mail server. The copies contain the personal details in the letter.
- Optional end-to-end encrypted vault backups to the user's own configured WebDAV or S3-compatible storage.
- Explicit user-initiated update checks against `github.com/abrogare/abrogare` and `api.github.com` when the user clicks **Check for Updates**.

See [`docs/ASSURANCE_CASE.md`](./docs/ASSURANCE_CASE.md) for Abrogare's structured security assurance case and [`docs/OPENSSF_COMPLIANCE.md`](./docs/OPENSSF_COMPLIANCE.md) for the full OpenSSF Best Practices & OSPS Baseline compliance matrix.
