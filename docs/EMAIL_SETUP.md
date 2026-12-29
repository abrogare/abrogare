# Automated Email Transport Setup (Human & MCP Guide)

Abrogare can send statutory data-broker deletion emails over TLS-enforced **SMTP** and, over **IMAPS**, check for broker replies and save a copy of each sent letter in your Sent folder (with per-broker reply aliases, daily send caps, reply classification, and vault-only masked credentials).

> **Completely optional:** You can always use Abrogare's zero-credential **Copy / `mailto:`** mode without configuring SMTP or IMAP.

---

## 1. Choosing a Mail Host & Domain

We recommend using a **dedicated mailbox on a custom domain** solely for data-broker opt-outs, separate from your personal email:

| Provider | Built-in Preset | Per-Broker Alias Strategy | Notes |
| --- | --- | --- | --- |
| **Purelymail** *(recommended)* | `purelymail` (`smtp.purelymail.com:465` TLS / `imap.purelymail.com:993` IMAPS) | **Symbolic subaddress** (`optout_spokeo@example.net`) | Unlimited custom domains, scoped revocable App Passwords, password-keyed at-rest encryption when search indexing & password reset are disabled, and underscore subaddressing accepted by legacy broker forms that reject `+`. |
| **Migadu** | `migadu` (`smtp.migadu.com:465` TLS / `imap.migadu.com:993` IMAPS) | **Plus subaddress** (`optout+spokeo@example.net`) | Strong privacy posture; respect Migadu's daily send limits by keeping the daily cap conservative (`10–15/day`). |
| **Fastmail** | `fastmail` (`smtp.fastmail.com:465` TLS / `imap.fastmail.com:993` IMAPS) | **Plus subaddress** (`optout+spokeo@example.net`) | Use a scoped SMTP/IMAP App Password from Fastmail Security settings. |
| **Custom SMTP / IMAP** | `custom` | `none`, `plus_subaddress`, `symbolic_subaddress`, or `domain_prefix` | Requires Implicit TLS (`465`) or `STARTTLS` (`587`) and IMAPS (`993`). Plaintext SMTP/IMAP is rejected fail-closed. |

**Deliverability & address tips:**
- Prefer a legacy TLD (`.net`, `.org`, `.com`) over newer TLDs if spam filtering is a concern.
- Use a clean, letters-only mailbox local-part such as `optout@example.net` rather than corporate role addresses like `privacy@` or `admin@`.
- **Never** use registrar forwarding-only MX records (such as `fwd1.porkbun.com`) — automated SMTP sending and IMAPS reply polling require real mailbox MX records.

---

## 2. Provider Hardening & DNS Checklist (Purelymail Example)

Before configuring Abrogare, verify these DNS records on your domain (`example.net`):

1. **Ownership TXT:** `purelymail_ownership_proof=<token>`
2. **MX:** `@` → `mailserver.purelymail.com.` (priority `50`; remove any registrar forwarding MX rows)
3. **SPF TXT:** `@` → `v=spf1 include:_spf.purelymail.com ~all`
4. **DKIM CNAMEs:** `purelymail1._domainkey`, `purelymail2._domainkey`, `purelymail3._domainkey` → `key{1,2,3}.dkimroot.purelymail.com.`
5. **DMARC CNAME:** `_dmarc` → `dmarcroot.purelymail.com.` (or TXT `v=DMARC1; p=quarantine;`)

Recommended Purelymail account hardening:
- **Domain settings:** Enable **Symbolic subaddressing**; disable **Allow account reset**.
- **User (`optout@example.net`):** Disable **Password reset** and **Search indexing** (enables password-keyed at-rest encryption).
- **App Password:** Create a dedicated, revocable App Password named `abrogare` scoped to SMTP/IMAP — never enter your master login password into Abrogare.
- **Keep admin API keys out of Abrogare:** Mail-provider or DNS API keys belong in your password/secrets manager (e.g. Bitwarden Secrets Manager), never inside Abrogare's household vault.

---

## 3. Human Setup in the Web UI

Open **Settings → Automated Email Transport (SMTP / IMAP)**:

1. Select your **Mail Provider Preset** (e.g., **Purelymail**). Hosts, ports, TLS mode, default alias strategy, and daily send cap auto-fill automatically.
2. Enter your **SMTP / IMAP Username** and **Base From / Reply Address** (typically both `optout@example.net`).
3. Paste your scoped **App Password**.
4. Confirm your **Per-Broker Alias Strategy** using the live **Example for Spokeo** preview:
   - **Symbolic subaddress (`user_broker@domain`):** Best for Purelymail (requires Symbolic Subaddressing enabled on your domain). Leave **Alias Domain** blank to reuse your Base From domain.
   - **Plus subaddress (`user+broker@domain`):** Standard for Migadu and Fastmail; no extra DNS rules needed.
   - **Domain prefix (`prefix-broker@domain`):** Only for catch-all custom domains with a wildcard routing rule. Reveals the **Alias Prefix** field.
   - **None:** Reuses your Base From Address for every broker. Replies are then matched by reference, email thread, or the broker's domain only.
5. Leave **Auto-Confirm Domain-Verified Links** **OFF** while testing. When off, confirmation links from broker replies appear inside Abrogare for one-click manual review. Only enable auto-confirm once you trust your reply flow (it still restricts visits strictly to the broker's verified domain and blocks untrusted redirects).
6. Click **Test SMTP** and **Test IMAP**. Both render inline green/red verification banners directly beneath the buttons. **Test IMAP** also shows which Sent folder will be used.
7. Click **Save Settings** to encrypt and persist the configuration in your household vault (the test buttons only validate your draft).

When a broker's reply could be about more than one request, Abrogare changes nothing and asks **Which request is this reply about?** under **Needs You** on the Dashboard. Read the email in your mail app, then choose the request or **None of these**.

### Copies in your Sent folder

With IMAP set up, Abrogare saves a copy of each letter it sends in your Sent folder, about a minute after sending. If your provider has already saved one, Abrogare adds nothing.

- **Personal details:** these copies contain what the letter contains, such as your name, city, and state. They stay in your mailbox until you delete them.
- **The only change to your mailbox:** Abrogare never deletes, moves, or marks any mail, and it reads replies without marking them as read.
- **Which folder:** the one your provider marks for sent mail, or else one named `Sent`. If there is none, or more than one, no copy is saved.
- **Unclear sends:** if the mail server gives no clear answer, Abrogare looks for the letter in Sent. If it is there, the letter is recorded as sent. If not, Abrogare sends nothing and asks you.

---

## 4. AI Agent Setup via MCP (Zero-Secret-in-LLM-Context)

Abrogare exposes three MCP email setup & diagnostic tools while preserving the **zero-PII and zero-secret-in-LLM-context** guarantee (see [`docs/MCP.md`](./MCP.md)):

| Tool | Enabled by Default? | Purpose |
| --- | --- | --- |
| `abrogare_get_email_setup_status` | Yes (Tier 1) | Returns non-PII transport posture (preset, hosts/ports, TLS mode, alias strategy, boolean credential presence, `passwordSource`) plus an optional live MX/SPF/DKIM/DMARC `checkDns: true` check. Never echoes email addresses, domains, or passwords. |
| `abrogare_test_email_transport` | Yes (Tier 1, unlocked) | Runs live read-only SMTP and/or IMAPS connection verification and scrubs emails, credentials, and household PII from any server error message. |
| `abrogare_configure_email_transport` | **Opt-in only** (`ABROGARE_MCP_ALLOW_SETUP=1`) | Writes validated SMTP/IMAP transport settings into the encrypted vault using **reference-only** password binding. Raw plaintext password arguments are rejected fail-closed. |

### Binding the App Password Safely (Never Paste Secrets in Chat)

`abrogare_configure_email_transport` supports two zero-chat-secret password modes:

1. **Bitwarden Secrets Manager reference (`passwordSource: "bws"`, recommended for persistence):**
   Store the scoped App Password in Bitwarden Secrets Manager, pass `BWS_ACCESS_TOKEN` in the MCP server's environment, and have the agent pass only the secret's **UUID**:
   ```json
   {
     "providerPreset": "purelymail",
     "username": "optout@example.net",
     "fromAddress": "optout@example.net",
     "passwordSource": "bws",
     "bwsSecretId": "11111111-2222-4333-8444-555555555555"
   }
   ```
   Abrogare invokes `bws secret get <uuid> --output json` directly inside the local process and encrypts the password into the household vault — the secret never enters LLM context or MCP responses.

2. **Runtime environment variable (`passwordSource: "env"`):**
   Pass `ABROGARE_SMTP_PASSWORD` (and optionally `ABROGARE_IMAP_PASSWORD`) in the MCP / Web process environment and call `abrogare_configure_email_transport` with `"passwordSource": "env"`. Abrogare verifies the env var is present without writing any plaintext password into the vault file.

### Enabling Opt-In MCP Setup

Set `ABROGARE_MCP_ALLOW_SETUP=1` on the `abrogare-mcp` stdio process (or `@abrogare/web` server when `/mcp` is enabled) only while running initial setup, then unset it afterward so your MCP connection returns to strict read-only Tier 1 posture.
