# Security policy

## Supported versions

| Version | Status |
| --- | --- |
| 0.1.0 development build | Unreleased; fixes target the current source |
| Published releases | None verified yet |

Folvio is pre-1.0 and has not completed a production security review. The [acceptance checklist](ACCEPTANCE.md) records remaining validation.

## Reporting a vulnerability

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/momardia54/folvio/security/advisories/new). Private vulnerability reporting is enabled. Do not post exploit details, credentials or private collection links in public issues.

Include the affected version, reproduction steps, expected impact and a minimal example with secrets removed. No response-time guarantee is established for this unreleased project.

## Scope

The Worker in `src/`, frontend in `public/`, database migrations, upload authorization and default deployment configuration are in scope. Cloudflare's platform is maintained separately. Full administrator credentials and full-access API keys intentionally grant administrative authority; unauthorized elevation from a recipient session remains a security issue.

## Security model

- **One administrator.** `ADMIN_USERNAME` and `ADMIN_PASSWORD` are runtime secrets. Login compares SHA-256 digests with an equal-length comparison. There is no default account or first-visitor registration.
- **Administrator sessions.** Random tokens are stored as hashes in D1. Cookies are HttpOnly and SameSite=Strict, with Secure on HTTPS. Sessions expire after seven days; logout deletes the record. Changing administrator credentials invalidates existing sessions.
- **Login and unlock throttling.** Requests are counted per IP and endpoint category in a 15-minute window. More than 30 attempts are rejected, including successful attempts. There is no global distributed-attack limit.
- **API keys.** Stored as hashes and shown once. A key created now belongs to one workspace. It gets 404 for anything in another workspace, and 403 for API key management, creating, renaming or deleting workspaces, moving collections between workspaces, email settings and changing notification rules. Within its workspace it can manage collections, files, webhooks and read events. Keys created before workspaces existed have no workspace and keep full access; Folvio does not narrow them automatically. To replace one, create a workspace key, switch your integration to it, then delete the old key from **API keys** (the list shows which keys are full access). Revocation deletes the stored key. Password rotation does not revoke API keys; revoke those separately.
- **Stored secrets.** SMTP passwords and webhook signing secrets are encrypted with AES-GCM before they are stored, under a key derived from `SESSION_SECRET` (or `ADMIN_PASSWORD` if no session secret is set). Each value is bound to its owner, so a stored value cannot be swapped to another workspace or webhook. They are never returned by the API; webhook secrets are shown once, when created or replaced. If the signing secret changes they can no longer be read: the dashboard asks for the SMTP password again and offers a new webhook secret. Changing the SMTP server, port or username requires typing the password again, so a saved password cannot be redirected to another server.
- **Email.** Folvio authenticates to the mail server only after TLS is established (implicit TLS on 465, STARTTLS elsewhere). If a server does not offer STARTTLS it stops before sending the password. Addresses and subjects are checked for line breaks to prevent header injection, and email content is HTML-escaped. Clients' emails never contain file or folder names chosen by others, because recipients of one collection cannot see each other's files (a Request files email names the folder you selected). Emails load nothing remotely: the logo is attached to the message; the collection password is never emailed.
- **Webhooks.** Addresses must be public `https://` URLs without embedded credentials, on port 443 or 1024 and above, with a hostname containing a dot. IP addresses, `localhost`, and `.local`, `.internal`, `.localdomain` and `.home.arpa` names are rejected, and redirects are not followed. Requests carry `X-Folvio-Signature`, an HMAC-SHA256 over a timestamp and the body. Folvio does not resolve the hostname, so a public name that points to a private address is not detected; only add receivers you control or trust. Only the response status is stored, not the response body.
- **Events.** Events contain names and identifiers but never collection or link tokens, passwords, storage keys, recipient cookie IDs, SMTP passwords or email addresses. File and folder names are included, so a webhook receiver learns what your clients upload.
- **Collection access.** Public links contain random tokens. Optional collection passwords are stored as HMACs under the server secret. Recipient cookies contain a signed random browser identity tied to the collection's password value. Changing the collection password invalidates those cookies. Expiration is checked on recipient requests.
- **Folder authorization.** The server checks collection membership, inherited permissions and hidden ancestry. Recipients may create folders only where allowed and rename only their own when permitted. They cannot move/delete folders or edit permissions. Administrators retain full access.
- **Uploads.** A single database statement reserves bytes against collection and installation quotas. Pending uploads count toward those quotas. Every binary PUT checks the current authenticated caller, upload ownership, permitted directory, part number, expiration and exact byte length. The Worker streams the body into its R2 binding. Completion rechecks permissions and verifies stored size.
- **File access.** Keep R2 private. Administrator downloads require an authenticated session or API key on every request. Recipients list only their own uploads. Folder-link tokens expose only their selected subtree and are independently revocable.
- **Browser requests.** Mutation requests with a foreign Origin are rejected; requests without Origin remain supported for server API clients. Worker-handled responses include CSP, nosniff and no-referrer headers. Static assets receive equivalent security headers through `public/_headers`; live header delivery remains a deployment check.

## Known limitations

- Desktop/mobile browser and Cloudflare-emulator tests pass. Real browser-to-Worker-to-R2 uploads, including a 105 MiB file, now pass staging verification.
- Files are not scanned for malware, identified by magic bytes or stripped of metadata. Treat all received files as untrusted and scan them before opening. Only small raster images are previewed in the administrator dashboard; HTML and SVG previews are not supported.
- Recipient identity is tied to a browser cookie, not a verified person. Losing it loses access to that recipient's file listing and own-folder rename rights. The administrator retains access.
- Revoking access blocks subsequent requests, but an already-authorized request may still be transferring. Completion checks permissions again.
- D1 and R2 do not share a transaction. Interrupted operations can leave reservations or storage needing cleanup. Configure the R2 abort-incomplete-multipart lifecycle fallback and monitor it.
- Application quotas do not cap Cloudflare billing. Repeated authorized requests can consume operations. Other buckets and applications share account allowances.
- Collection password hashing uses HMAC to fit the low CPU budget, not a slow password KDF. Protect the signing secret and use strong collection passwords.
- There is no MFA, built-in backup/restore, or audited access history yet. Keys can be limited to a workspace but not to read-only access.
- Delivery through a real mail provider has not been verified. The SMTP client is tested against scripted servers and on the Workers emulator, not on Workers Free.
- Webhook delivery is at least once, and receivers must check the signature themselves. A webhook receiver sees every event it subscribes to, in clear apart from TLS.
- Anyone who can read your D1 database and knows `SESSION_SECRET` can read stored SMTP passwords and webhook secrets. Keep both protected.

## Deployment guidance

Use HTTPS, a unique administrator password and a random `SESSION_SECRET` of at least 32 characters. Keep secrets out of Git and build logs. Keep the R2 bucket private and bind it only to the Folvio Worker. No separate S3 credentials or bucket CORS are required.

Enable the incomplete-multipart lifecycle rule, monitor Cloudflare usage, and back up D1 and R2 together. Set collection passwords and expiration dates where appropriate. Revoke unused API keys. Revoke directory links and change collection passwords if access may have been compromised.

Account recovery uses `wrangler secret put ADMIN_USERNAME` and `wrangler secret put ADMIN_PASSWORD`; there is no email recovery flow. Rotate `SESSION_SECRET` if compromised. That also invalidates recipient signatures, requires resetting existing collection passwords because their HMACs use the old secret, and makes stored SMTP passwords and webhook secrets unreadable until you enter them again.
