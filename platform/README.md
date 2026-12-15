# Collabo platform console

This is a separate Node 24 service for a private HTTPS host. It is never started by the CRM deployment. There is no public signup, shared merchant login, email password reset or production default user. A discoverable WebAuthn credential with user verification is required every time. The first release reads operational data, tracks internal review flags, shows usage amounts and records staff actions. It does not change merchant access or billing, impersonate users, issue tax invoices or initiate payments.

## Provision in isolation

1. Build the reviewed revision independently of the API. Restrict the host and reverse proxy to trusted staff through a private network or identity-aware gateway. Configure the exact HTTPS origin `https://admin.collabo.store`, preserve Host and Origin, disable caching and request-body logging, rate-limit by trusted client IP and limit request sizes. Do not open a public listener on 5055. Avoid other web apps on this origin. Deploy a single instance with the provided Compose file. Mount a private state directory owned by UID 1000 with mode 0700 and a read-only secret directory containing only the report password and CA certificate. Never mount the CRM environment, source tree or Docker socket.
2. Provision a dedicated, unprivileged PostgreSQL login named `collabo_report` with no memberships or direct table rights. Restrict its network origin. Review inherited PUBLIC privileges including functions and schema creation. As the CRM database owner, review and apply `reporting.sql` once. It creates two restricted views in a new schema. No changes to merchant data or Prisma tables are required. Test the role on a copy first. The process refuses privileged roles and direct access to public tables at startup. Recheck after grants or schema changes. The reports include all non-deleted workspaces, including internal ones. Usage aggregates include historical bills, even for closed workspaces.
3. Provide REPORT_HOST, REPORT_PORT (default 5432) and REPORT_DB. Store the password at /etc/collabo-platform/report-password and trusted CA at /etc/collabo-platform/ca.crt. Create /var/lib/collabo-platform for local SQLite data. Run `docker compose -f private.compose.yml up -d --build` from this directory. Keep the state volume on encrypted local storage and back it up consistently. Protect and separately audit shell access. Local audit triggers are no substitute for an independent log sink under a host compromise.
4. Keep the existing customer deployment running during validation. Test merchant sign-in, billing continuity, the new staff login and a separately held recovery key before deploying the merchant cutover commit. The cutover removes the old administrative actions from the merchant application. End old support sessions first. Retain the ability to close the portal privately without re-enabling the old tab.

## Owner enrolment and access

Use a private interactive terminal. Run each command inside the console container via `docker compose -f private.compose.yml exec console node staff.mjs` followed by the arguments below.

- `invite owner-device owner` generates a single-use enrolment code valid for 10 minutes. Give it directly to the intended operator. Never put it into a ticket, URL or chat.
- At the private staff host, open Enrol and create the passkey. Confirm the exact device label and displayed fingerprint through a trusted independent channel. Compare it to `list`. Do not approve a value taken only from the server listing.
- `approve owner-device FINGERPRINT` activates that passkey within 10 minutes of registration. Approval itself creates no session. Verify a fresh sign-in. Repeat with a distinct recovery device. Prefer separately held hardware security keys with PIN. Synced passkeys with user verification are accepted. Hardware attestation is not enforced.
- `revoke owner-device` ends that credential and its sessions. Use a different label for a replacement. Each credential has a ten-minute idle timeout and a thirty-minute absolute limit. New sign-in invalidates the previous session for that credential. Revoke every label belonging to a departing staff member.
- Support sees counts and the directory. Finance additionally sees monthly usage and GST summaries. Only the owner can see the audit log and change review flags. Flags are separate from workspace entitlement and payment state.

## Tests

Run `npm ci --ignore-scripts` and `npm test`. For a disposable browser integration check run `python3 test/browser-check.py` with Playwright, Chromium and OpenSSL installed. Set CHROMIUM_PATH to use a specific local binary. This check uses synthetic data, a temporary localhost certificate and a virtual authenticator. It never enrols a production key.

Recorded usage is not a full revenue ledger. Leave collection, invoice issuance and filing disabled until verified charge, settlement and credit records reconcile against the correct supplier registration. This service receives no payment provider credentials.
