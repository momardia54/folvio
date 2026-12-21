# REST API

Base URL: `https://YOUR-WORKER/api`. JSON requests and responses. Errors have `{ "error": "message" }` with a non-2xx status. Admin calls use the login cookie or `Authorization: Bearer fv_…`. Create/revoke keys in the dashboard. Browser mutation requests must be same-origin. See [API keys and workspaces](#api-keys-and-workspaces) for what a key may do.

| Method | Path | Purpose |
|---|---|---|
| GET, POST, DELETE | `/session` | Session status, username/password login, logout |
| GET, POST | `/keys` | List keys (`?workspace=ID` also hides other workspaces' keys); create with `{name, workspace?}` (secret returned once) |
| DELETE | `/keys/:id` | Revoke key |
| GET, POST | `/collections` | Cursor list of one workspace (`?workspace=ID`, default `default`); create collection (`workspace` in the body) |
| GET, PATCH | `/collections/:id` | Read collection/tree; update settings, `clients`, `workspace` |
| POST | `/collections/:id/requests` | Email the upload link to clients |
| POST | `/collections/:id/folders` | Create `{name,parent:null\|folderId}` |
| PATCH | `/collections/:id/folders/:folder` | Rename, move, permission overrides |
| DELETE | `/collections/:id/folders/:folder` | Delete empty folder; nonempty returns 409 |
| GET | `/collections/:id/files?folder=ID&after=ID` | List files; omit folder for root |
| GET, PATCH, DELETE | `/collections/:id/files/:file` | Get authenticated download URL; rename/move with `{name,folder}`; delete |
| GET | `/collections/:id/files/:file?download=1` | Stream the attachment through the Worker; authentication required |
| GET | `/collections/:id/files/:file?preview=1` | Admin-only raster preview, up to 10 MB |
| GET, POST | `/collections/:id/links` | List folder links; create with `{folder}` |
| DELETE | `/collections/:id/links/:token` | Revoke a folder link |
| POST | `/collections/:id/uploads` | Reserve and initialize `{name,size,folder}` |
| POST | `/collections/:id/uploads/:upload/part` | Prepare `{part:1}`; returns same-origin `{url,size}` |
| PUT | `/collections/:id/uploads/:upload/part?part=1` | Stream binary part of exactly the expected Content-Length; returns `{partNumber,etag}` |
| POST | `/collections/:id/uploads/:upload/complete` | Verify `{parts:[{partNumber:1,etag:"…"}]}` |
| DELETE | `/collections/:id/uploads/:upload` | Abort pending upload |
| POST | `/share/:token/open` | Open with `{password:"…"}` or `{}`; sets recipient cookie |

Recipient endpoints use `/share/:token` instead of `/collections/:id`, with the cookie from `open`. Supported: GET collection/tree/files, permitted folder POST/PATCH, upload POST/part/complete/abort. Administrator file download/delete and collection settings are unavailable. Recipients can only list their own uploaded files.

Collection creation requires `name`. Optional: `workspace` (ID, see below), `clients` (list of up to 20 email addresses), `description`, `password`, `expires` (Unix milliseconds or null), `quota`, `max_file` (bytes), `upload` (default true), `create_folder` (default false), `rename_own` (default false). PATCH preserves omitted fields; password `""` removes it. Changing settings leaves the public token unchanged.

Folder PATCH accepts `name`, `parent`, `hidden` (boolean), and `upload`, `create_folder`, `rename_own` (boolean or null to inherit). Hidden ancestors always win. Recipients may PATCH only `name`, only on their own folder and only when authorized. Admin calls bypass recipient permissions.

Lists return up to 51 records. Display the first 50; if there is a 51st, request the next page with `after` equal to record 50's ID. Ordering is lexicographic ID order. IDs are opaque, not chronological.

Upload flow: initialize → prepare each part → PUT the exact returned size to the **Folvio Worker URL**, retaining authentication → collect each JSON `{partNumber,etag}` → complete with consecutive ordered parts. Initialization returns `id`, `parts` and `part_size` (16 MiB). The Worker streams request bodies into its R2 binding. Browser Blob requests set Content-Length automatically; server clients must provide it. JSON requests are capped at 32 KB; binary requests at 16 MiB. Reservations expire in one hour. Every request checks current access; URLs alone grant no authority. Completion is idempotent after success. Cancel only pending uploads; delete completed files through the file endpoint.

Folder links use the same `/share/:token` routes and collection password/expiry. Their visible tree and permitted operations are restricted to the selected directory and descendants. Omitting a destination means the scoped directory. Responses do not disclose the collection-wide token. Revocation immediately prevents further link access. Administrators can create several independent links per folder and revoke them with DELETE.

Example:

```js
const response = await fetch(`${origin}/api/collections`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'Harbor Studio', create_folder: false })
});
const { id, token } = await response.json();
// Public URL: `${origin}/s/${token}`
```


## API keys and workspaces

A workspace is a company or client group with its own collections, email settings, notification rules, webhooks, keys and events. `default` exists on every installation and holds everything created before workspaces were added. IDs are opaque strings.

**Key types**

- A key created now belongs to one workspace: `POST /keys` with `{name, workspace}`, or `default` when `workspace` is omitted (workspace keys cannot call `/keys` at all). The response is `{id, key, workspace}`; the key is shown once.
- A key created before workspaces existed has no workspace (`workspace: null` in `GET /keys`) and keeps full access to every workspace. Replace it with workspace keys when you can.
- The login session has full access.

**What a workspace key can do** inside its own workspace: collections and everything below them (folders, files, links, uploads, requests), `GET /workspaces` (returns only its own), `GET /workspaces/:id`, notifications (read only), webhooks (all routes), events and deliveries (including retry).

**What a workspace key cannot do** (403): `/keys` (any method), `POST /workspaces`, `PATCH` or `DELETE /workspaces/:id`, `/workspaces/:id/smtp` (including `GET` and the test), `PUT /workspaces/:id/notifications`, and moving a collection with `workspace` in `PATCH /collections/:id`. Anything belonging to another workspace returns 404: a collection ID, `?workspace=` for another workspace, or `/workspaces/OTHER/...`.

`GET /collections` and `POST /collections` without `workspace` use the key's workspace, or `default` for a full-access key or session. A full-access key must pass `?workspace=ID` to list another workspace's collections.

## Workspaces

| Method | Path | Notes |
|---|---|---|
| GET | `/workspaces` | `[{id, name, notify_emails, origin, created}]`, up to 100 |
| POST | `/workspaces` | `{name}`; returns `201 {id}`. At most 50 workspaces. Full access only. New workspaces notify the team about `file.uploaded`, `collection.expiring` and `quota.reached`, and clients about `collection.created` |
| GET | `/workspaces/:id` | One workspace |
| PATCH | `/workspaces/:id` | Any of `name`, `notify_emails` (up to 10 addresses), `origin` (public address such as `https://files.example.com`, or null) |
| DELETE | `/workspaces/:id` | Only when it has no collections (409 otherwise). Never `default`. Removes its events and keys too |

`origin` is the base of links in emails. It is also saved by the SMTP settings call.

## Email settings

Full access only.

| Method | Path | Notes |
|---|---|---|
| GET | `/workspaces/:id/smtp` | `null` if unset, else `{host, port, username, from_name, from_email, reply_to, password_set, password_readable}`. The password is never returned. `password_readable: false` means the saved password cannot be decrypted (the signing secret changed); enter it again |
| PUT | `/workspaces/:id/smtp` | `{host, port, username, password, from_name, from_email, reply_to?, origin?}`. Port 25 is rejected. Leave `password` empty to keep the saved one, but only if `host`, `port` and `username` are unchanged |
| DELETE | `/workspaces/:id/smtp` | Removes the settings |
| POST | `/workspaces/:id/smtp/test` | `{to}`; sends one message. `200 {ok:true}`, or `502 {error}` with the mail server's message. `409` if nothing is saved |

Ports 465 (TLS) and 587 or others (STARTTLS) work. If the server does not offer STARTTLS, Folvio stops before authenticating and says so.

## Notifications

| Method | Path | Notes |
|---|---|---|
| GET | `/workspaces/:id/notifications` | One row per event type: `{event, label, team, client, client_allowed}` |
| PUT | `/workspaces/:id/notifications` | `{rules:[{event, team, client}]}`. Rules you omit are unchanged. `client: true` is accepted only where `client_allowed` is true (`collection.created`, `file.uploaded`, `collection.expiring`, `collection.expired`, `quota.reached`); the PUT returns the full list. Full access only |

Team mail goes to the workspace's `notify_emails`. Client mail goes to the collection's `clients`. `collection.created` reaches the addresses given when the collection is created; for addresses added later, use a file request. Client mail says how many files arrived and never lists names. Several `file.uploaded` events in the same collection wait until two minutes pass without a new one (at most 15 minutes) and send as one email.

## Requesting files

`POST /collections/:id/requests` with optional `to` (list of addresses; default is the collection's `clients`, at most 20), `folder` (a folder ID; default is the whole collection) and `message` (text up to 2,000 characters). Returns `201 {queued: N}`. Errors: 400 without recipients or if uploads are not allowed in that folder; 409 if the collection has expired or the workspace has no email settings.

For a folder it uses that folder's newest link, creating one if needed. The email contains the upload link and the message, never the collection password. One `file.requested` event is published.

## Webhooks

| Method | Path | Notes |
|---|---|---|
| GET | `/workspaces/:id/webhooks` | `[{id, url, events, enabled, created}]` |
| POST | `/workspaces/:id/webhooks` | `{url, events}`; returns `201 {id, secret}`. The secret (`whsec_…`) is shown once. Up to 20 per workspace |
| PATCH | `/workspaces/:id/webhooks/:hook` | Any of `url`, `events`, `enabled` |
| DELETE | `/workspaces/:id/webhooks/:hook` | |
| POST | `/workspaces/:id/webhooks/:hook/secret` | Replaces the secret; returns `{secret}` once |
| POST | `/workspaces/:id/webhooks/:hook/test` | Sends a `webhook.test` event now. `{ok:true, status}` or `502 {error}` |

`events` is a list of types from the catalogue below, or `["*"]` alone for everything. The URL must be `https://`, have no username or password, use port 443 or a port from 1024, and have a real hostname with a dot. IP addresses, `localhost`, and names ending in `.local`, `.internal`, `.localdomain` or `.home.arpa` are rejected. Folvio does not check where a public hostname points.

**Request sent to your URL:** `POST` with a JSON body, 10 second timeout, redirects not followed.

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `Folvio-Webhook/1` |
| `X-Folvio-Event` | event type |
| `X-Folvio-Event-Id` | event ID (the same on every retry) |
| `X-Folvio-Delivery` | delivery ID, one per webhook and event |
| `X-Folvio-Signature` | `t=UNIX_SECONDS,v1=HEX` |

`v1` is the lowercase hex HMAC-SHA256, keyed with the webhook secret (the full `whsec_…` string), of `t + "." + raw body`. Compute it from the raw bytes you received, and reject timestamps far from the current time. Example in the README.

**Responses.** Any 2xx is success. Anything else, a timeout or a connection error is a failure. `410` is final and is not retried automatically.

**Retries.** There are up to 6 attempts. After failed attempts 1 to 5 Folvio waits 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours; after the sixth it gives up and the delivery shows as failed. Retries are driven by the scheduled job, so they can run up to two minutes late. A failed delivery can be retried manually (see Deliveries). Delivery is **at least once**: the same event can arrive more than once, for example after a timeout where your server had already processed it. Deduplicate on the event `id`. Events can arrive out of order; compare `created`.

## Events

`GET /workspaces/:id/events`

| Parameter | Meaning |
|---|---|
| `limit` | 1 to 100, default 50 |
| `type` | One event type |
| `after` | Cursor: return events after this one, oldest first (default order) |
| `order=desc`, `before` | Newest first; `before` is the cursor for the next older page |

Response: `{events: [...], next}`. Each event is the envelope below plus `seq`. `next` is the last `seq` returned (or the cursor you sent if the page was empty, or null if you sent none). To follow new events, store `next` and send it as `after`. Cursors are integers; `after=0` starts from the oldest event kept.

Events are kept for 30 days.

**Envelope** (events API and webhooks):

```json
{
  "id": "evt_9f2c0a41d7b3e86a5c10b2f4",
  "type": "file.uploaded",
  "created": 1790000000000,
  "workspace": "default",
  "collection": { "id": "7c1f…", "name": "Harbor Studio" },
  "actor": "recipient",
  "data": { "file": { "id": "…", "name": "logo.png", "size": 48210, "folder": "…" } }
}
```

`created` is Unix milliseconds. `actor` is `admin`, `api` (a key), `recipient` (a person using a share link) or `system` (scheduled events). `collection` is null only for `webhook.test`. IDs in `folder` are folder IDs; `null` means the collection's top level.

**Catalogue**

| Type | When | `data` |
|---|---|---|
| `collection.created` | Collection created | `{}` |
| `collection.updated` | Settings changed | `{changed: [field names]}`; `password` appears as a name, never a value |
| `collection.expiring` | Within 24 hours of expiry, once | `{expires}` (ms) |
| `collection.expired` | After expiry, once | `{expires}` |
| `folder.created` | Folder created | `{folder: {id, name, parent}}` |
| `folder.updated` | Renamed, moved or permissions changed | `{folder: {id, name, parent}, previous: {name, parent}}` |
| `folder.deleted` | Empty folder deleted | `{folder: {id, name}}` |
| `link.created` | Folder link created | `{folder}` (folder ID) |
| `link.revoked` | Folder link revoked | `{folder}` |
| `link.opened` | A recipient opens a link for the first time in their browser | `{folder}` (ID, or null for the whole collection) |
| `file.requested` | Request email queued | `{folder, recipients}` (count, not addresses) |
| `file.uploaded` | Upload completed | `{file: {id, name, size, folder}}` |
| `file.updated` | File renamed or moved | `{file: {id, name, folder}, previous: {name, folder}}` |
| `file.deleted` | File deleted | `{file: {id, name, size, folder}}` |
| `quota.reached` | An upload was refused because storage is full | `{requested}` (bytes). At most once per collection per UTC day |
| `webhook.test` | Test button (webhooks only, not stored) | `{}` |

Events never contain collection tokens, link tokens, passwords, storage keys, recipient cookie IDs or email addresses. File and folder names are included, so treat webhook receivers as trusted.

A change that is rejected, or a repeat of a request that already took effect, publishes nothing. Completing one upload several times publishes one `file.uploaded`.

## Deliveries

`GET /workspaces/:id/deliveries?state=pending|sending|done|failed&before=CURSOR` returns `{deliveries, next}`, newest first, 50 per page; pass `next` as `before`. Each row: `{id, event, type, kind, audience, target, count, state, attempts, due, error, created, updated}`. `kind` is `email` or `webhook`; `audience` is `team`, `client`, `request` or `webhook`; `target` is an email address or a webhook ID. `count` is the number of uploads folded into one grouped email.

`POST /workspaces/:id/deliveries/:delivery/retry` puts a failed delivery back in the queue with a fresh attempt count (409 if it is not failed, 404 if unknown). Deliveries are kept for 30 days after they finish.
