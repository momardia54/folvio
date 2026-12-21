# Architecture and costs

Reviewed against Cloudflare documentation on 2026-11-04. Allowances are account-wide and can change.

| Service | Free allowance / constraint | Folvio use |
|---|---|---|
| Workers Free | 100,000 requests/day, 10 ms CPU per invocation, 128 MB memory, 50 subrequests | Small JSON authorization and metadata operations; static frontend assets; a cron every 2 minutes (about 720 runs a day) and a quick delivery attempt after each change |
| D1 Free | 5 million rows read/day, 100,000 rows written/day, 5 GB account storage; 500 MB maximum per database | Indexed metadata, sessions and keys; no binary data |
| R2 Standard | 10 GB-month storage, 1 million Class A and 10 million Class B operations/month; free Internet egress | Private file objects and multipart parts |

Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

Workers/D1 free limits can stop requests when exhausted. R2 is metered beyond its allowance; its free allowance is **not a billing cap**. Standard storage is required: Infrequent Access has different fees and no equivalent free allowance. Billing activation/payment details can be required for R2. A paid Workers subscription, Queues, Durable Objects or external authentication is not needed. Email is optional and needs an SMTP server you provide; Folvio does not include an email service.

## Upload safety and quota accounting

The browser uploads through Folvio's Worker using its native R2 binding. JSON bodies are limited to 32 KB, while binary multipart bodies are limited to 16 MiB. Each binary request is streamed directly to R2 without calling arrayBuffer(), text() or formData() on file contents. Parts stay below Cloudflare Free's 100 MB request-body limit. Files up to 2 GB are split into sequential parts; upload reservations last one hour.

A single SQLite INSERT…SELECT atomically checks collection and installation usage before reserving bytes. Pending uploads count toward quota. Each part request authenticates the caller and checks ownership, folder permissions, expiration, part number and exact Content-Length. R2 consumes the fixed-length HTTP stream; completion verifies the final stored size. Permission revocation blocks subsequent parts and completion. In-flight requests may already be transferring.

Cleanup, which runs in the first scheduled run of each hour, handles at most five expired uploads per invocation, after a ten-minute grace period, plus bounded expired authentication records. The deployment script adds a one-day abort-incomplete-multipart lifecycle fallback. Downloads stream from R2 through an authenticated administrator endpoint. No S3 credentials, public bucket, or cross-origin browser upload setup is required.

See [R2 Workers multipart API](https://developers.cloudflare.com/r2/api/workers/workers-multipart-usage/) and [lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/).

## Practical capacity

Defaults: 8 GB installation quota, 1 GB per collection, 100 MB per file, 200 folders per collection, fewer than 20 hierarchy levels. Empty files are rejected. File and collection lists use 50-record cursor pages with a 51st lookahead record. Folder trees are bounded to 200 entries. Quota totals use indexed metadata scans; this design targets modest collections rather than millions of file records. No content transforms, virus scans, ZIP generation, server-side rendering or per-file background polling run inside Workers.

An 8 GB application quota leaves some room under R2's allowance, but other buckets, multipart retention, and account-wide usage may consume that room. Lower STORAGE_LIMIT_BYTES when sharing an account. Authenticated retries consume Worker requests and R2 operations even though stored bytes remain bounded. There is no absolute R2 spending guarantee.

Monitor Workers requests/CPU/errors, D1 rows read/written/storage, and R2 storage/Class A/Class B metrics in Cloudflare. Set available usage/billing notifications. Use a dedicated private bucket, short expiration dates and collection passwords for sensitive links. Delete collected files when no longer needed. Revoke unused API keys. Avoid public distribution of collection links and avoid unauthenticated third-party hotlinking. Stop uploads by setting collection upload permission off (also deny any folder overrides). Folder-specific links can be revoked independently.

## Security boundaries

One administrator per installation. API keys are stored only as hashes; new keys are limited to one workspace and keys from before workspaces keep full access (see SECURITY.md). Cookies are HttpOnly, SameSite=Strict and Secure on HTTPS. Recipient identity is a signed random browser cookie tied to the collection password; changing that password invalidates recipient access cookies. Losing a cookie loses own-folder rename rights and the recipient's file listing; the administrator retains access. Recipient cookies last seven days; collection expiration is checked on every request.

Collection passwords use a server-secret HMAC, avoiding expensive password derivation in the 10 ms CPU budget. Protect the session secret and use strong collection passwords. Login/unlock attempts have a D1-backed fixed-window limit. D1 and R2 are not transactionally coupled; interrupted uploads retain reservations and are cleaned later. Files download as authenticated attachments. Admin-only previews support small raster formats with explicit image types; HTML and SVG are not previewed. No antivirus scanning is performed.

A real 105 MiB transfer through the Worker has passed staging verification. CPU measurements and validation scope are recorded in ACCEPTANCE.md; a small sample does not guarantee capacity for arbitrary traffic.

## File management and directory links

The administrator can rename and move completed files without rewriting their object contents. Grid/list views, previews, search of loaded pages and selected-file operations use the same authenticated API. Selected-file operations run sequentially to keep requests bounded. Folder-specific links have their own random tokens and are restricted server-side to that directory tree. The parent collection token is never returned to a scoped recipient.

## Events, delivery and the scheduled job

Every action that matters publishes an event: the Worker inserts a row in `events` in the same D1 batch as the change itself, placed before the change and with the same guard (the revision check, or `state='completing'` for uploads). A request that is rejected, stale or repeated therefore publishes nothing, and one that succeeds always publishes exactly one event. Events are the single source for the events API, email and webhooks. They are kept for 30 days; the hourly purge deletes older, already processed events and finished deliveries, up to 1,000 of each per run.

**Outbox and fan-out.** A dispatch pass first fans out the oldest 50 undispatched events (one batch of set-based `INSERT … SELECT` statements): each event becomes one `deliveries` row per enabled webhook that subscribes to it, per team address and per client address that the notification rules select. The events are marked dispatched in that same atomic batch, so overlapping or interrupted passes cannot create a delivery twice.

**Grouping.** `file.uploaded` email deliveries share a `group_key` (workspace, collection, audience, address). Each new upload upserts into the open group: it increments `count`, appends up to 20 file names (team mail only) and moves `due` to two minutes after the latest upload, capped at 15 minutes after the first. Forty files in a row therefore make one email, a few minutes after the last. Webhooks are never grouped; each file fires its own.

**Lease and retry.** A delivery is claimed with one `UPDATE … RETURNING` that sets `state='sending'` and a five-minute lease, so two overlapping invocations cannot send the same row. If a Worker dies mid-send the lease expires and the next run claims it again; that attempt counts. Results are written back only while the lease still matches. After a failure the delivery waits 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours; the sixth failed attempt, a permanent error (an authentication failure, an HTTP 410, an unreadable secret) or a deleted target marks it failed. The dashboard lists failures and can retry them. Delivery is at least once, so webhook receivers should deduplicate on the event ID.

**Triggers.**

| Trigger | Work |
|---|---|
| After a successful change request | Up to 3 deliveries, started with `ctx.waitUntil` after the response. Uploads of file parts and the SMTP test do not trigger it |
| Cron, every 2 minutes (`*/2 * * * *`) | Up to 15 deliveries; every 10 minutes also publish `collection.expiring` and `.expired` |
| Cron at minute 0 | Cleanup of abandoned uploads and old sessions, purge, scheduling of expiry events, then up to 5 deliveries |

An idle run costs two small indexed queries. At 720 runs a day the cron adds under 1% to the 100,000 daily Workers requests and a few thousand D1 reads, assuming Cloudflare counts scheduled invocations as requests. Changing a cron schedule needs a deploy; updating the source without deploying leaves the old (hourly) schedule in place and events then wait up to an hour.

**Limits per invocation.** Workers Free allows 50 subrequests per invocation, and every D1 or R2 call and every outbound fetch or socket counts. A pass costs about 3 to 8 fixed calls (fan-out, claim and loading related rows) plus about 2 per delivery (the send and the result write), so 15 deliveries stay well under 50, and the post-request limit of 3 leaves room for the request's own calls. Deliveries run 4 at a time, below the 6 simultaneous connections allowed, with a 10 second timeout for webhooks and 15 seconds for email, within the 30 seconds that `waitUntil` allows after a response. These are design budgets; they were not measured on Workers Free.

**Throughput and bursts.** Sustained capacity is about 15 deliveries per 2 minutes (about 450 an hour) plus 3 per change request. Recording events is not limited by this, and the events API is always current. In a burst, such as many files uploaded at once to a workspace with a webhook, email stays at one message but webhooks queue, and drain at the rate above: 100 files take roughly 13 minutes to reach one webhook. Nothing is dropped. A receiver that is down delays only its own deliveries after their retry times. Only 50 events are fanned out per pass, which is above the delivery rate, so fan-out is not the bottleneck.

**Email transport.** SMTP is spoken directly from the Worker over `cloudflare:sockets`: implicit TLS on port 465 or STARTTLS otherwise, and the password is sent only after TLS. Port 25 is blocked by Cloudflare and by Folvio, and SMTP servers on Cloudflare IP addresses are not reachable from Workers. A message costs one socket connection. Real delivery through a provider has not been verified yet.
