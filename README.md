<p align="center"><img src="public/favicon.svg" alt="Folvio logo" width="88" height="88"></p>

<h1 align="center">Folvio</h1>

<p align="center">
  Self-hosted file collections on Cloudflare Workers, D1 and R2.<br>
  Prepare the folders. Share a link. Receive every file in the right place.
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-0.1.0-6e77f0">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-lightgrey">
  <a href="https://github.com/sponsors/momardia54"><img alt="Sponsor" src="https://img.shields.io/badge/sponsor-%E2%9D%A4-db61a2?logo=githubsponsors&amp;logoColor=white"></a>
</p>

<p align="center">
  <a href="#deploy">Deploy</a> · <a href="API.md">API</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="ROADMAP.md">Roadmap</a> · <a href="SECURITY.md">Security</a>
</p>

> **Status: pre-1.0, version 0.1.0, unreleased.** In-process, Cloudflare-emulator and browser tests pass, and the earlier file-upload features were verified on a staging Cloudflare account. The newer parts (workspaces, notifications, webhooks and the events API) are tested locally, including on the Workers emulator. **Sending email through a real mail provider has not been verified yet**, including on the Workers Free plan. The API and data model may change before 1.0. See the [acceptance checks](ACCEPTANCE.md).

Folvio lets you prepare folders for a project, share one link, and receive every file in the right place. It runs on your own Cloudflare account, with one administrator, and can notify you by email or send events to tools such as n8n, Zapier and Make.

<p align="center"><img src="assets/screenshots/dashboard.png" alt="The Folvio dashboard showing a workspace switcher, a list of collections and the folder tree of one collection"></p>

<details>
<summary>Dark theme and mobile</summary>

<p><img src="assets/screenshots/dashboard-dark.png" alt="The same dashboard in the dark theme"></p>

<p><img src="assets/screenshots/mobile.png" alt="The dashboard on a phone, with the collection list in a single column" width="390"></p>

</details>

## What you can do

### Collections and folders

Create a collection for each project, prepare its folder tree, and share one link. Clients upload into the folders you allow, and the files arrive where you expect them. You can set a password, an expiry date and upload limits, and give a single folder its own link. The link stays the same when you change the folders later.

```text
Harbor Studio/
├── Branding/
│   ├── Logos/
│   └── Brand Guidelines/
├── Images/
│   ├── Team Photos/
│   └── Homepage/
├── Documents/
└── Other/
```

### Workspaces

A workspace is one company or client group. Each has its own collections, email settings, notification choices, webhooks, API keys and activity log. A switcher in the sidebar changes between them. There is still a single administrator login; workspaces do not add user accounts.

### Request files by email

Press **Request files** on a collection or a folder, add a short message, and Folvio emails the upload link to your client. Each collection can store up to 20 client addresses so you do not retype them. The collection password is never put in an email.

<p align="center"><img src="assets/screenshots/request.png" alt="The Request files dialog with a recipient address, a folder and a message field"></p>

<p align="center"><img src="assets/screenshots/email.png" alt="The email a client receives, with the collection name, a short message and an upload button"></p>

### Notifications

Choose which events email your team and which email your clients. Uploads, expiry warnings and storage-limit warnings go to your team by default. Clients are emailed the upload link when you create a collection with their address. You can also turn on a receipt after each upload, a warning before a collection closes, and notices when it has closed or run out of storage. Emails carry the Folvio logo and your workspace name. Many uploads in a row produce one email, sent a couple of minutes after the last file. Client emails state how many files arrived and never name them, because clients using the same collection cannot see each other's files.

<p align="center"><img src="assets/screenshots/notifications.png" alt="The notifications page, a table of events with switches for notifying the team and the client"></p>

### Webhooks and the events API

Every action in Folvio, such as a file upload, a new folder or a collection expiring, is recorded as an event. A webhook sends each selected event to a web address you provide, signed so that the receiver can check it came from your Folvio. You can also read the same events from the API.

<p align="center"><img src="assets/screenshots/webhooks.png" alt="The webhooks page listing endpoints, the events each one receives and a Send test button"></p>

The activity page shows the event log and the delivery log, including failures and a Retry button.

<p align="center"><img src="assets/screenshots/activity.png" alt="The activity page listing recent events and whether each email or webhook delivery succeeded"></p>

### Also included

- Five-step collection creation with an editable nested folder tree.
- Per-folder permissions. Recipients cannot create folders unless you allow it, and can never move or delete folders or change permissions.
- Recipients see only the files they uploaded, identified by their browser cookie.
- Large uploads: the browser sends 16 MiB parts to the Worker, which streams each part into R2 with exact size checks and quota reservations.
- A file browser with grid and list views, small image previews, search, rename, move and delete.
- API keys limited to one workspace, login throttling, and server-side sessions.

## Quick start

1. **Deploy** using the steps below, then set the administrator login.
2. **Create a collection** with a name, optional password, expiry and limits.
3. **Prepare folders** and decide what recipients may do.
4. **Share the link**, or set up email and press **Request files**.

## Set up email

Email is optional. Folvio sends it through an SMTP server you choose, such as your own mail provider's. You enter the settings once for each workspace.

1. Open the workspace, then **Workspace settings**.
2. Enter the server name, port, username and password your provider gave you, plus the name and address mail should come from.
3. Enter the public address of your Folvio, for example `https://folvio.example.com`. This is what links in emails point to.
4. Add the addresses that should receive team notifications.
5. Press **Send test email** and read the result. A failure shows the mail server's own message.

What to know:

- Use port **465** (TLS from the start) or **587** (STARTTLS). Other ports such as 2525 work if the server supports STARTTLS. Folvio never sends your password over an unencrypted connection and will report an error instead.
- Port **25** cannot be used. Cloudflare blocks it, and Folvio refuses it with an explanation.
- Mail servers that run on Cloudflare's own network cannot be reached from a Worker.
- Passwords are stored encrypted. If you change `SESSION_SECRET` (or `ADMIN_PASSWORD` when no session secret is set), enter the SMTP password and webhook secrets again.
- Delivery through a real provider is untested so far. If the test email fails, the message from the server is usually enough to find the cause. Please report problems.

## Connect n8n, Zapier or Make

There are two ways. Either works with any tool that can receive a web request or call an API.

**Webhook trigger (recommended).** Create a webhook trigger in your tool. It gives you a public https address. In Folvio open **Webhooks**, add a webhook with that address, and choose the events you want, or all of them. Press **Send test** to send a sample. Folvio shows the signing secret once; keep it if you want to check signatures, or press **New secret** later.

**Polling the events API.** Create an API key limited to the workspace and ask for events newer than the last one you saw:

```bash
curl "https://YOUR-WORKER.workers.dev/api/workspaces/WORKSPACE_ID/events?after=0" \
  -H "Authorization: Bearer $FOLVIO_API_KEY"
```

The response contains `events` and a `next` value. Pass `next` as `after` on the following request. See [API.md](API.md).

Delivery happens at least once, so the same event can arrive twice. Use the event `id` to ignore repeats.

### Check a webhook signature

Each request carries `X-Folvio-Signature: t=TIMESTAMP,v1=SIGNATURE`. The signature is an HMAC-SHA256 of the timestamp, a dot and the raw request body, using the webhook secret. Compute it from the unparsed body:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verify(secret, header, rawBody, toleranceSeconds = 300) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const expected = createHmac("sha256", secret).update(`${parts.t}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1 ?? "");
  const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) <= toleranceSeconds;
  return fresh && a.length === b.length && timingSafeEqual(a, b);
}
```

Reject the request if `verify` returns false. n8n, Zapier and Make do not check this for you unless you add a step, so it is optional there.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/momardia54/folvio)

The button targets `momardia54/folvio`. Push this source to GitHub before using the button. The CLI installer below automatically finds or creates the D1 database and R2 bucket, applies migrations, configures abandoned-multipart cleanup, and deploys the Worker.

### Cloudflare dashboard / Git-connected builds

Cloudflare's default `npx wrangler deploy` command is supported. `npm run build` is an optional build command. The repository intentionally omits account-specific D1 IDs: Wrangler provisions or resolves the named D1 database and R2 bucket automatically. The Worker applies bundled database migrations on its first API request, with migration records preventing duplicate work.

If upgrading from the initial commit that failed with **10021**, push the corrected `wrangler.jsonc` (without `database_id: "replace-after-creation"`) and retry the build. Keep the R2 bucket already created by that run; Wrangler reuses the named resources. No dashboard command changes or manual database ID are required.

`npm run deploy` remains available for CLI installation; it also configures a one-day abandoned-multipart lifecycle rule. Raw Wrangler deployment uses the bucket's lifecycle settings plus Folvio's hourly cleanup, which runs inside the every-two-minutes scheduled job.

For non-production branches, use a separate Worker/database configuration; do not point preview deployments at production data.

### CLI installation

Use Node 22.13 or newer. Activate R2 in your Cloudflare account first; a payment method may be required even within the free allowance.

```bash
npm ci
npx wrangler login
npm run deploy
npx wrangler secret put ADMIN_USERNAME
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET
```

If your login has several accounts, set `CLOUDFLARE_ACCOUNT_ID` to the account you want before deploying. Choose a strong unique password and a random session secret of at least 32 characters. The app shows setup instructions until the administrator credentials exist.

Uploads and downloads use the Worker's private R2 binding. **No S3 API keys, R2 account-ID variable or bucket CORS setup are required.** Keep the bucket private. The browser sends 16 MiB parts to Folvio, which streams each part directly into R2 without buffering it in JavaScript.

For local development, configure administrator credentials in an ignored `.dev.vars`, then run `npm run migrate` and `npm run dev`. Local R2 emulation supports the same upload path as production.

## Local development and checks

```sh
npm test
npm run build
npm run test:runtime
npm run test:browser
```

`npm ci` installs the locked dependencies. Browser tests use installed Chrome; set `CHROME_PATH` when it is not at the default macOS location.

`npm test` runs permission tests and API workflows with real SQLite and an R2 test double. `test:runtime` uses Miniflare and requires permission to bind localhost sockets; it also starts a small local mail server and captures the webhook requests the Worker sends. It must follow `npm run build`. `test:browser` exercises the real uploader and file manager in Chrome; staging additionally verifies the actual Cloudflare services.

See [API.md](API.md), [ARCHITECTURE.md](ARCHITECTURE.md), and [ACCEPTANCE.md](ACCEPTANCE.md).

## Configuration

| Name | Type | Purpose |
| --- | --- | --- |
| `ADMIN_USERNAME` | Runtime secret | Administrator username |
| `ADMIN_PASSWORD` | Runtime secret | Strong, unique administrator password |
| `SESSION_SECRET` | Runtime secret | Recommended random signing secret, at least 32 characters |
| `STORAGE_LIMIT_BYTES` | Runtime variable | Installation quota, default 8,000,000,000 bytes |

| Binding | Resource | Configuration |
| --- | --- | --- |
| `DB` | D1 | `folvio-db`, with your database ID |
| `FILES` | R2 Standard | Private `folvio-files` bucket |
| `ASSETS` | Workers static assets | `public/` |

Set secrets under Worker **Settings → Variables and Secrets**, not build variables. The login page shows setup instructions until the administrator username and password exist. There is no default login or public registration.

## API

Create a key from **API keys** in the dashboard. It is shown once; keep it on your server. A new key belongs to one workspace (the one you pick) and cannot reach any other. It can use collections, events and webhooks in that workspace, but not email settings, other API keys or workspace management. Keys created before workspaces existed keep full access until you replace them, see [SECURITY.md](SECURITY.md).

```bash
curl https://YOUR-WORKER.workers.dev/api/collections \
  -H "Authorization: Bearer $FOLVIO_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"name":"Harbor Studio","create_folder":false}'
```

Without a `workspace` field the collection goes into the key's workspace. The response contains the collection `id` and public `token`. Share `https://YOUR-WORKER.workers.dev/s/TOKEN`. The [API reference](API.md) covers folders, permissions, cursor pagination and the multipart upload flow.

## Free-tier operation

Folvio requires Workers, D1 and R2 Standard. It does not require a paid Workers subscription, Queues, Durable Objects or an external authentication service. Email needs an SMTP server you already have; Folvio does not include one. A scheduled job runs every two minutes to deliver email and webhooks, which is about 720 runs a day against the 100,000 daily Workers requests (see the architecture notes). File contents stream through the Worker into R2, one bounded part at a time.

R2 has a free usage allowance, not unlimited free storage or a spending cap. Billing activation may be required, and storage or operations above the allowance may incur charges. The default 8 GB quota is an application limit, not an account-wide billing guarantee. See [architecture and costs](ARCHITECTURE.md) for allowances, monitoring, cleanup and practical limits.

## Security

See [SECURITY.md](SECURITY.md) for the security model, reporting guidance and known limitations.

- Administrator credentials are runtime secrets; sessions and API keys use hashed tokens in D1. SMTP passwords and webhook secrets are stored encrypted.
- Folder permissions are enforced by the Worker, including inherited restrictions and hidden ancestors.
- Each uploaded part requires a valid session/API key and checks current folder permissions, upload ownership, expiration and exact byte length.
- Recipients cannot move or delete folders, change permissions, or download other recipients' files.
- Webhook addresses must be public https addresses, and webhook requests are signed.
- Uploaded files are not scanned for malware. Review files before opening them.

## Project layout

```text
src/                 Worker API, authorization, events, email and webhook delivery
public/              Dashboard, recipient interface, styles and logo
migrations/          D1 schema migrations
tests/               SQLite/API tests and security tests
  runtime/           Cloudflare emulator tests
wrangler.jsonc       Worker, D1, R2 and the every-two-minutes scheduled job
```

## Updating and backups

Back up D1 and R2 before upgrading. Keep both: database metadata identifies each file's collection, folder and storage key. The Worker applies new migrations automatically on its first API request after an update. `npm run migrate:remote` is also available when the local config has a resolved D1 ID. Released migrations should never be edited. Read [CHANGELOG.md](CHANGELOG.md) for compatibility changes. The scheduled job changed from hourly to every two minutes in this version, so redeploy after updating; a pull from Git without a deploy does not change the schedule.

There is no built-in backup/export tool yet; it is tracked in [ROADMAP.md](ROADMAP.md).

## Sponsor

Folvio is free and MIT-licensed. If it helps your work, you can [sponsor its development on GitHub](https://github.com/sponsors/momardia54).

## License

[MIT](LICENSE). Login and dashboard patterns draw from Warden and the related projects; the existing copyright notices are retained.
